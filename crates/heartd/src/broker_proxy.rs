use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

use crate::broker::{BrokerAuthError, CredentialBroker};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// Host-side credential-injecting HTTP proxy backed by `CredentialBroker`.
///
/// Workers send requests with `X-Vascular-Run-Token: vsc_tok_...` (or `Authorization: Bearer vsc_tok_...`)
/// and `X-Vascular-Target-Host: api.anthropic.com`. The proxy validates `(token, host, method, path, budget)`,
/// strips the run token, injects the real secret header in memory only, and forwards to upstream.
pub struct BrokerProxyHandle {
    pub addr: SocketAddr,
    shutdown: Option<oneshot::Sender<()>>,
}

impl BrokerProxyHandle {
    pub fn close(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

/// Starts the host-side `CredentialBroker` HTTP proxy on `127.0.0.1:0`.
/// `upstream_override` (if `Some`) routes all authorized requests to that local address (used for testing).
pub async fn start_broker_proxy(
    broker: Arc<CredentialBroker>,
    upstream_override: Option<SocketAddr>,
) -> std::io::Result<BrokerProxyHandle> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let (tx, mut rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let b = Arc::clone(&broker);
                    tokio::spawn(async move {
                        let _ = handle_client(stream, b, upstream_override).await;
                    });
                }
            }
        }
    });

    Ok(BrokerProxyHandle {
        addr,
        shutdown: Some(tx),
    })
}

async fn write_error(stream: &mut TcpStream, status: u16, reason: &str, msg: &str) {
    let body = format!("{{\"error\":\"{msg}\"}}");
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn handle_client(
    stream: TcpStream,
    broker: Arc<CredentialBroker>,
    upstream_override: Option<SocketAddr>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() != 3 {
        let mut s = reader.into_inner();
        write_error(&mut s, 400, "Bad Request", "malformed request line").await;
        return Ok(());
    }
    let method = parts[0].to_owned();
    let raw_target = parts[1].to_owned();
    let version = parts[2].to_owned();

    // Parse path (strip scheme+host if absolute-form HTTP proxy URL).
    let path = if raw_target.starts_with("http://") || raw_target.starts_with("https://") {
        raw_target
            .splitn(4, '/')
            .nth(3)
            .map(|p| format!("/{p}"))
            .unwrap_or_else(|| "/".to_owned())
    } else {
        raw_target.clone()
    };

    let mut headers: Vec<(String, String)> = Vec::new();
    let mut header_bytes = request_line.len();
    let mut content_length: usize = 0;
    let mut run_token: Option<String> = None;
    let mut target_host: Option<String> = None;

    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        header_bytes += n;
        if header_bytes > MAX_HEADER_BYTES {
            let mut s = reader.into_inner();
            write_error(
                &mut s,
                431,
                "Request Header Fields Too Large",
                "headers too large",
            )
            .await;
            return Ok(());
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let Some((name, val)) = trimmed.split_once(':') else {
            continue;
        };
        let name_trim = name.trim();
        let val_trim = val.trim();
        let lower = name_trim.to_ascii_lowercase();

        if lower == "content-length" {
            content_length = val_trim.parse::<usize>().unwrap_or(0);
        } else if lower == "x-vascular-run-token" {
            run_token = Some(val_trim.to_owned());
            continue; // Strip run token so it never goes upstream.
        } else if lower == "x-vascular-target-host" {
            target_host = Some(val_trim.to_owned());
            continue; // Strip internal routing header.
        } else if lower == "authorization" && val_trim.starts_with("Bearer vsc_tok_") {
            run_token = Some(val_trim.trim_start_matches("Bearer ").trim().to_owned());
            continue; // Strip run token; real auth header will be injected below.
        } else if lower == "x-api-key" && val_trim.starts_with("vsc_tok_") {
            run_token = Some(val_trim.to_owned());
            continue;
        } else if lower == "host" && target_host.is_none() {
            let h = val_trim.split(':').next().unwrap_or(val_trim);
            target_host = Some(h.to_owned());
        }
        if lower.starts_with("proxy-") {
            continue;
        }
        headers.push((name_trim.to_owned(), val_trim.to_owned()));
    }

    if content_length > MAX_BODY_BYTES {
        let mut s = reader.into_inner();
        write_error(&mut s, 413, "Payload Too Large", "body exceeds 16MB limit").await;
        return Ok(());
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body).await?;
    }
    let mut client = reader.into_inner();

    let Some(token) = run_token else {
        write_error(&mut client, 401, "Unauthorized", "missing run token").await;
        return Ok(());
    };
    let Some(host) = target_host else {
        write_error(&mut client, 400, "Bad Request", "missing target host").await;
        return Ok(());
    };

    let auth = match broker.authorize_route(&token, &host, &method, &path, Instant::now()) {
        Ok(a) => a,
        Err(
            BrokerAuthError::UnknownToken | BrokerAuthError::Revoked | BrokerAuthError::Expired,
        ) => {
            write_error(
                &mut client,
                401,
                "Unauthorized",
                "invalid, revoked, or expired run token",
            )
            .await;
            return Ok(());
        }
        Err(BrokerAuthError::HostMismatch { .. } | BrokerAuthError::RouteDenied { .. }) => {
            write_error(
                &mut client,
                403,
                "Forbidden",
                "target host or route denied by lease policy",
            )
            .await;
            return Ok(());
        }
        Err(BrokerAuthError::BudgetExceeded { .. }) => {
            write_error(
                &mut client,
                429,
                "Too Many Requests",
                "per-run request budget exceeded",
            )
            .await;
            return Ok(());
        }
        Err(BrokerAuthError::MissingUpstreamSecret(_)) => {
            write_error(
                &mut client,
                502,
                "Bad Gateway",
                "upstream secret unavailable",
            )
            .await;
            return Ok(());
        }
    };

    // Connect to upstream (test override or real host:80).
    let upstream_res = match upstream_override {
        Some(addr) => TcpStream::connect(addr).await,
        None => TcpStream::connect((host.as_str(), 80)).await,
    };
    let Ok(mut upstream) = upstream_res else {
        write_error(
            &mut client,
            502,
            "Bad Gateway",
            "upstream connection failed",
        )
        .await;
        return Ok(());
    };

    // Forward request with real injected secret header (never persisted; dropped immediately).
    let mut out = format!("{method} {path} {version}\r\n");
    let inject_lower = auth.header_name.to_ascii_lowercase();
    for (k, v) in &headers {
        let lower = k.to_ascii_lowercase();
        if lower == inject_lower || lower == "connection" {
            continue;
        }
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str(&format!(
        "{}: {}\r\n",
        auth.header_name,
        auth.header_value.expose()
    ));
    out.push_str("connection: close\r\n\r\n");

    upstream.write_all(out.as_bytes()).await?;
    if !body.is_empty() {
        upstream.write_all(&body).await?;
    }
    upstream.flush().await?;

    // Stream upstream response back to the worker, scrubbing any accidental echo of the leased secret.
    let mut resp_buf = Vec::new();
    upstream.read_to_end(&mut resp_buf).await?;
    let secret_raw = auth.header_value.expose();
    if !secret_raw.is_empty() {
        let text = String::from_utf8_lossy(&resp_buf);
        if text.contains(secret_raw) {
            let scrubbed = text.replace(secret_raw, "[REDACTED:leased-secret]");
            client.write_all(scrubbed.as_bytes()).await?;
            let _ = client.shutdown().await;
            return Ok(());
        }
    }
    client.write_all(&resp_buf).await?;
    let _ = client.shutdown().await;
    Ok(())
}
