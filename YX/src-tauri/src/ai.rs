//! OpenAI 兼容模型代理：Provider 连通性测试、Chat Completions SSE 与取消。
//!
//! 模型请求只走 Rust，API Key 不进入 WebView。这里不输出模型请求日志，所有上游错误
//! 文案在返回前都会脱敏；流式运行错误通过 Channel 发送，命令本身正常结束。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{ipc::Channel, State};

use crate::ai_store::{AiDb, ProviderConfig};

#[derive(Default)]
pub struct AiState {
    requests: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl AiState {
    fn begin(&self, request_id: &str) -> Result<Arc<AtomicBool>, String> {
        let mut requests = self.requests.lock().map_err(|_| "AI 请求状态不可用")?;
        if requests.contains_key(request_id) {
            return Err("AI 请求 ID 重复，请重新生成".into());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        requests.insert(request_id.to_string(), cancelled.clone());
        Ok(cancelled)
    }

    fn finish(&self, request_id: &str) {
        if let Ok(mut requests) = self.requests.lock() {
            requests.remove(request_id);
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderTestResult {
    pub ok: bool,
    pub message: String,
    pub models: Vec<String>,
    pub tools_supported: Option<bool>,
}

fn endpoint(base_url: &str, path: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.to_ascii_lowercase().ends_with("/v1") {
        format!("{base}/{path}")
    } else {
        format!("{base}/v1/{path}")
    }
}

fn needs_key(config: &ProviderConfig) -> bool {
    !config.provider.eq_ignore_ascii_case("ollama")
}

fn authorize(
    request: reqwest::RequestBuilder,
    config: &ProviderConfig,
) -> reqwest::RequestBuilder {
    if needs_key(config) && !config.api_key.trim().is_empty() {
        request.bearer_auth(config.api_key.trim())
    } else {
        request
    }
}

fn configuration_error(config: &ProviderConfig) -> Option<String> {
    if config.base_url.trim().is_empty() {
        Some("请先配置模型 Base URL".into())
    } else if config.model.trim().is_empty() {
        Some("请先配置模型 ID".into())
    } else if needs_key(config) && config.api_key.trim().is_empty() {
        Some("请先配置 API Key".into())
    } else {
        None
    }
}

fn sanitize(text: &str, api_key: &str) -> String {
    let key = api_key.trim();
    if key.is_empty() {
        text.to_string()
    } else {
        text.replace(key, "***")
    }
}

fn server_detail(body: &str, api_key: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .pointer("/error/message")
                .and_then(Value::as_str)
                .or_else(|| value.get("message").and_then(Value::as_str))
                .map(str::to_string)
        })
        .unwrap_or_else(|| body.trim().to_string());
    let detail = sanitize(&detail, api_key);
    if detail.trim_start().starts_with('<') {
        return String::new();
    }
    detail
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(300)
        .collect()
}

fn with_detail(mut message: String, body: &str, api_key: &str) -> String {
    let detail = server_detail(body, api_key);
    if !detail.is_empty() {
        message.push_str("：");
        message.push_str(&detail);
    }
    message
}

fn http_error_message(status: reqwest::StatusCode, body: &str, api_key: &str) -> String {
    let message = match status.as_u16() {
        401 | 403 => "API Key 无效或没有访问权限".to_string(),
        404 => "模型不存在或接口地址错误，请检查模型 ID 与 Base URL".to_string(),
        408 => "模型服务响应超时，请稍后重试".to_string(),
        429 => "模型服务请求过于频繁或额度不足，请稍后重试".to_string(),
        400..=499 => {
            // 很多网关对「不支持 tools / function calling」只回 400 + 英文说明。
            let lower = body.to_ascii_lowercase();
            if lower.contains("tool") || lower.contains("function") {
                "模型可能不支持工具调用，请更换支持 tool calling 的模型".to_string()
            } else {
                "模型服务拒绝了请求，请检查配置".to_string()
            }
        }
        500..=599 => "模型服务暂时不可用，请稍后重试".to_string(),
        _ => format!("模型服务返回 HTTP {}", status.as_u16()),
    };
    with_detail(message, body, api_key)
}

fn retryable_status(status: reqwest::StatusCode) -> bool {
    status.as_u16() == 408 || status.as_u16() == 429 || status.is_server_error()
}

fn network_message() -> String {
    "模型地址不可达或网络连接失败，请检查 Base URL 与网络".into()
}

fn test_result(
    ok: bool,
    message: String,
    models: Vec<String>,
    tools_supported: Option<bool>,
) -> AiProviderTestResult {
    AiProviderTestResult {
        ok,
        message,
        models,
        tools_supported,
    }
}

#[tauri::command]
pub async fn ai_provider_test(
    db: State<'_, AiDb>,
    account_id: String,
) -> Result<AiProviderTestResult, String> {
    let config = db.provider_config(&account_id)?;
    if let Some(message) = configuration_error(&config) {
        return Ok(test_result(false, message, Vec::new(), None));
    }
    let client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
    {
        Ok(client) => client,
        Err(_) => return Ok(test_result(false, "初始化网络客户端失败".into(), Vec::new(), None)),
    };
    let request = authorize(client.get(endpoint(&config.base_url, "models")), &config)
        .timeout(Duration::from_secs(20));
    let response = match request.send().await {
        Ok(response) => response,
        Err(_) => {
            return Ok(test_result(false, network_message(), Vec::new(), None));
        }
    };
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    // 部分自建网关不实现 /v1/models；这种情况下直接进入最小 chat 探测。
    let models_supported = status.is_success();
    if !models_supported
        && status != reqwest::StatusCode::NOT_FOUND
        && status != reqwest::StatusCode::METHOD_NOT_ALLOWED
    {
        let message = http_error_message(status, &body, &config.api_key);
        return Ok(test_result(false, message, Vec::new(), None));
    }
    let models = if models_supported {
        serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|value| {
                value.get("data").and_then(Value::as_array).map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.get("id").and_then(Value::as_str))
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    // 模型列表成功后再发最小 tool calling 请求；仅探测协议能力，不执行任何业务工具。
    let probe = json!({
        "model": config.model,
        "messages": [{"role": "user", "content": "ping"}],
        "max_tokens": 1,
        "tools": [{
            "type": "function",
            "function": {
                "name": "ping",
                "description": "health probe",
                "parameters": {"type": "object", "properties": {}}
            }
        }],
        "tool_choice": "auto"
    });
    let request = authorize(
        client
            .post(endpoint(&config.base_url, "chat/completions"))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(probe.to_string())
            .timeout(Duration::from_secs(20)),
        &config,
    );
    let response = match request.send().await {
        Ok(response) => response,
        Err(_) => {
            return Ok(test_result(false, network_message(), models, None));
        }
    };
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if status.is_success() {
        let _ = db.set_supports_tools(&account_id, Some(true));
        return Ok(test_result(
            true,
            "连接成功，当前模型支持工具调用".into(),
            models,
            Some(true),
        ));
    }
    let lower_body = body.to_ascii_lowercase();
    if status.is_client_error()
        && status != reqwest::StatusCode::UNAUTHORIZED
        && status != reqwest::StatusCode::FORBIDDEN
        && (lower_body.contains("tool") || lower_body.contains("function"))
    {
        let _ = db.set_supports_tools(&account_id, Some(false));
        return Ok(test_result(
            true,
            "连接成功，但当前模型不支持工具调用，仅可进行纯问答".into(),
            models,
            Some(false),
        ));
    }
    Ok(test_result(
        false,
        http_error_message(status, &body, &config.api_key),
        models,
        None,
    ))
}

#[tauri::command]
pub fn ai_cancel(state: State<'_, AiState>, request_id: String) {
    if let Ok(requests) = state.requests.lock() {
        if let Some(cancelled) = requests.get(&request_id) {
            cancelled.store(true, Ordering::Release);
        }
    }
}

async fn wait_for_cancel(cancelled: &AtomicBool) {
    while !cancelled.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn emit(channel: &Channel<Value>, event: Value) -> bool {
    channel.send(event).is_ok()
}

fn emit_cancelled(channel: &Channel<Value>) {
    // 取消是用户主动操作，不发 error；用 done/cancelled 让事件消费者正常收尾。
    let _ = emit(channel, json!({"type": "done", "finish_reason": "cancelled"}));
}

fn emit_error(channel: &Channel<Value>, message: String, retryable: bool) {
    let _ = emit(
        channel,
        json!({"type": "error", "message": message, "retryable": retryable}),
    );
}

/// 增量 SSE 解码器：保留不完整行，同一事件的多行 data 以换行拼接。
#[derive(Default)]
struct SseDecoder {
    buffer: Vec<u8>,
    data_lines: Vec<String>,
}

impl SseDecoder {
    fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(chunk);
        let mut events = Vec::new();
        while let Some(newline) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let mut line = self.buffer.drain(..=newline).collect::<Vec<_>>();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            self.consume_line(&line, &mut events);
        }
        events
    }

    fn finish(&mut self) -> Vec<String> {
        let mut events = Vec::new();
        if !self.buffer.is_empty() {
            let mut line = std::mem::take(&mut self.buffer);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            self.consume_line(&line, &mut events);
        }
        if !self.data_lines.is_empty() {
            events.push(std::mem::take(&mut self.data_lines).join("\n"));
        }
        events
    }

    fn consume_line(&mut self, line: &[u8], events: &mut Vec<String>) {
        if line.is_empty() {
            if !self.data_lines.is_empty() {
                events.push(std::mem::take(&mut self.data_lines).join("\n"));
            }
            return;
        }
        if line.starts_with(b":") {
            return;
        }
        let data = if let Some(data) = line.strip_prefix(b"data:") {
            data.strip_prefix(b" ").unwrap_or(data)
        } else if line == b"data" {
            &[][..]
        } else {
            return;
        };
        self.data_lines
            .push(String::from_utf8_lossy(data).into_owned());
    }
}

/// 把一条上游 data 转成前端事件；返回布尔值表示遇到 [DONE]。
fn payload_events(
    payload: &str,
    finish_reason: &mut Option<String>,
    api_key: &str,
) -> (Vec<Value>, bool) {
    if payload.trim() == "[DONE]" {
        return (Vec::new(), true);
    }
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        // 某些网关会夹杂非 JSON 心跳，忽略它而不是中断已经生成的内容。
        return (Vec::new(), false);
    };
    if let Some(message) = value
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
    {
        return (
            vec![json!({"type": "error", "message": sanitize(message, api_key), "retryable": true})],
            false,
        );
    }
    let mut events = Vec::new();
    if let Some(choice) = value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
    {
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            *finish_reason = Some(reason.to_string());
        }
        if let Some(delta) = choice.get("delta") {
            if let Some(content) = delta.get("content").and_then(Value::as_str) {
                events.push(json!({"type": "text", "delta": content}));
            }
            if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                for (position, call) in calls.iter().enumerate() {
                    let mut event = Map::new();
                    event.insert("type".into(), Value::String("tool_call_delta".into()));
                    event.insert(
                        "index".into(),
                        Value::from(call.get("index").and_then(Value::as_u64).unwrap_or(position as u64)),
                    );
                    if let Some(id) = call.get("id").and_then(Value::as_str) {
                        event.insert("id".into(), Value::String(id.to_string()));
                    }
                    if let Some(function) = call.get("function") {
                        if let Some(name) = function.get("name").and_then(Value::as_str) {
                            event.insert("name".into(), Value::String(name.to_string()));
                        }
                        if let Some(arguments) = function.get("arguments").and_then(Value::as_str) {
                            event.insert("arguments".into(), Value::String(arguments.to_string()));
                        }
                    }
                    events.push(Value::Object(event));
                }
            }
        }
    }
    if let Some(usage) = value.get("usage").and_then(Value::as_object) {
        let mut event = Map::new();
        event.insert("type".into(), Value::String("usage".into()));
        for field in ["prompt_tokens", "completion_tokens", "total_tokens"] {
            if let Some(number) = usage.get(field).and_then(Value::as_u64) {
                event.insert(field.into(), Value::from(number));
            }
        }
        events.push(Value::Object(event));
    }
    (events, false)
}

fn emit_payloads(
    channel: &Channel<Value>,
    payloads: Vec<String>,
    finish_reason: &mut Option<String>,
    api_key: &str,
) -> Result<bool, ()> {
    for payload in payloads {
        let (events, done) = payload_events(&payload, finish_reason, api_key);
        for event in events {
            if !emit(channel, event) {
                return Err(());
            }
        }
        if done {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn read_error_body(
    mut response: reqwest::Response,
    cancelled: &AtomicBool,
) -> Result<Option<String>, reqwest::Error> {
    let mut bytes = Vec::new();
    while bytes.len() < 2048 {
        let chunk = tokio::select! {
            biased;
            _ = wait_for_cancel(cancelled) => return Ok(None),
            chunk = response.chunk() => chunk?,
        };
        let Some(chunk) = chunk else {
            break;
        };
        bytes.extend_from_slice(&chunk);
        bytes.truncate(2048);
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

#[tauri::command]
pub async fn ai_chat_stream(
    db: State<'_, AiDb>,
    state: State<'_, AiState>,
    request_id: String,
    account_id: String,
    messages: Vec<Value>,
    tools: Vec<Value>,
    on_event: Channel<Value>,
) -> Result<(), String> {
    if request_id.trim().is_empty() {
        return Err("AI 请求 ID 不能为空".into());
    }
    let config = db.provider_config(&account_id)?;
    if let Some(message) = configuration_error(&config) {
        emit_error(&on_event, message, false);
        return Ok(());
    }
    let cancelled = state.begin(&request_id)?;
    stream_chat(config, messages, tools, &on_event, &cancelled).await;
    state.finish(&request_id);
    Ok(())
}

async fn stream_chat(
    config: ProviderConfig,
    messages: Vec<Value>,
    tools: Vec<Value>,
    channel: &Channel<Value>,
    cancelled: &AtomicBool,
) {
    let mut body = json!({
        "model": config.model,
        "messages": messages,
        "stream": true,
        "stream_options": {"include_usage": true}
    });
    if let Some(temperature) = config.temperature {
        body["temperature"] = json!(temperature);
    }
    if let Some(max_tokens) = config.max_tokens {
        body["max_tokens"] = json!(max_tokens);
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools);
        body["tool_choice"] = Value::String("auto".into());
    }

    let client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(_) => {
            emit_error(channel, "初始化网络客户端失败".into(), true);
            return;
        }
    };
    let request = authorize(
        client
            .post(endpoint(&config.base_url, "chat/completions"))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.to_string()),
        &config,
    );
    let response = tokio::select! {
        biased;
        _ = wait_for_cancel(cancelled) => {
            emit_cancelled(channel);
            return;
        }
        response = request.send() => match response {
            Ok(response) => response,
            Err(_) => {
                emit_error(channel, network_message(), true);
                return;
            }
        }
    };
    let status = response.status();
    if !status.is_success() {
        match read_error_body(response, cancelled).await {
            Ok(Some(body)) => emit_error(
                channel,
                http_error_message(status, &body, &config.api_key),
                retryable_status(status),
            ),
            Ok(None) => emit_cancelled(channel),
            Err(_) => emit_error(
                channel,
                http_error_message(status, "", &config.api_key),
                retryable_status(status),
            ),
        }
        return;
    }

    let mut stream = response.bytes_stream();
    let mut decoder = SseDecoder::default();
    let mut finish_reason = None;
    loop {
        let next = tokio::select! {
            biased;
            _ = wait_for_cancel(cancelled) => {
                emit_cancelled(channel);
                return;
            }
            next = stream.next() => next,
        };
        match next {
            Some(Ok(chunk)) => {
                let payloads = decoder.push(&chunk);
                match emit_payloads(channel, payloads, &mut finish_reason, &config.api_key) {
                    Ok(true) => break,
                    Ok(false) => {}
                    Err(()) => return,
                }
            }
            Some(Err(_)) => {
                emit_error(channel, "模型流式连接中断，请重试".into(), true);
                return;
            }
            None => {
                let payloads = decoder.finish();
                match emit_payloads(channel, payloads, &mut finish_reason, &config.api_key) {
                    Ok(_) => break,
                    Err(()) => return,
                }
            }
        }
    }
    let _ = emit(
        channel,
        json!({"type": "done", "finish_reason": finish_reason}),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_normalizes_slash_and_existing_v1() {
        assert_eq!(endpoint("https://a.test/", "models"), "https://a.test/v1/models");
        assert_eq!(endpoint("https://a.test/v1/", "models"), "https://a.test/v1/models");
        assert_eq!(
            endpoint("https://a.test/v1", "chat/completions"),
            "https://a.test/v1/chat/completions"
        );
    }

    #[test]
    fn sse_decoder_handles_split_lines_and_multiline_data() {
        let mut decoder = SseDecoder::default();
        assert!(decoder.push(b"data: {\"a\":").is_empty());
        let events = decoder.push(b"1}\r\n\n");
        assert_eq!(events, vec!["{\"a\":1}"]);
        assert!(decoder.push(b": keepalive\n\ndata: first\nda").is_empty());
        let events = decoder.push(b"ta: second\n\n");
        assert_eq!(events, vec!["first\nsecond"]);
    }

    #[test]
    fn payload_parser_emits_text_tool_usage_and_done() {
        let mut reason = None;
        let (events, done) = payload_events(
            r#"{"choices":[{"delta":{"content":"你好","tool_calls":[{"index":0,"id":"c1","function":{"name":"search","arguments":"{\"q\":"}}]},"finish_reason":null}]}"#,
            &mut reason,
            "",
        );
        assert!(!done);
        assert_eq!(events[0], json!({"type": "text", "delta": "你好"}));
        assert_eq!(events[1]["type"], "tool_call_delta");
        assert_eq!(events[1]["name"], "search");
        let (events, _) = payload_events(
            r#"{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}"#,
            &mut reason,
            "",
        );
        assert_eq!(events[0]["total_tokens"], 5);
        let (_, done) = payload_events("[DONE]", &mut reason, "");
        assert!(done);
    }

    #[test]
    fn errors_never_keep_the_api_key() {
        let message = http_error_message(
            reqwest::StatusCode::BAD_REQUEST,
            r#"{"error":{"message":"bad key secret-1234"}}"#,
            "secret-1234",
        );
        assert!(!message.contains("secret-1234"));
        assert!(message.contains("***"));
    }
}
