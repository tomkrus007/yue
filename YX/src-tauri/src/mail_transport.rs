//! 邮件/日程共享的传输层。
//!
//! IMAP 993 与 SMTP 465 都是裸 TCP/TLS，只能在 Rust 侧建连。把连接与认证放在
//! 这里，邮件（`mail.rs`）和日程邀请（`calendar.rs` 的 iMIP）共用同一套配置，
//! 避免各写一份 TLS/端口逻辑。
//!
//! 约定：
//! - 密码由调用方从钥匙串解出后传入，本模块不读取、不落盘；
//! - 每次命令独立建连（首期不做连接池）。

use std::net::TcpStream;

use lettre::transport::smtp::authentication::Credentials;
use lettre::SmtpTransport;

use crate::mail::MailAccount;

/// 与 `mail.rs` 共用的 IMAP 会话类型。
pub type ImapSession = imap::Session<native_tls::TlsStream<TcpStream>>;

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
