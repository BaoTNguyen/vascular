use std::process::Stdio;

use tokio::process::Command;

use crate::error::{HeartdError, Result};

#[derive(Clone, Debug)]
pub struct DockerRunner {
    docker_host: String,
}

#[derive(Clone, Debug)]
pub struct LabeledContainer {
    pub container_id: String,
    pub run_id: String,
    pub idempotency_key: String,
    pub running: bool,
    pub exit_code: Option<i32>,
}

impl DockerRunner {
    pub fn new(docker_host: impl Into<String>) -> Self {
        Self {
            docker_host: docker_host.into(),
        }
    }

    pub fn command(&self) -> Command {
        let mut cmd = Command::new("docker");
        cmd.env("DOCKER_HOST", &self.docker_host)
            .env_remove("DOCKER_CONTEXT");
        cmd
    }

    pub async fn run_checked(&self, args: &[&str]) -> Result<String> {
        let out = self.command().args(args).output().await?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(HeartdError::Docker(format!(
                "docker {} failed: {}",
                args.join(" "),
                stderr.trim()
            )));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    }

    pub async fn create_tmpfs_volume(
        &self,
        name: &str,
        size_mb: u64,
        uid: u64,
        gid: u64,
        mode: Option<&str>,
    ) -> Result<()> {
        let opts = match mode {
            Some(m) => format!("size={size_mb}m,uid={uid},gid={gid},mode={m}"),
            None => format!("size={size_mb}m,uid={uid},gid={gid}"),
        };
        self.run_checked(&[
            "volume",
            "create",
            "--driver",
            "local",
            "--opt",
            "type=tmpfs",
            "--opt",
            "device=tmpfs",
            "--opt",
            &format!("o={opts}"),
            name,
        ])
        .await?;
        Ok(())
    }

    pub async fn remove_volume(&self, name: &str) {
        let _ = self
            .command()
            .args(["volume", "rm", "-f", name])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }

    pub async fn create_internal_network(&self, name: &str) -> Result<()> {
        self.run_checked(&["network", "create", "--internal", name])
            .await?;
        Ok(())
    }

    pub async fn remove_network(&self, name: &str) {
        let _ = self
            .command()
            .args(["network", "rm", name])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }

    pub async fn kill_and_remove(&self, container: &str) {
        let _ = self
            .command()
            .args(["rm", "-f", container])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }

    pub async fn wait_container(&self, container: &str) -> Result<i32> {
        let out = self.run_checked(&["wait", container]).await?;
        out.parse::<i32>()
            .map_err(|e| HeartdError::Docker(format!("invalid exit code `{out}`: {e}")))
    }

    pub async fn list_labeled_containers(&self, instance: &str) -> Result<Vec<LabeledContainer>> {
        let filter = format!("label=vascular.instance={instance}");
        let ids_raw = self
            .run_checked(&["ps", "-a", "--filter", &filter, "--format", "{{.ID}}"])
            .await?;
        let mut out = Vec::new();
        for id in ids_raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
            let fmt = "{{index .Config.Labels \"vascular.run_id\"}}\t{{index .Config.Labels \"vascular.idempotency_key\"}}\t{{.State.Running}}\t{{.State.ExitCode}}";
            let Ok(line) = self.run_checked(&["inspect", "--format", fmt, id]).await else {
                continue;
            };
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() != 4 {
                continue;
            }
            let running = parts[2] == "true";
            let exit_code = if running { None } else { parts[3].parse().ok() };
            out.push(LabeledContainer {
                container_id: id.to_owned(),
                run_id: parts[0].to_owned(),
                idempotency_key: parts[1].to_owned(),
                running,
                exit_code,
            });
        }
        Ok(out)
    }
}
