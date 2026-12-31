use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use vascular_contracts::run_manifest::{RunManifest, RunManifestRunnerVendor};
use vascular_contracts::runner_event::RunnerEvent;
use vascular_contracts::sandbox_profile::{
    SandboxProfile, SandboxProfileNetworkMode, SandboxProfileRuntime,
};
use vascular_policy::{PROTECTED_READONLY_PATHS, assert_hard_floor};
use vascular_pulse::{PulseStore, RunRecord};

use crate::adapters::{
    AgyAdapter, ClaudeAdapter, CodexAdapter, CommandAdapter, LocalAdapter, MapOutcome,
};
use crate::docker::DockerRunner;
use crate::error::{HeartdError, Result};

const PROXY_SCRIPT: &str = r#"
import asyncio, json, os
from urllib.parse import urlsplit
ALLOW = {tuple(h.rsplit(":", 1)) for h in os.environ["ALLOW"].split(",") if h}
GATEWAY = os.environ.get("MODEL_GATEWAY", "").strip()
GW_HOST, GW_PORT = (GATEWAY.rsplit(":", 1) if ":" in GATEWAY else ("", ""))
async def pipe(r, w):
    try:
        while data := await r.read(65536):
            w.write(data); await w.drain()
    finally:
        w.close()
async def handle(r, w):
    raw_line = await r.readline()
    if not raw_line:
        w.close(); return
    line = raw_line.decode(errors="replace").strip()
    parts = line.split()
    if len(parts) != 3:
        w.write(b"HTTP/1.1 403 Forbidden\r\n\r\n"); await w.drain(); w.close(); return
    if parts[0] == "CONNECT" and ":" in parts[1]:
        while (await r.readline()) not in (b"\r\n", b"\n", b""): pass
        host, port = parts[1].rsplit(":", 1)
        if (host.lower(), port) not in ALLOW:
            print(json.dumps({"decision":"deny","host":host,"port":port}), flush=True)
            w.write(b"HTTP/1.1 403 Forbidden\r\n\r\n"); await w.drain(); w.close(); return
        try:
            ur, uw = await asyncio.open_connection(host, int(port))
        except OSError:
            w.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n"); await w.drain(); w.close(); return
        print(json.dumps({"decision":"allow","host":host,"port":port}), flush=True)
        w.write(b"HTTP/1.1 200 Connection Established\r\n\r\n"); await w.drain()
        await asyncio.gather(pipe(r, uw), pipe(ur, w), return_exceptions=True)
        return
    if GW_HOST and parts[1].startswith("http://"):
        u = urlsplit(parts[1])
        host = (u.hostname or "").lower()
        port = str(u.port or 80)
        if (host, port) not in ALLOW:
            print(json.dumps({"decision":"deny","host":host,"port":port}), flush=True)
            w.write(b"HTTP/1.1 403 Forbidden\r\n\r\n"); await w.drain(); w.close(); return
        hdrs = []
        while True:
            h = await r.readline()
            if h in (b"\r\n", b"\n", b""): break
            hl = h.decode(errors="replace")
            if hl.lower().startswith("proxy-"): continue
            hdrs.append(h)
        try:
            ur, uw = await asyncio.open_connection(GW_HOST, int(GW_PORT))
        except OSError:
            w.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n"); await w.drain(); w.close(); return
        print(json.dumps({"decision":"allow","host":host,"port":port,"gateway":GATEWAY}), flush=True)
        path = (u.path or "/") + (("?" + u.query) if u.query else "")
        uw.write(f"{parts[0]} {path} {parts[2]}\r\n".encode())
        for h in hdrs: uw.write(h)
        uw.write(b"\r\n")
        await uw.drain()
        await asyncio.gather(pipe(r, uw), pipe(ur, w), return_exceptions=True)
        return
    w.write(b"HTTP/1.1 403 Forbidden\r\n\r\n"); await w.drain(); w.close()
async def main():
    s = await asyncio.start_server(handle, "0.0.0.0", 3128)
    print(json.dumps({"ready": True}), flush=True)
    async with s: await s.serve_forever()
asyncio.run(main())
"#;

pub struct SandboxLaunch {
    pub instance: String,
    pub manifest: RunManifest,
    pub manifest_hash: String,
    pub profile: SandboxProfile,
    pub brief_dir: PathBuf,
    pub kit_dir: Option<PathBuf>,
    pub mirror_dir: Option<PathBuf>,
    pub seat_cred_file: Option<PathBuf>,
    pub claude_bin: Option<PathBuf>,
    pub codex_bin: Option<PathBuf>,
    pub agy_bin: Option<PathBuf>,
    pub vascular_bin: Option<PathBuf>,
    pub command: Vec<String>,
    pub scratch_root: PathBuf,
    pub release_writer_on_finish: Option<(String, String)>,
}

pub struct SandboxOutcome {
    pub status: String,
    pub exit_code: Option<i32>,
    pub artifact_hashes: Value,
    pub session_id: Option<String>,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub cost_usd: f64,
}

#[derive(Default)]
struct StreamStats {
    session_id: Option<String>,
    tokens_in: i64,
    tokens_out: i64,
    cost_usd: f64,
}

pub struct SandboxNames {
    container: String,
    prep: String,
    proxy: String,
    network: String,
    vol_work: String,
    vol_cfg: String,
    vol_out: String,
    scratch: PathBuf,
}

impl SandboxNames {
    pub fn new(instance: &str, run_id: &str, scratch_root: &Path) -> Self {
        let tag = format!(
            "vsc-{}-{}",
            instance.replace('_', "-"),
            run_id.replace('_', "-")
        );
        Self {
            container: format!("{tag}-ctr"),
            prep: format!("{tag}-prep"),
            proxy: format!("{tag}-proxy"),
            network: format!("{tag}-net"),
            vol_work: format!("{tag}-work"),
            vol_cfg: format!("{tag}-cfg"),
            vol_out: format!("{tag}-out"),
            scratch: scratch_root.join(run_id),
        }
    }
}

pub async fn prepare_isolated_clone(
    mirror: &Path,
    dest: &Path,
    base_commit: Option<&str>,
) -> Result<()> {
    let run_git = |args: Vec<String>| async move {
        let out = Command::new("git").args(&args).output().await?;
        if !out.status.success() {
            return Err(HeartdError::Git(
                String::from_utf8_lossy(&out.stderr).trim().to_owned(),
            ));
        }
        Ok(())
    };
    let m = mirror.to_string_lossy().into_owned();
    let d = dest.to_string_lossy().into_owned();
    run_git(vec![
        "clone".into(),
        "--local".into(),
        "--no-hardlinks".into(),
        "--dissociate".into(),
        "-q".into(),
        m,
        d.clone(),
    ])
    .await?;
    run_git(vec![
        "-C".into(),
        d.clone(),
        "remote".into(),
        "remove".into(),
        "origin".into(),
    ])
    .await?;
    if let Some(sha) = base_commit
        && sha.len() == 40
        && !sha.chars().all(|c| c == '0')
    {
        // Starting on another commit could hand the agent a different project's code.
        run_git(vec![
            "-C".into(),
            d.clone(),
            "-c".into(),
            "core.hooksPath=/dev/null".into(),
            "-c".into(),
            "core.fsmonitor=false".into(),
            "checkout".into(),
            "--detach".into(),
            "-q".into(),
            sha.to_owned(),
        ])
        .await?;
    }
    run_git(vec![
        "-C".into(),
        d,
        "-c".into(),
        "core.hooksPath=/dev/null".into(),
        "-c".into(),
        "core.fsmonitor=false".into(),
        "-c".into(),
        "core.sshCommand=false".into(),
        "rev-parse".into(),
        "HEAD".into(),
    ])
    .await
}

fn image_ref_for_docker(image: &str) -> String {
    if let Some((tag, digest)) = image.split_once("@sha256:")
        && (digest.chars().all(|c| c == 'a') || digest.chars().all(|c| c == 'f'))
    {
        return tag.to_owned();
    }
    image.to_owned()
}

pub fn build_phase2_run_args(
    names: &SandboxNames,
    launch: &SandboxLaunch,
    network_name: Option<&str>,
    ro_overlays: &[(PathBuf, String)],
    container_cmd: &[String],
) -> Vec<String> {
    let p = &launch.profile;
    let runtime = match p.runtime {
        SandboxProfileRuntime::Runc => "runc",
        SandboxProfileRuntime::Runsc => "runsc",
    };
    let nofile = p.limits.nofile.unwrap_or(1024);
    let mut args = vec![
        "run".into(),
        "-d".into(),
        "--name".into(),
        names.container.clone(),
        "--init".into(),
        format!("--runtime={runtime}"),
        "--read-only".into(),
        "--cap-drop".into(),
        "ALL".into(),
        "--security-opt".into(),
        "no-new-privileges:true".into(),
        "--pids-limit".into(),
        p.limits.pids.to_string(),
        "--memory".into(),
        format!("{}m", p.limits.memory_mb),
        "--cpus".into(),
        format!("{}", p.limits.cpus),
        "--ulimit".into(),
        format!("nofile={nofile}:{nofile}"),
        "--user".into(),
        format!("{}:{}", p.user.uid, p.user.gid),
        "--tmpfs".into(),
        if launch
            .manifest
            .role
            .as_ref()
            .is_some_and(|r| r.as_str() == "checker")
        {
            "/tmp:rw,nosuid,nodev,exec,size=512m".into()
        } else {
            "/tmp:rw,nosuid,nodev,size=512m".into()
        },
        "--label".into(),
        format!("vascular.instance={}", launch.instance),
        "--label".into(),
        format!("vascular.run_id={}", launch.manifest.run_id.as_str()),
        "--label".into(),
        format!(
            "vascular.idempotency_key={}",
            launch.manifest.idempotency_key.as_str()
        ),
        "-v".into(),
        format!("{}:/work:rw", names.vol_work),
        "-v".into(),
        format!("{}:/run/claude-config:rw", names.vol_cfg),
        "-v".into(),
        format!("{}:/vascular/brief:ro", launch.brief_dir.display()),
        "-v".into(),
        format!("{}:/vascular/out:rw", names.vol_out),
    ];

    match network_name {
        Some(net) => args.extend([
            "--network".into(),
            net.into(),
            "-e".into(),
            "HTTPS_PROXY=http://vsbx-proxy:3128".into(),
            "-e".into(),
            "HTTP_PROXY=http://vsbx-proxy:3128".into(),
            "-e".into(),
            "NO_PROXY=".into(),
        ]),
        None => args.extend(["--network".into(), "none".into()]),
    }

    for (host_src, ctr_dst) in ro_overlays {
        args.extend(["-v".into(), format!("{}:{ctr_dst}:ro", host_src.display())]);
    }
    if let Some(bin) = &launch.claude_bin {
        args.extend([
            "-v".into(),
            format!("{}:/usr/local/bin/claude:ro", bin.display()),
        ]);
    }
    if let Some(bin) = &launch.codex_bin {
        args.extend([
            "-v".into(),
            format!("{}:/usr/local/bin/codex:ro", bin.display()),
        ]);
        if let Some(code_mode) = bin.parent().map(|d| d.join("codex-code-mode-host"))
            && code_mode.is_file()
        {
            args.extend([
                "-v".into(),
                format!(
                    "{}:/usr/local/bin/codex-code-mode-host:ro",
                    code_mode.display()
                ),
            ]);
        }
    }
    if let Some(bin) = &launch.agy_bin {
        args.extend([
            "-v".into(),
            format!("{}:/usr/local/bin/agy:ro", bin.display()),
        ]);
    }
    if let Some(bin) = &launch.vascular_bin {
        args.extend([
            "-v".into(),
            format!("{}:/usr/local/bin/vascular:ro", bin.display()),
        ]);
    }

    // heartd stays strictly language-agnostic: project-specific toolchain paths
    // (RUSTUP_HOME, CARGO_HOME, node_modules, etc.) belong in the project's container image.
    args.extend([
        "-e".into(),
        "HOME=/tmp".into(),
        "-e".into(),
        "CLAUDE_CONFIG_DIR=/run/claude-config".into(),
        "-e".into(),
        "CODEX_HOME=/run/claude-config".into(),
    ]);
    for (k, v) in &p.env {
        args.extend(["-e".into(), format!("{}={v}", k.as_str())]);
    }

    args.extend([
        "-w".into(),
        "/work".into(),
        image_ref_for_docker(p.image.as_str()),
    ]);
    args.extend(container_cmd.iter().cloned());
    args
}

async fn tar_dir_into_container(
    docker: &DockerRunner,
    src_dir: &Path,
    container: &str,
    dst_dir: &str,
) -> Result<()> {
    let tar_bytes = Command::new("tar")
        .arg("-C")
        .arg(src_dir)
        .args(["-cf", "-", "."])
        .output()
        .await?;
    if !tar_bytes.status.success() {
        return Err(HeartdError::Docker("host tar failed".into()));
    }
    let mut child = docker
        .command()
        .args(["exec", "-i", container, "tar", "-C", dst_dir, "-xf", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&tar_bytes.stdout).await?;
    }
    let out = child.wait_with_output().await?;
    if !out.status.success() {
        return Err(HeartdError::Docker(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    Ok(())
}

async fn copy_file_into_container(
    docker: &DockerRunner,
    src_file: &Path,
    container: &str,
    dst_dir: &str,
    chmod_mode: &str,
) -> Result<()> {
    let parent = src_file
        .parent()
        .ok_or_else(|| HeartdError::Docker("invalid credential path".into()))?;
    let name = src_file
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| HeartdError::Docker("invalid credential filename".into()))?;
    let tar_out = Command::new("tar")
        .arg("-C")
        .arg(parent)
        .args(["-cf", "-", name])
        .output()
        .await?;
    if !tar_out.status.success() {
        return Err(HeartdError::Docker("host tar of credentials failed".into()));
    }
    let shell_cmd = format!("tar -C {dst_dir} -xf - && chmod {chmod_mode} {dst_dir}/{name}");
    let mut child = docker
        .command()
        .args(["exec", "-i", container, "sh", "-c", &shell_cmd])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&tar_out.stdout).await?;
    }
    let out = child.wait_with_output().await?;
    if !out.status.success() {
        return Err(HeartdError::Docker(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    Ok(())
}

fn prepare_ro_overlays(clone_dir: &Path, snap_dir: &Path) -> Result<Vec<(PathBuf, String)>> {
    let mut overlays = Vec::new();
    for (idx, ctr_path) in PROTECTED_READONLY_PATHS.iter().enumerate() {
        let Some(rel) = ctr_path.strip_prefix("/work/") else {
            continue;
        };
        let src = clone_dir.join(rel);
        if !src.exists() {
            continue;
        }
        let dst = snap_dir.join(format!("ro-{idx}"));
        if src.is_dir() {
            copy_dir_recursive(&src, &dst)?;
        } else {
            fs::copy(&src, &dst)?;
        }
        overlays.push((dst, (*ctr_path).to_owned()));
    }
    Ok(overlays)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let target = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn copy_dir_recursive_safe(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ftype = entry.file_type()?;
        if ftype.is_symlink() {
            return Err(HeartdError::Docker(format!(
                "refusing symlink in kit directory: {}",
                entry.path().display()
            )));
        }
        let target = dst.join(entry.file_name());
        if ftype.is_dir() {
            copy_dir_recursive_safe(&entry.path(), &target)?;
        } else if ftype.is_file() {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Materializes `capillaries` kit files (`.claude/**`, `.codex/**`) into read-only
/// overlay directories so the builder sees managed settings & skills without polluting
/// `/work` git diffs. Returns the path to `managed-settings.json` if present so it can
/// also be staged into `CLAUDE_CONFIG_DIR`.
fn prepare_kit_overlays(
    kit_dir: &Path,
    snap_dir: &Path,
    ro_overlays: &mut Vec<(PathBuf, String)>,
) -> Result<Option<PathBuf>> {
    if !kit_dir.exists() {
        return Ok(None);
    }
    let mut managed_settings: Option<PathBuf> = None;
    for top in [".claude", ".codex", ".agents"] {
        let src = kit_dir.join(top);
        if !src.is_dir() {
            continue;
        }
        let ctr_target = format!("/work/{top}");
        let dst = snap_dir.join(format!("kit-{}", top.trim_start_matches('.')));
        if let Some(pos) = ro_overlays.iter().position(|(_, t)| t == &ctr_target) {
            let (existing_src, _) = ro_overlays.remove(pos);
            if existing_src.is_dir() {
                copy_dir_recursive(&existing_src, &dst)?;
            }
        }
        copy_dir_recursive_safe(&src, &dst)?;
        ro_overlays.push((dst.clone(), ctr_target));
        if top == ".claude" {
            let ms = dst.join("managed-settings.json");
            if ms.is_file() {
                managed_settings = Some(ms);
            }
        }
    }
    Ok(managed_settings)
}

async fn emit_pulse_event(
    pulse: &PulseStore,
    manifest: &RunManifest,
    manifest_hash: &str,
    kind: &str,
    payload: Value,
) {
    let env = json!({
        "ts": chrono::Utc::now().to_rfc3339(),
        "source": "heartd",
        "kind": kind,
        "project": manifest.project.as_str(),
        "run_id": manifest.run_id.as_str(),
        "manifest_hash": manifest_hash,
        "payload": payload,
    });
    let _ = pulse.emit_json(&env.to_string()).await;
}

async fn wait_proxy_ready(docker: &DockerRunner, proxy_name: &str) {
    let mut child = match docker
        .command()
        .args(["logs", "-f", proxy_name])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => {
            tokio::time::sleep(Duration::from_millis(200)).await;
            return;
        }
    };
    let read_fut = async {
        if let Some(out) = child.stdout.take() {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.contains("\"ready\"") {
                    break;
                }
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(3), read_fut).await;
    let _ = child.kill().await;
    let _ = child.wait().await;
}

async fn setup_proxy_if_needed(
    docker: &DockerRunner,
    profile: &SandboxProfile,
    names: &SandboxNames,
    image: &str,
) -> Result<Option<String>> {
    if !matches!(profile.network.mode, SandboxProfileNetworkMode::Proxy)
        || profile.network.allow.is_empty()
    {
        return Ok(None);
    }
    let allow_csv = profile
        .network
        .allow
        .iter()
        .map(|a| format!("{}:{}", a.host.as_str(), a.port))
        .collect::<Vec<_>>()
        .join(",");
    let allow_env = format!("ALLOW={allow_csv}");
    let gateway_env = std::env::var("VASCULAR_MODEL_GATEWAY")
        .ok()
        .map(|g| format!("MODEL_GATEWAY={g}"));
    let mut proxy_args: Vec<&str> = vec![
        "run",
        "-d",
        "--init",
        "--name",
        &names.proxy,
        "-e",
        &allow_env,
    ];
    if let Some(ref gw) = gateway_env {
        proxy_args.push("-e");
        proxy_args.push(gw);
    }
    proxy_args.extend([image, "python3", "-c", PROXY_SCRIPT]);
    // Create the internal network and start the proxy container concurrently.
    let (net_res, proxy_res) = tokio::join!(
        docker.create_internal_network(&names.network),
        docker.run_checked(&proxy_args),
    );
    net_res?;
    proxy_res?;
    let connect_args = [
        "network",
        "connect",
        "--alias",
        "vsbx-proxy",
        &names.network,
        &names.proxy,
    ];
    let (connect_res, _) = tokio::join!(
        docker.run_checked(&connect_args),
        wait_proxy_ready(docker, &names.proxy),
    );
    connect_res?;
    Ok(Some(names.network.clone()))
}

async fn emit_mapped_outcome(
    outcome: std::result::Result<MapOutcome, String>,
    line: &str,
    pulse: &PulseStore,
    manifest: &RunManifest,
    manifest_hash: &str,
    stats: &mut StreamStats,
) {
    match outcome {
        Ok(MapOutcome::Events(evs)) => {
            for ev in evs {
                record_stream_stats(&ev, pulse, manifest.run_id.as_str(), stats).await;
                let val = serde_json::to_value(ev).unwrap_or(Value::Null);
                emit_pulse_event(pulse, manifest, manifest_hash, "runner.event", val).await;
            }
        }
        Ok(MapOutcome::Ignored) => {}
        Ok(MapOutcome::Unknown { kind, raw }) => {
            emit_pulse_event(
                pulse,
                manifest,
                manifest_hash,
                "runner.unknown_event",
                json!({ "kind": kind, "raw": raw }),
            )
            .await;
        }
        Err(err) => {
            emit_pulse_event(
                pulse,
                manifest,
                manifest_hash,
                "runner.parse_warning",
                json!({ "error": err, "raw": line }),
            )
            .await;
        }
    }
}

async fn record_stream_stats(
    ev: &RunnerEvent,
    pulse: &PulseStore,
    run_id: &str,
    stats: &mut StreamStats,
) {
    match ev {
        RunnerEvent::Started(s) => {
            let sid = s.session_id.as_str();
            if !sid.is_empty() {
                stats.session_id = Some(sid.to_owned());
                let _ = pulse.set_run_session_id(run_id, sid).await;
            }
        }
        RunnerEvent::Result(r) => {
            let tokens_in = r
                .usage
                .as_ref()
                .map(|u| i64::try_from(u.input_tokens).unwrap_or(0))
                .unwrap_or(0);
            let tokens_out = r
                .usage
                .as_ref()
                .map(|u| i64::try_from(u.output_tokens).unwrap_or(0))
                .unwrap_or(0);
            let cost_usd = r.cost_usd.unwrap_or(0.0);
            if tokens_in > 0 || tokens_out > 0 || cost_usd > 0.0 {
                stats.tokens_in += tokens_in;
                stats.tokens_out += tokens_out;
                stats.cost_usd += cost_usd;
                let _ = pulse
                    .add_run_usage(run_id, tokens_in, tokens_out, cost_usd)
                    .await;
            }
        }
        _ => {}
    }
}

async fn stream_and_wait(
    docker: &DockerRunner,
    pulse: &PulseStore,
    launch: &SandboxLaunch,
    container_name: &str,
) -> Result<(String, Option<i32>, String, StreamStats)> {
    let timeout_dur = Duration::from_secs(launch.profile.limits.timeout_s.get());
    let vendor = &launch.manifest.runner.vendor;
    let is_structured = matches!(
        vendor,
        RunManifestRunnerVendor::ClaudeCode
            | RunManifestRunnerVendor::Codex
            | RunManifestRunnerVendor::Agy
            | RunManifestRunnerVendor::Local
    );
    let mut logs_child = docker
        .command()
        .args(["logs", "-f", container_name])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = logs_child.stdout.take();
    let stderr = logs_child.stderr.take();

    let stream_fut = async {
        let mut transcript = String::new();
        let mut stats = StreamStats::default();
        let mut claude = ClaudeAdapter::new();
        let mut codex = CodexAdapter::new();
        let mut agy = AgyAdapter::new();
        let mut local = LocalAdapter::new(launch.manifest.run_id.as_str());
        let mut cmd = CommandAdapter::new(launch.manifest.run_id.as_str());
        if !is_structured && let Ok(ev) = cmd.started() {
            record_stream_stats(&ev, pulse, launch.manifest.run_id.as_str(), &mut stats).await;
            let val = serde_json::to_value(ev).unwrap_or(Value::Null);
            emit_pulse_event(
                pulse,
                &launch.manifest,
                &launch.manifest_hash,
                "runner.event",
                val,
            )
            .await;
        }
        // Drain stderr concurrently with stdout so verbose stderr cannot deadlock the pipe,
        // and emit stderr chunks to Pulse for command/checker runs so failures are visible.
        let stderr_handle = tokio::spawn(async move {
            let mut err_lines = Vec::new();
            if let Some(err_stream) = stderr {
                let mut lines = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    err_lines.push(line);
                }
            }
            err_lines
        });
        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                transcript.push_str(&line);
                transcript.push('\n');
                match vendor {
                    RunManifestRunnerVendor::ClaudeCode => {
                        emit_mapped_outcome(
                            claude.map_line(&line),
                            &line,
                            pulse,
                            &launch.manifest,
                            &launch.manifest_hash,
                            &mut stats,
                        )
                        .await;
                    }
                    RunManifestRunnerVendor::Codex => {
                        emit_mapped_outcome(
                            codex.map_line(&line),
                            &line,
                            pulse,
                            &launch.manifest,
                            &launch.manifest_hash,
                            &mut stats,
                        )
                        .await;
                    }
                    RunManifestRunnerVendor::Agy => {
                        emit_mapped_outcome(
                            agy.map_line(&line),
                            &line,
                            pulse,
                            &launch.manifest,
                            &launch.manifest_hash,
                            &mut stats,
                        )
                        .await;
                    }
                    RunManifestRunnerVendor::Local => {
                        emit_mapped_outcome(
                            local.map_line(&line),
                            &line,
                            pulse,
                            &launch.manifest,
                            &launch.manifest_hash,
                            &mut stats,
                        )
                        .await;
                    }
                    _ => {
                        if let Ok(ev) = cmd.output_chunk(&format!("{line}\n")) {
                            let val = serde_json::to_value(ev).unwrap_or(Value::Null);
                            emit_pulse_event(
                                pulse,
                                &launch.manifest,
                                &launch.manifest_hash,
                                "runner.event",
                                val,
                            )
                            .await;
                        }
                    }
                }
            }
        }
        if let Ok(err_lines) = stderr_handle.await {
            for line in err_lines {
                transcript.push_str("[stderr] ");
                transcript.push_str(&line);
                transcript.push('\n');
                if !is_structured && let Ok(ev) = cmd.output_chunk(&format!("[stderr] {line}\n")) {
                    let val = serde_json::to_value(ev).unwrap_or(Value::Null);
                    emit_pulse_event(
                        pulse,
                        &launch.manifest,
                        &launch.manifest_hash,
                        "runner.event",
                        val,
                    )
                    .await;
                }
            }
        }
        let _ = logs_child.wait().await;
        let code = docker.wait_container(container_name).await?;
        Ok::<(i32, String, StreamStats), HeartdError>((code, transcript, stats))
    };

    match tokio::time::timeout(timeout_dur, stream_fut).await {
        Ok(Ok((code, transcript, stats))) => {
            let status = if code == 0 { "completed" } else { "failed" };
            Ok((status.to_owned(), Some(code), transcript, stats))
        }
        Ok(Err(err)) => Err(err),
        Err(_) => {
            let _ = logs_child.kill().await;
            docker.kill_and_remove(container_name).await;
            Ok((
                "timeout".to_owned(),
                None,
                "timed out\n".to_owned(),
                StreamStats::default(),
            ))
        }
    }
}

async fn capture_post_run_artifacts(
    docker: &DockerRunner,
    pulse: &PulseStore,
    prep_container: &str,
    capture_diff: bool,
    art_map: &mut Map<String, Value>,
) {
    let diff_fut = async {
        if !capture_diff {
            return None;
        }
        let out = docker
            .command()
            .args([
                "exec",
                prep_container,
                "sh",
                "-c",
                "git -C /work -c core.hooksPath=/dev/null -c core.fsmonitor=false add -N . && git -C /work -c core.hooksPath=/dev/null diff HEAD",
            ])
            .output()
            .await
            .ok()?;
        (out.status.success() && !out.stdout.is_empty()).then_some(out.stdout)
    };
    let report_fut = async {
        let out = docker
            .command()
            .args(["exec", prep_container, "cat", "/out/report.md"])
            .output()
            .await
            .ok()?;
        (out.status.success() && !out.stdout.is_empty()).then_some(out.stdout)
    };
    let (diff_bytes, report_bytes) = tokio::join!(diff_fut, report_fut);
    if let Some(bytes) = diff_bytes
        && let Ok(stored) = pulse.put_artifact("text/x-diff", &bytes).await
    {
        art_map.insert("diff_patch".into(), Value::String(stored.hash));
    }
    if let Some(bytes) = report_bytes
        && let Ok(stored) = pulse.put_artifact("text/markdown", &bytes).await
    {
        art_map.insert("report_md".into(), Value::String(stored.hash));
    }
}

async fn teardown_sandbox(docker: &DockerRunner, names: &SandboxNames, had_proxy: bool) {
    if had_proxy {
        tokio::join!(
            docker.kill_and_remove(&names.prep),
            docker.kill_and_remove(&names.container),
            docker.kill_and_remove(&names.proxy),
        );
        tokio::join!(
            docker.remove_volume(&names.vol_work),
            docker.remove_volume(&names.vol_cfg),
            docker.remove_volume(&names.vol_out),
            docker.remove_network(&names.network),
        );
    } else {
        tokio::join!(
            docker.kill_and_remove(&names.prep),
            docker.kill_and_remove(&names.container),
        );
        tokio::join!(
            docker.remove_volume(&names.vol_work),
            docker.remove_volume(&names.vol_cfg),
            docker.remove_volume(&names.vol_out),
        );
    }
    let _ = fs::remove_dir_all(&names.scratch);
}

fn run_record_for(
    launch: &SandboxLaunch,
    status: &str,
    ctr_id: Option<String>,
    exit_code: Option<i32>,
    manifest_val: Value,
    artifact_hashes: Value,
    stats: &StreamStats,
) -> RunRecord {
    RunRecord {
        run_id: launch.manifest.run_id.as_str().to_owned(),
        idempotency_key: launch.manifest.idempotency_key.as_str().to_owned(),
        project: launch.manifest.project.as_str().to_owned(),
        role: launch.manifest.role.as_ref().map(|r| r.as_str().to_owned()),
        seat_id: launch
            .manifest
            .seat_id
            .as_ref()
            .map(|s| s.as_str().to_owned()),
        status: status.to_owned(),
        container_id: ctr_id,
        manifest_hash: launch.manifest_hash.clone(),
        manifest: manifest_val,
        exit_code,
        artifact_hashes,
        session_id: stats.session_id.clone(),
        writer_owner: None,
        writer_since: None,
        tokens_in: stats.tokens_in,
        tokens_out: stats.tokens_out,
        cost_usd: stats.cost_usd,
    }
}

pub async fn run_sandbox(
    docker: &DockerRunner,
    pulse: &PulseStore,
    launch: SandboxLaunch,
) -> Result<SandboxOutcome> {
    assert_hard_floor(&launch.profile)?;

    let names = SandboxNames::new(
        &launch.instance,
        launch.manifest.run_id.as_str(),
        &launch.scratch_root,
    );
    let clone_dir = names.scratch.join("clone");
    let snap_dir = names.scratch.join("ro");
    fs::create_dir_all(&snap_dir)?;

    let disk_mb = u64::try_from(launch.profile.limits.disk_mb).unwrap_or(64);
    let uid = launch.profile.user.uid.get();
    let gid = launch.profile.user.gid.get();
    let image = image_ref_for_docker(launch.profile.image.as_str());

    let had_proxy = matches!(
        launch.profile.network.mode,
        SandboxProfileNetworkMode::Proxy
    ) && !launch.profile.network.allow.is_empty();
    let is_checker = launch
        .manifest
        .role
        .as_ref()
        .is_some_and(|r| r.as_str() == "checker");

    let result = async {
        let has_git = launch.mirror_dir.is_some();
        // Run isolated clone, all 3 tmpfs volumes, and optional proxy setup concurrently!
        let clone_fut = async {
            match &launch.mirror_dir {
                Some(mirror) => {
                    prepare_isolated_clone(
                        mirror,
                        &clone_dir,
                        Some(launch.manifest.base_commit.as_str()),
                    )
                    .await?;
                    prepare_ro_overlays(&clone_dir, &snap_dir)
                }
                None => {
                    fs::create_dir_all(&clone_dir)?;
                    Ok(Vec::new())
                }
            }
        };
        let (mut ro_overlays, _, _, _, active_net) = tokio::try_join!(
            clone_fut,
            docker.create_tmpfs_volume(&names.vol_work, disk_mb, uid, gid, None),
            docker.create_tmpfs_volume(&names.vol_cfg, 32, uid, gid, Some("0700")),
            docker.create_tmpfs_volume(&names.vol_out, 32, uid, gid, None),
            setup_proxy_if_needed(docker, &launch.profile, &names, &image),
        )?;
        let managed_settings_file = match &launch.kit_dir {
            Some(kd) => prepare_kit_overlays(kd, &snap_dir, &mut ro_overlays)?,
            None => None,
        };

        docker
            .run_checked(&[
                "run",
                "-d",
                "--init",
                "--name",
                &names.prep,
                "--network",
                "none",
                "--user",
                &format!("{uid}:{gid}"),
                "-v",
                &format!("{}:/work", names.vol_work),
                "-v",
                &format!("{}:/cfg", names.vol_cfg),
                "-v",
                &format!("{}:/out", names.vol_out),
                &image,
                "sleep",
                "3600",
            ])
            .await?;

        let tar_fut = tar_dir_into_container(docker, &clone_dir, &names.prep, "/work");
        let cred_fut = async {
            if let Some(cred) = &launch.seat_cred_file {
                copy_file_into_container(docker, cred, &names.prep, "/cfg", "0600").await?;
            }
            if let Some(ms) = &managed_settings_file {
                copy_file_into_container(docker, ms, &names.prep, "/cfg", "0444").await?;
            }
            Ok::<(), HeartdError>(())
        };
        tokio::try_join!(tar_fut, cred_fut)?;

        let ctr_cmd = if launch.command.is_empty() {
            vec!["sleep".into(), "300".into()]
        } else {
            launch.command.clone()
        };
        let args = build_phase2_run_args(
            &names,
            &launch,
            active_net.as_deref(),
            &ro_overlays,
            &ctr_cmd,
        );
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let ctr_id = docker.run_checked(&arg_refs).await?;

        let manifest_val = serde_json::to_value(&launch.manifest)?;
        let empty_stats = StreamStats::default();
        pulse
            .upsert_run(&run_record_for(
                &launch,
                "running",
                Some(ctr_id.clone()),
                None,
                manifest_val.clone(),
                json!({}),
                &empty_stats,
            ))
            .await?;

        let (status, exit_code, transcript, stats) =
            stream_and_wait(docker, pulse, &launch, &names.container).await?;

        let mut art_map = Map::new();
        if !transcript.is_empty()
            && let Ok(stored) = pulse
                .put_artifact("text/plain", transcript.as_bytes())
                .await
        {
            art_map.insert("transcript".into(), Value::String(stored.hash));
        }
        if status != "timeout" && !is_checker {
            capture_post_run_artifacts(docker, pulse, &names.prep, has_git, &mut art_map).await;
        }
        Ok::<(String, Option<i32>, String, Value, StreamStats), HeartdError>((
            status,
            exit_code,
            ctr_id,
            Value::Object(art_map),
            stats,
        ))
    }
    .await;

    // Tear down all containers, networks, and tmpfs volumes BEFORE publishing terminal state
    // so callers observing `completed` (or `heartd_run_done`) see zero leftover Docker resources.
    teardown_sandbox(docker, &names, had_proxy).await;

    let (status, exit_code, ctr_id, artifact_hashes, stats) = result?;
    let manifest_val = serde_json::to_value(&launch.manifest)?;
    if let Some((parent_id, owner)) = &launch.release_writer_on_finish {
        let _ = pulse.release_writer_lock(parent_id, owner).await;
    }
    pulse
        .upsert_run(&run_record_for(
            &launch,
            &status,
            Some(ctr_id),
            exit_code,
            manifest_val,
            artifact_hashes.clone(),
            &stats,
        ))
        .await?;

    Ok(SandboxOutcome {
        status,
        exit_code,
        artifact_hashes,
        session_id: stats.session_id,
        tokens_in: stats.tokens_in,
        tokens_out: stats.tokens_out,
        cost_usd: stats.cost_usd,
    })
}
