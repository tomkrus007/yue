//! 附件 / 云盘文件上传。
//!
//! 为什么不用 WebView 直传：
//! - `@tauri-apps/plugin-http` 的 fetch 会把整个请求体 `Array.from(new Uint8Array(buf))`
//!   后经 IPC 交给 Rust；600MB 文件就是 6 亿个数字的数组，WebView 进程会 100% CPU 卡死。
//! - WebView 里的 XHR 直传又依赖存储服务的 CORS，实测拿不到进度。
//!
//! 所以这里把整条链路放到 Rust：前端按 8MB 分片把字节写进临时文件，
//! 再由 Rust 流式读这个文件发 multipart 请求，内存占用与文件大小无关。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeBody, Request};
use tauri::State;

use crate::db::{self, Db};
use tokio::io::AsyncWriteExt;

/// 上传进度，前端换算成 0-100。
#[derive(Clone, Serialize)]
pub struct UploadProgress {
    pub sent: u64,
    pub total: u64,
}

/// 存储服务原始响应，由前端复用原有的 401 / 状态码处理。
#[derive(Clone, Serialize)]
pub struct UploadResponse {
    pub status: u16,
    pub text: String,
}

/// 本地目录扫描结果。只返回路径与元数据，不把文件内容读进 WebView。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUploadEntry {
    pub path: String,
    pub name: String,
    pub relative_path: String,
    pub size: u64,
}

fn path_name(path: &Path) -> Result<String, String> {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| format!("无法识别文件名：{}", path.display()))
}

fn push_local_file(
    path: &Path,
    relative_path: String,
    size: u64,
    out: &mut Vec<LocalUploadEntry>,
    seen: &mut HashSet<PathBuf>,
) -> Result<(), String> {
    if !seen.insert(path.to_path_buf()) {
        return Ok(());
    }
    out.push(LocalUploadEntry {
        path: path.to_string_lossy().into_owned(),
        name: path_name(path)?,
        relative_path,
        size,
    });
    Ok(())
}

fn scan_local_dir(
    dir: &Path,
    relative_dir: &str,
    out: &mut Vec<LocalUploadEntry>,
    seen: &mut HashSet<PathBuf>,
) -> Result<(), String> {
    let entries = std::fs::read_dir(dir)
        .map_err(|e| format!("读取目录「{}」失败：{e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取目录「{}」失败：{e}", dir.display()))?;
        let path = entry.path();
        // 不跟随目录符号链接，避免循环递归；其它特殊文件也不上传。
        let metadata = entry
            .metadata()
            .map_err(|e| format!("读取文件信息「{}」失败：{e}", path.display()))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let relative_path = if relative_dir.is_empty() {
            name
        } else {
            format!("{relative_dir}/{name}")
        };
        if metadata.is_dir() {
            scan_local_dir(&path, &relative_path, out, seen)?;
        } else if metadata.is_file() {
            push_local_file(&path, relative_path, metadata.len(), out, seen)?;
        }
    }
    Ok(())
}

/// 递归扫描用户选择的路径；目录本身作为相对路径的第一级保留下来。
#[tauri::command]
pub async fn store_upload_scan(paths: Vec<String>) -> Result<Vec<LocalUploadEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for raw in paths {
            let path = PathBuf::from(raw);
            let metadata = std::fs::symlink_metadata(&path)
                .map_err(|e| format!("读取「{}」失败：{e}", path.display()))?;
            let name = path_name(&path)?;
            if metadata.is_dir() {
                scan_local_dir(&path, &name, &mut out, &mut seen)?;
            } else if metadata.is_file() {
                push_local_file(&path, name, metadata.len(), &mut out, &mut seen)?;
            }
        }
        out.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        Ok(out)
    })
    .await
    .map_err(|e| format!("扫描目录失败：{e}"))?
}

#[derive(Default)]
struct UploadSessions {
    files: HashMap<String, PathBuf>,
    /// 每个进行中会话的取消标记；`store_upload_cancel` 置位后流式上传会尽快中止。
    cancels: HashMap<String, Arc<AtomicBool>>,
    /// 取消命令可能先于上传命令抵达（例如本地路径上传），记墓碑让同 id 后续任务直接失败。
    tombstones: HashSet<String>,
}

#[derive(Default)]
pub struct UploadSpool {
    sessions: Mutex<UploadSessions>,
}

/// 上传分片目录：默认在应用缓存目录下（见 `db::SPOOL_DIR`），可在配置库里覆盖。
fn spool_dir(app: &tauri::AppHandle, db: &Db) -> PathBuf {
    db.effective_path(app, db::SPOOL_DIR)
        .unwrap_or_else(|| std::env::temp_dir().join("YX").join("upload"))
}

fn spool_path(app: &tauri::AppHandle, db: &Db, id: &str) -> Result<PathBuf, String> {
    // id 由前端生成，只允许字母数字和横线，避免路径穿越。
    let safe: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    if safe.is_empty() {
        return Err("上传 id 无效".into());
    }
    Ok(spool_dir(app, db).join(format!("{safe}.part")))
}

fn header_str(headers: &tauri::http::HeaderMap, name: &str) -> Result<String, String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("缺少请求头 {name}"))
}

fn lookup(state: &State<'_, UploadSpool>, id: &str) -> Result<PathBuf, String> {
    state
        .sessions
        .lock()
        .map_err(|_| "上传状态已损坏".to_string())?
        .files
        .get(id)
        .cloned()
        .ok_or_else(|| "上传会话不存在（可能已取消）".to_string())
}

/// 应用启动时清掉上次崩溃残留的分片文件。
pub fn cleanup_stale(app: &tauri::AppHandle, db: &Db) {
    let _ = std::fs::remove_dir_all(spool_dir(app, db));
}

/// 轮询取消标记；放在 `select!` 中让进行中的网络上传能尽快中止。
async fn wait_for_cancel(cancel: Arc<AtomicBool>) {
    while !cancel.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

/// 流式读本地文件，按 `file / fileName / size` 三个字段发 multipart 请求。
/// `on_sent` 在上传过程中被调用，参数是（已发送字节，总字节）。
/// `cancel` 置位后停止继续读文件并中断正在等待响应的请求。
async fn post_multipart(
    path: &Path,
    url: &str,
    token: &str,
    file_name: &str,
    on_sent: Arc<dyn Fn(u64, u64) + Send + Sync>,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<UploadResponse, String> {
    if cancel
        .as_ref()
        .map(|flag| flag.load(Ordering::SeqCst))
        .unwrap_or(false)
    {
        return Err("上传已取消".into());
    }
    let total = tokio::fs::metadata(path)
        .await
        .map_err(|e| format!("读取临时文件失败：{e}"))?
        .len();
    if total == 0 {
        return Err("不能发送空文件".into());
    }
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("读取临时文件失败：{e}"))?;

    let counter = Arc::new(AtomicU64::new(0));
    let last_pct = Arc::new(AtomicU64::new(0));
    let pct_seen = last_pct.clone();
    let stream_cancel = cancel.clone();
    let body = tokio_util::io::ReaderStream::with_capacity(file, 512 * 1024).map(move |chunk| {
        if stream_cancel
            .as_ref()
            .map(|flag| flag.load(Ordering::SeqCst))
            .unwrap_or(false)
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "上传已取消",
            ));
        }
        let chunk = chunk?;
        let done = counter.fetch_add(chunk.len() as u64, Ordering::Relaxed) + chunk.len() as u64;
        let pct = done * 100 / total;
        if pct > pct_seen.load(Ordering::Relaxed) {
            pct_seen.store(pct, Ordering::Relaxed);
            on_sent(done, total);
        }
        Ok::<_, std::io::Error>(chunk)
    });

    // 已知总长度，reqwest 才能算出 Content-Length 而不是发 chunked。
    let part = reqwest::multipart::Part::stream_with_length(
        reqwest::Body::wrap_stream(body),
        total,
    )
    .file_name(file_name.to_string())
    .mime_str("application/octet-stream")
    .map_err(|e| format!("构造上传请求失败：{e}"))?;
    let form = reqwest::multipart::Form::new()
        .part("file", part)
        .text("fileName", file_name.to_string())
        .text("size", total.to_string());

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("初始化上传失败：{e}"))?;
    let mut req = client.post(url).multipart(form);
    if !token.is_empty() {
        req = req.header("Authorization", format!("Bearer {token}"));
    }
    let cancel_check = cancel.clone();
    let result = if let Some(cancel_flag) = cancel {
        let waiting = wait_for_cancel(cancel_flag);
        tokio::pin!(waiting);
        tokio::select! {
            _ = &mut waiting => Err("上传已取消".to_string()),
            res = async {
                let resp = req.send().await.map_err(|e| format!("上传失败：{e}"))?;
                let status = resp.status().as_u16();
                let text = resp.text().await.unwrap_or_default();
                Ok(UploadResponse { status, text })
            } => res,
        }
    } else {
        let resp = req.send().await.map_err(|e| format!("上传失败：{e}"))?;
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        Ok(UploadResponse { status, text })
    };
    if cancel_check
        .as_ref()
        .map(|flag| flag.load(Ordering::SeqCst))
        .unwrap_or(false)
    {
        return Err("上传已取消".into());
    }
    result
}

/// 开始一次上传：创建空的临时文件占位。
#[tauri::command]
pub fn store_upload_begin(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    id: String,
    state: State<'_, UploadSpool>,
) -> Result<(), String> {
    let path = spool_path(&app, &db, &id)?;
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| "上传状态已损坏".to_string())?;
    if sessions.tombstones.remove(&id) {
        return Err("上传已取消".into());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
    }
    std::fs::File::create(&path).map_err(|e| format!("创建临时文件失败：{e}"))?;
    sessions.files.insert(id.clone(), path);
    sessions
        .cancels
        .insert(id, Arc::new(AtomicBool::new(false)));
    Ok(())
}

/// 追加一个分片。前端用 `invoke(cmd, uint8) + headers` 的原始字节通道调用，
/// 单次只占一个分片的内存（普通对象参数会被 JSON 化成数字数组，不能这样用）。
#[tauri::command]
pub async fn store_upload_chunk(
    request: Request<'_>,
    state: State<'_, UploadSpool>,
) -> Result<(), String> {
    let id = header_str(request.headers(), "x-upload-id")?;
    let data = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("上传分片必须是原始字节".into()),
    };
    let path = lookup(&state, &id)?;
    let mut file = tokio::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .await
        .map_err(|e| format!("写入临时文件失败：{e}"))?;
    file.write_all(&data)
        .await
        .map_err(|e| format!("写入临时文件失败：{e}"))?;
    file.flush()
        .await
        .map_err(|e| format!("写入临时文件失败：{e}"))?;
    Ok(())
}

/// 从临时文件流式上传到存储服务，返回原始响应。
/// 临时文件保留到 `store_upload_cancel`，便于换地址重试；取消会中断进行中的流式上传。
#[tauri::command]
pub async fn store_upload_commit(
    id: String,
    url: String,
    token: String,
    file_name: String,
    on_progress: Channel<UploadProgress>,
    state: State<'_, UploadSpool>,
) -> Result<UploadResponse, String> {
    let (path, cancel) = {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "上传状态已损坏".to_string())?;
        if sessions.tombstones.remove(&id) {
            return Err("上传已取消".into());
        }
        let path = sessions
            .files
            .get(&id)
            .cloned()
            .ok_or_else(|| "上传会话不存在（可能已取消）".to_string())?;
        let cancel = sessions
            .cancels
            .entry(id.clone())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone();
        (path, cancel)
    };
    let progress = on_progress.clone();
    let notify = Arc::new(move |sent: u64, total: u64| {
        let _ = progress.send(UploadProgress { sent, total });
    });
    post_multipart(&path, &url, &token, &file_name, notify, Some(cancel)).await
}

/// 目录上传直接读取用户选择的本地文件，省去“WebView 分片 → 临时文件”的往返。
/// 与分片上传共用流式 multipart 实现，文件内容不会经过 JS/IPC。
///
/// 暂停说明：路径上传由 reqwest 在连接任务中直接消费流式 body，暂停读文件会让
/// 请求体停在半途（可能触发服务端读超时/连接回收），无法在不破坏大文件流式上传
/// 与取消语义的前提下安全暂停；前端对活动中的路径上传禁用暂停按钮并提示取消后重传，
/// 仅 File 分片链路在写下一片与 commit 前等待恢复。
#[tauri::command]
pub async fn store_upload_path(
    id: Option<String>,
    path: String,
    url: String,
    token: String,
    file_name: String,
    on_progress: Channel<UploadProgress>,
    state: State<'_, UploadSpool>,
) -> Result<UploadResponse, String> {
    let path = PathBuf::from(path);
    let metadata = tokio::fs::metadata(&path)
        .await
        .map_err(|e| format!("读取本地文件失败：{e}"))?;
    if !metadata.is_file() {
        return Err("上传路径不是文件".into());
    }
    let session_id = id.filter(|value| !value.is_empty());
    let cancel = if let Some(session_id) = session_id.as_deref() {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "上传状态已损坏".to_string())?;
        if sessions.tombstones.remove(session_id) {
            return Err("上传已取消".into());
        }
        let flag = Arc::new(AtomicBool::new(false));
        sessions.cancels.insert(session_id.to_string(), flag.clone());
        Some((session_id.to_string(), flag))
    } else {
        None
    };
    let progress = on_progress.clone();
    let notify = Arc::new(move |sent: u64, total: u64| {
        let _ = progress.send(UploadProgress { sent, total });
    });
    let result = post_multipart(
        &path,
        &url,
        &token,
        &file_name,
        notify,
        cancel.as_ref().map(|(_, flag)| flag.clone()),
    )
    .await;
    if let Some((session_id, flag)) = cancel {
        if let Ok(mut sessions) = state.sessions.lock() {
            if sessions
                .cancels
                .get(&session_id)
                .map(|current| Arc::ptr_eq(current, &flag))
                .unwrap_or(false)
            {
                sessions.cancels.remove(&session_id);
            }
        }
    }
    result
}

/// 结束上传（成功或失败都调用）：删除临时文件，并中止仍在进行的流式上传。
#[tauri::command]
pub async fn store_upload_cancel(
    id: String,
    state: State<'_, UploadSpool>,
) -> Result<(), String> {
    let (path, cancel) = {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "上传状态已损坏".to_string())?;
        let path = sessions.files.remove(&id);
        let cancel = sessions.cancels.remove(&id);
        if path.is_none() && cancel.is_none() {
            // 取消可能先于上传命令抵达（例如本地路径上传），记录墓碑让后续同 id 任务直接取消。
            if sessions.tombstones.len() >= 64 {
                sessions.tombstones.clear();
            }
            sessions.tombstones.insert(id.clone());
        }
        (path, cancel)
    };
    if let Some(flag) = cancel {
        flag.store(true, Ordering::SeqCst);
    }
    if let Some(path) = path {
        let _ = tokio::fs::remove_file(path).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// 极简 HTTP 服务端：读满 Content-Length 后回固定 JSON，用于校验上传报文。
    async fn mock_store(body_tx: mpsc::Sender<Vec<u8>>) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 64 * 1024];
            loop {
                let n = tokio::io::AsyncReadExt::read(&mut socket, &mut chunk)
                    .await
                    .unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&buf[..end]).to_lowercase();
                    let len: usize = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length:"))
                        .map(|v| v.trim().parse().unwrap())
                        .unwrap_or(0);
                    if buf.len() >= end + 4 + len {
                        break;
                    }
                }
            }
            body_tx.send(buf).unwrap();
            let body = "{\"r\":{\"fileId\":\"mock-file-id\"}}";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = tokio::io::AsyncWriteExt::write_all(&mut socket, resp.as_bytes()).await;
        });
        (format!("http://{addr}/store/store/putFile?module=message&security=0"), handle)
    }

    #[tokio::test]
    async fn uploads_file_as_multipart_with_content_length() {
        // 1.2MB：跨多个 512KB 读块，验证流式分块无误。
        let payload: Vec<u8> = (0..1_200_000u32).map(|i| (i % 251) as u8).collect();
        let path = std::env::temp_dir().join(format!("yx-upload-test-{}.part", std::process::id()));
        std::fs::write(&path, &payload).unwrap();

        let (body_tx, body_rx) = mpsc::channel();
        let (url, server) = mock_store(body_tx).await;

        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_cb = seen.clone();
        let res = post_multipart(
            &path,
            &url,
            "test-token",
            "大文件测试.bin",
            Arc::new(move |sent, total| seen_cb.lock().unwrap().push((sent, total))),
            None,
        )
        .await
        .unwrap();

        let raw = body_rx.recv().unwrap();
        server.await.unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(res.status, 200);
        assert!(res.text.contains("mock-file-id"));

        let head_end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8_lossy(&raw[..head_end]).to_string();
        let body = &raw[head_end + 4..];

        assert!(head.starts_with("POST /store/store/putFile?module=message&security=0"));
        assert!(head.contains("authorization: Bearer test-token"));
        assert!(head.contains("content-type: multipart/form-data; boundary="));
        assert!(head.contains(&format!("content-length: {}", body.len())));
        let text = String::from_utf8_lossy(body).to_string();
        assert!(text.contains("name=\"file\"; filename=\"大文件测试.bin\""));
        assert!(text.contains("name=\"fileName\""));
        assert!(text.contains("name=\"size\""));
        assert!(text.contains(&format!("{}", payload.len())));
        // 文件正文必须完整落在 multipart 里，且顺序与源文件一致。
        let start = body
            .windows(8)
            .position(|w| w == &payload[..8])
            .expect("响应里找不到文件正文");
        assert_eq!(&body[start..start + payload.len()], &payload[..]);

        let seen = seen.lock().unwrap();
        assert_eq!(seen.last().unwrap().0, payload.len() as u64);
        assert_eq!(seen.last().unwrap().1, payload.len() as u64);
    }

    #[tokio::test]
    async fn cancels_in_flight_multipart_upload() {
        let payload: Vec<u8> = (0..400_000u32).map(|i| (i % 241) as u8).collect();
        let path = std::env::temp_dir().join(format!(
            "yx-upload-cancel-test-{}.part",
            std::process::id()
        ));
        std::fs::write(&path, &payload).unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // 服务端只读一小段请求后挂起不响应，模拟上传卡在网络上。
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = tokio::io::AsyncReadExt::read(&mut socket, &mut buf).await;
            tokio::time::sleep(Duration::from_secs(10)).await;
        });
        let url = format!("http://{addr}/store/store/putFile?module=message&security=0");
        let cancel = Arc::new(AtomicBool::new(false));
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            trigger.store(true, Ordering::SeqCst);
        });

        let res = tokio::time::timeout(
            Duration::from_secs(3),
            post_multipart(
                &path,
                &url,
                "test-token",
                "取消测试.bin",
                Arc::new(|_, _| {}),
                Some(cancel),
            ),
        )
        .await
        .expect("取消后上传应及时返回");
        server.abort();
        let _ = std::fs::remove_file(&path);

        let err = match res {
            Err(error) => error,
            Ok(_) => panic!("取消后应返回错误"),
        };
        assert!(err.contains("取消"), "错误信息应说明已取消：{err}");
    }
}