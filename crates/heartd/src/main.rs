use std::collections::HashMap;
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

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let home = PathBuf::from(env_or("VASCULAR_HOME", "/tmp/vascular-home"));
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
        claude_bin: std::env::var("VASCULAR_CLAUDE_BIN").ok().map(PathBuf::from),
        vascular_bin: std::env::var("VASCULAR_CLI_BIN")
            .ok()
            .map(PathBuf::from)
            .and_then(|p| std::fs::canonicalize(p).ok())
            .or_else(|| {
                let sandbox_bin = PathBuf::from("target/sandbox/vascular");
                if let Ok(abs) = std::fs::canonicalize(&sandbox_bin) {
                    return Some(abs);
                }
                std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|d| d.join("vascular")))
                    .and_then(|p| std::fs::canonicalize(p).ok())
            }),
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
