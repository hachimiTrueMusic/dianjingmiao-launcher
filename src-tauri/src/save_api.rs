//! 游戏存档接口（云存档的进阶部分）：存档时机由游戏决定。
//!
//! 启动器在本机 127.0.0.1 的随机端口上监听，启动游戏时传入：
//!   DJM_SAVE_API    http://127.0.0.1:<端口>/v1/save
//!   DJM_SAVE_TOKEN  本次运行的令牌（每次启动都不同，游戏退出后失效）
//!
//! 游戏写完存档后：POST DJM_SAVE_API（Authorization: Bearer DJM_SAVE_TOKEN，可选 JSON {"label": "第 3 关"}），
//! 启动器打包存档目录并上传；GET 同一地址查看云存档状态。见 docs/开发者接入文档.md「六」。
//!
//! 只接受本机连接、Host 为 127.0.0.1 / localhost、没有 Origin（拒绝网页发起的请求）且令牌正确的请求。

use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::hash::{BuildHasher, Hasher};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const MAX_HEAD: usize = 8 * 1024;
const MAX_BODY: usize = 4 * 1024;

/// 游戏的请求。
pub enum Call {
    /// 请求上传存档，label 为存档点名称（可以为空）。
    Save { label: String },
    /// 查看云存档状态。
    Status,
}

/// 处理请求：(游戏 ID, 请求) → (HTTP 状态码, JSON)。
pub type Handler = Arc<dyn Fn(String, Call) -> BoxFuture<'static, (u16, Value)> + Send + Sync>;

pub struct SaveApi {
    port: u16,
    /// 令牌 → 游戏 ID。
    tokens: Mutex<HashMap<String, String>>,
}

impl SaveApi {
    /// 在 127.0.0.1 的随机端口上开始监听（需要在异步运行时中调用）。
    pub fn start(handler: Handler) -> std::io::Result<Arc<SaveApi>> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let api = Arc::new(SaveApi { port: listener.local_addr()?.port(), tokens: Mutex::new(HashMap::new()) });
        let listener = TcpListener::from_std(listener)?;
        let server = api.clone();
        tokio::spawn(async move {
            while let Ok((stream, peer)) = listener.accept().await {
                if !peer.ip().is_loopback() {
                    continue;
                }
                let server = server.clone();
                let handler = handler.clone();
                tokio::spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_secs(10), server.serve(stream, handler)).await;
                });
            }
        });
        Ok(api)
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/v1/save", self.port)
    }

    /// 为一次游戏运行发放新令牌（同一游戏之前的令牌失效）。
    pub fn issue(&self, game_id: &str) -> String {
        let token = random_token();
        let mut tokens = self.tokens.lock().unwrap();
        tokens.retain(|_, id| id != game_id);
        tokens.insert(token.clone(), game_id.to_string());
        token
    }

    /// 游戏退出后令牌失效。
    pub fn revoke(&self, game_id: &str) {
        self.tokens.lock().unwrap().retain(|_, id| id != game_id);
    }

    fn game_for(&self, token: &str) -> Option<String> {
        self.tokens.lock().unwrap().get(token).cloned()
    }

    async fn serve(&self, mut stream: TcpStream, handler: Handler) {
        let (status, body) = match read_request(&mut stream).await {
            Ok(request) => self.route(request, handler).await,
            Err((status, message)) => (status, json!({ "message": message })),
        };
        let _ = stream.write_all(&response(status, &body)).await;
        let _ = stream.shutdown().await;
    }

    async fn route(&self, request: Request, handler: Handler) -> (u16, Value) {
        let host_ok = request.host.as_deref().is_some_and(|host| {
            let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
            name.eq_ignore_ascii_case("127.0.0.1") || name.eq_ignore_ascii_case("localhost")
        });
        if !host_ok || request.origin {
            return (403, json!({ "message": "只接受游戏程序在本机发起的请求。" }));
        }
        let Ok(url) = url::Url::parse(&format!("http://127.0.0.1{}", request.target)) else {
            return (400, json!({ "message": "请求无效。" }));
        };
        if url.path() != "/v1/save" {
            return (404, json!({ "message": "接口不存在。" }));
        }
        let Some(game_id) = request.token.as_deref().and_then(|token| self.game_for(token)) else {
            return (401, json!({ "message": "令牌无效：请使用启动器本次启动游戏时传入的 DJM_SAVE_TOKEN。" }));
        };
        match request.method.as_str() {
            "GET" => handler(game_id, Call::Status).await,
            "POST" => {
                let from_body = serde_json::from_slice::<Value>(&request.body)
                    .ok()
                    .and_then(|body| body.get("label").and_then(Value::as_str).map(String::from));
                let from_query = url.query_pairs().find(|(key, _)| key == "label").map(|(_, value)| value.into_owned());
                let label = clean_label(&from_body.or(from_query).unwrap_or_default());
                handler(game_id, Call::Save { label }).await
            }
            _ => (405, json!({ "message": "只支持 GET 和 POST。" })),
        }
    }
}

/// 存档点名称：去掉控制字符，最多 40 个字符。
pub fn clean_label(text: &str) -> String {
    text.chars().filter(|c| !c.is_control() && !matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')).take(40).collect::<String>().trim().to_string()
}

fn random_token() -> String {
    // RandomState 的密钥来自操作系统随机数；四个 64 位输出拼成 256 位令牌。
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    (0..4u64)
        .map(|i| {
            let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
            hasher.write_u64(i);
            hasher.write_u128(nanos);
            format!("{:016x}", hasher.finish())
        })
        .collect()
}

struct Request {
    method: String,
    target: String,
    host: Option<String>,
    origin: bool,
    token: Option<String>,
    body: Vec<u8>,
}

async fn read_request(stream: &mut TcpStream) -> Result<Request, (u16, &'static str)> {
    let mut buffer = Vec::with_capacity(1024);
    let head_end = loop {
        let mut chunk = [0u8; 1024];
        let read = stream.read(&mut chunk).await.map_err(|_| (400, "请求无效。"))?;
        if read == 0 {
            return Err((400, "请求无效。"));
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break end;
        }
        if buffer.len() > MAX_HEAD {
            return Err((431, "请求头太大。"));
        }
    };
    let head = std::str::from_utf8(&buffer[..head_end]).map_err(|_| (400, "请求无效。"))?;
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, target) = (first.next().unwrap_or_default().to_string(), first.next().unwrap_or_default().to_string());
    if !target.starts_with('/') {
        return Err((400, "请求无效。"));
    }
    let mut request = Request { method, target, host: None, origin: false, token: None, body: Vec::new() };
    let mut length = 0usize;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else { continue };
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "host" => request.host = Some(value.to_string()),
            "origin" => request.origin = true,
            "authorization" => request.token = value.strip_prefix("Bearer ").map(|t| t.trim().to_string()),
            "x-djm-token" => request.token = Some(value.to_string()),
            "content-length" => length = value.parse().map_err(|_| (400, "请求无效。"))?,
            "transfer-encoding" => return Err((411, "请使用 Content-Length。")),
            _ => {}
        }
    }
    if length > MAX_BODY {
        return Err((413, "请求内容太大（最多 4 KB）。"));
    }
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let mut chunk = [0u8; 1024];
        let read = stream.read(&mut chunk).await.map_err(|_| (400, "请求无效。"))?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(length);
    request.body = body;
    Ok(request)
}

fn response(status: u16, body: &Value) -> Vec<u8> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        411 => "Length Required",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    };
    let body = body.to_string();
    let mut out = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    out.extend_from_slice(body.as_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn send(port: u16, raw: String) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(raw.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        stream.read_to_end(&mut out).await.unwrap();
        let text = String::from_utf8(out).unwrap();
        let status = text[9..12].parse().unwrap();
        let body = text.split_once("\r\n\r\n").unwrap().1;
        (status, serde_json::from_str(body).unwrap())
    }

    #[tokio::test]
    async fn tokens_hosts_and_labels() {
        let handler: Handler = Arc::new(|game, call| {
            Box::pin(async move {
                match call {
                    Call::Save { label } => (202, json!({ "game": game, "label": label })),
                    Call::Status => (200, json!({ "game": game })),
                }
            })
        });
        let api = SaveApi::start(handler).unwrap();
        assert!(api.url().starts_with("http://127.0.0.1:"));
        let token = api.issue("demo");
        assert_eq!(token.len(), 64);
        assert_ne!(token, api.issue("other"));
        let port = api.port;
        let post = |headers: &str, body: &str| {
            format!("POST /v1/save HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len())
        };

        let (status, body) = send(port, post(&format!("Authorization: Bearer {token}\r\nContent-Type: application/json\r\n"), r#"{"label":"第 3 关\u0007"}"#)).await;
        assert_eq!((status, body["game"].as_str(), body["label"].as_str()), (202, Some("demo"), Some("第 3 关")));
        let (status, body) = send(port, format!("GET /v1/save HTTP/1.1\r\nHost: localhost:{port}\r\nX-DJM-Token: {token}\r\n\r\n")).await;
        assert_eq!((status, body["game"].as_str()), (200, Some("demo")));
        let (status, body) = send(port, format!("POST /v1/save?label=%E5%AD%98%E6%A1%A3%E7%82%B9 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\n\r\n")).await;
        assert_eq!((status, body["label"].as_str()), (202, Some("存档点")));

        // 令牌错误、网页发起（Origin）、Host 不是本机（DNS 重绑定）、令牌失效后都被拒绝。
        assert_eq!(send(port, post("Authorization: Bearer nope\r\n", "")).await.0, 401);
        assert_eq!(send(port, post(&format!("Authorization: Bearer {token}\r\nOrigin: https://evil.example\r\n"), "")).await.0, 403);
        let rebound = format!("POST /v1/save HTTP/1.1\r\nHost: evil.example\r\nAuthorization: Bearer {token}\r\n\r\n");
        assert_eq!(send(port, rebound).await.0, 403);
        assert_eq!(send(port, format!("POST /other HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\n\r\n")).await.0, 404);
        let large = format!("POST /v1/save HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nContent-Length: 5000\r\n\r\n");
        assert_eq!(send(port, large).await.0, 413);
        api.revoke("demo");
        assert_eq!(send(port, post(&format!("Authorization: Bearer {token}\r\n"), "")).await.0, 401);
    }
}
