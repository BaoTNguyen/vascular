use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use heartd::daemon::{HeartdConfig, HeartdDaemon};
use vascular_pulse::{
    PulseBatchConfig, PulseBatchWriter, bind_pulse_socket, serve_pulse_connection,
};

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_owned())
}

fn load_project_mirrors() -> HashMap<String, PathBuf> {
    let Ok(raw) = std::env::var("VASCULAR_MIRRORS_JSON") else {
        return HashMap::new();
    };
    serde_json::from_str::<HashMap<String, PathBuf>>(&raw).unwrap_or_default()
}

fn discover_cli_bin(env_key: &str, name: &str) -> Option<PathBuf> {
    if let Ok(val) = std::env::var(env_key) {
        let p = PathBuf::from(val);
        if let Ok(canon) = std::fs::canonicalize(&p) {
            return Some(resolve_native_codex(name, canon));
        }
    }
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Ok(home) = std::env::var("HOME") {
        let h = PathBuf::from(home);
        dirs.push(h.join(".local/bin"));
        dirs.push(h.join(".npm-global/bin"));
    }
    for dir in dirs {
        let candidate = dir.join(name);
        if candidate.is_file()
            && let Ok(canon) = std::fs::canonicalize(&candidate)
        {
            return Some(resolve_native_codex(name, canon));
        }
    }
    None
}

/// If `codex` resolves to the npm JS wrapper (`@openai/codex/bin/codex.js`), locate the
/// bundled static musl ELF binary so it can be bind-mounted directly into sandboxes.
fn resolve_native_codex(name: &str, canon: PathBuf) -> PathBuf {
    if name == "codex"
        && canon.extension().and_then(|e| e.to_str()) == Some("js")
        && let Some(pkg_root) = canon.parent().and_then(|p| p.parent())
    {
        let musl = pkg_root.join(
            "node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex",
        );
        if musl.is_file()
            && let Ok(abs) = std::fs::canonicalize(musl)
        {
            return abs;
        }
    }
    canon
}

fn acquire_instance_lock(
    home: &std::path::Path,
) -> Result<std::fs::File, Box<dyn std::error::Error>> {
    std::fs::create_dir_all(home)?;
    let lock_path = home.join("heartd.lock");
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)?;
    file.try_lock().map_err(|_| {
        let holder = std::fs::read_to_string(&lock_path).unwrap_or_default();
        format!(
            "heartd: another instance already holds {} (pid={})",
            lock_path.display(),
            holder.trim()
        )
    })?;
    file.set_len(0)?;
    writeln!(file, "{}", std::process::id())?;
    file.flush()?;
    Ok(file)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let home = PathBuf::from(env_or("VASCULAR_HOME", "/tmp/vascular-home"));
    let _instance_lock = acquire_instance_lock(&home)?;
    let socket = PathBuf::from(env_or(
        "HEARTD_SOCKET",
        &home.join("heartd.sock").to_string_lossy(),
    ));
    let pulse_socket = PathBuf::from(env_or(
        "PULSE_SOCKET",
        &home.join("pulse.sock").to_string_lossy(),
    ));
    let cfg = HeartdConfig {
        instance: env_or("VASCULAR_INSTANCE", "default"),
        pg_dsn: env_or(
            "VASCULAR_PG_DSN",
            "host=/var/run/postgresql dbname=vascular_test",
        ),
        pulse_schema: env_or("VASCULAR_PULSE_SCHEMA", "pulse"),
        home: home.clone(),
        docker_host: env_or("VASCULAR_DOCKER_HOST", "unix:///var/run/docker.sock"),
        default_mirror_dir: std::env::var("VASCULAR_MIRROR_DIR").ok().map(PathBuf::from),
        project_mirrors: load_project_mirrors(),
        mirrors_dir: std::env::var("VASCULAR_MIRRORS_DIR")
            .ok()
            .map(PathBuf::from),
        seats_dir: Some(home.join("seats")),
        claude_bin: discover_cli_bin("VASCULAR_CLAUDE_BIN", "claude"),
        codex_bin: discover_cli_bin("VASCULAR_CODEX_BIN", "codex"),
        agy_bin: discover_cli_bin("VASCULAR_AGY_BIN", "agy"),
        // Only bind-mount a host vascular binary when explicitly requested via VASCULAR_CLI_BIN;
        // otherwise the container image's own ABI-matched /usr/local/bin/vascular is used.
        vascular_bin: std::env::var("VASCULAR_CLI_BIN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .and_then(|p| std::fs::canonicalize(p).ok()),
    };

    let daemon = HeartdDaemon::start(cfg).await?;
    let listener = HeartdDaemon::bind_socket(&socket).await?;
    let pulse_writer =
        PulseBatchWriter::spawn(Arc::clone(daemon.pulse()), PulseBatchConfig::default());
    let pulse_listener = bind_pulse_socket(&pulse_socket).await?;

    // Background spool drain loop.
    let pulse_drain = Arc::clone(daemon.pulse());
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        loop {
            interval.tick().await;
            let _ = pulse_drain.drain_spool().await;
        }
    });

    loop {
        tokio::select! {
            accepted = listener.accept() => {
                if let Ok((stream, _)) = accepted {
                    let d = Arc::clone(&daemon);
                    tokio::spawn(d.serve_connection(stream));
                }
            }
            pulse_acc = pulse_listener.accept() => {
                if let Ok((stream, _)) = pulse_acc {
                    let w = pulse_writer.clone();
                    tokio::spawn(serve_pulse_connection(stream, w));
                }
            }
            _ = tokio::signal::ctrl_c() => {
                break;
            }
        }
    }
    let _ = pulse_writer.flush().await;
    let _ = std::fs::remove_file(&socket);
    let _ = std::fs::remove_file(&pulse_socket);
    Ok(())
}
