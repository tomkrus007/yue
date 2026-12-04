//! 邮件/日程共享的传输层。
//!
//! IMAP 993 与 SMTP 465 都是裸 TCP/TLS，只能在 Rust 侧建连。把连接与认证放在
//! 这里，邮件（`mail.rs`）和日程邀请（`calendar.rs` 的 iMIP）共用同一套配置，
//! 避免各写一份 TLS/端口逻辑。
//!
//! 约定：
//! - 密码由调用方传入，本模块不读取、不落盘；
//! - IMAP 按账号复用一条已登录连接（`ImapPool`），SMTP 每次新建（发信频率低）。

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::net::TcpStream;
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use lettre::transport::smtp::authentication::Credentials;
use lettre::SmtpTransport;

use crate::mail::MailAccount;

/// 与 `mail.rs` 共用的 IMAP 会话类型。
pub type ImapSession = imap::Session<native_tls::TlsStream<TcpStream>>;

/// 空闲多久后丢弃连接。服务端自己的超时通常更短，借出前的 `NOOP` 才是最终判据。
const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// 建立 IMAP 连接并登录。
pub fn connect_imap(account: &MailAccount, password: &str) -> Result<ImapSession, String> {
    let tls = native_tls::TlsConnector::builder()
        .build()
        .map_err(|e| format!("初始化 TLS 失败：{e}"))?;
    let client = imap::connect(
        (account.host.as_str(), account.imap_port),
        account.host.as_str(),
        &tls,
    )
    .map_err(|e| format!("连接 IMAP 失败：{e}"))?;
    client
        .login(&account.username, password)
        .map_err(|(e, _)| format!("IMAP 登录失败：{e}"))
}

/// 按账号复用 IMAP 连接，省掉每次命令的 TLS 握手与 `LOGIN`。
///
/// 借出前用 `NOOP` 探活：服务端断开、密码变了都直接丢弃重建。
/// 命令失败时连接照常归还，坏连接会在下一次借出时被 `NOOP` 发现。
#[derive(Clone, Default)]
pub struct ImapPool {
    entries: Arc<Mutex<HashMap<String, Entry>>>,
}

struct Entry {
    session: ImapSession,
    /// 密码指纹：换了密码就不复用旧会话。
    fingerprint: u64,
    last_used: Instant,
}

impl ImapPool {
    pub fn new() -> Self {
        Self::default()
    }

    /// 借一条可用连接；没有可用连接时新建。
    pub fn session(
        &self,
        account: &MailAccount,
        password: &str,
    ) -> Result<PooledSession<'_>, String> {
        let key = pool_key(account);
        let fingerprint = fingerprint(password);
        let session = match self.checkout(&key, fingerprint) {
            Some(session) => session,
            None => connect_imap(account, password)?,
        };
        Ok(PooledSession {
            pool: self,
            key,
            fingerprint,
            session: Some(session),
        })
    }

    /// 取出一条仍可用的连接；密码变了 / 空闲过久 / `NOOP` 失败都直接丢弃。
    fn checkout(&self, key: &str, fingerprint: u64) -> Option<ImapSession> {
        let mut entries = self.entries.lock().ok()?;
        let entry = entries.remove(key)?;
        if entry.fingerprint != fingerprint || entry.last_used.elapsed() > IDLE_TIMEOUT {
            return None;
        }
        let mut session = entry.session;
        session.noop().ok()?;
        Some(session)
    }

    fn checkin(&self, key: String, session: ImapSession, fingerprint: u64) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert(
                key,
                Entry {
                    session,
                    fingerprint,
                    last_used: Instant::now(),
                },
            );
        }
    }
}

/// 从池里借出的 IMAP 连接：按 `Deref` 当普通 `Session` 用，离开作用域自动归还。
pub struct PooledSession<'a> {
    pool: &'a ImapPool,
    key: String,
    fingerprint: u64,
    session: Option<ImapSession>,
}

impl PooledSession<'_> {
    /// 放弃这条连接，让下一次读取重新建立服务端视图。
    pub fn discard(mut self) {
        if let Some(mut session) = self.session.take() {
            let _ = session.logout();
        }
    }
}

impl Deref for PooledSession<'_> {
    type Target = ImapSession;

    fn deref(&self) -> &ImapSession {
        // 只有 `Drop` 会把 `session` 取空，借用期间一定存在。
        self.session.as_ref().expect("pooled session")
    }
}

impl DerefMut for PooledSession<'_> {
    fn deref_mut(&mut self) -> &mut ImapSession {
        self.session.as_mut().expect("pooled session")
    }
}

impl Drop for PooledSession<'_> {
    fn drop(&mut self) {
        if let Some(session) = self.session.take() {
            self.pool.checkin(self.key.clone(), session, self.fingerprint);
        }
    }
}

fn pool_key(account: &MailAccount) -> String {
    format!(
        "{}@{}:{}",
        account.username, account.host, account.imap_port
    )
}

fn fingerprint(password: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    password.hash(&mut hasher);
    hasher.finish()
}

/// 构造 SMTP 传输：465 走隐式 TLS，其它端口走 STARTTLS。
pub fn smtp_transport(account: &MailAccount, password: &str) -> Result<SmtpTransport, String> {
    let credentials = Credentials::new(account.username.clone(), password.to_string());
    let builder = if account.smtp_port == 465 {
        SmtpTransport::relay(&account.host)
    } else {
        SmtpTransport::starttls_relay(&account.host)
    }
    .map_err(|e| format!("初始化 SMTP 失败：{e}"))?;
    Ok(builder
        .port(account.smtp_port)
        .credentials(credentials)
        .build())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(imap_port: u16) -> MailAccount {
        MailAccount {
            email: "me@example.com".into(),
            username: "me@example.com".into(),
            host: "mail.example.com".into(),
            imap_port,
            smtp_port: 465,
        }
    }

    #[test]
    fn pool_key_is_per_account_and_port() {
        assert_eq!(pool_key(&account(993)), "me@example.com@mail.example.com:993");
        assert_ne!(pool_key(&account(993)), pool_key(&account(143)));
    }

    #[test]
    fn fingerprint_follows_password() {
        assert_eq!(fingerprint("secret"), fingerprint("secret"));
        assert_ne!(fingerprint("secret"), fingerprint("other"));
    }

    #[test]
    fn clones_share_entries() {
        let pool = ImapPool::new();
        let clone = pool.clone();
        assert!(Arc::ptr_eq(&pool.entries, &clone.entries));
    }
}
