use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use vascular_contracts::run_manifest::{RunManifest, RunManifestRunnerVendor};
use vascular_contracts::sandbox_profile::{
    SandboxProfile, SandboxProfileNetworkMode, SandboxProfileRuntime,
};
use vascular_policy::{PROTECTED_READONLY_PATHS, assert_hard_floor};
use vascular_pulse::{PulseStore, RunRecord};

use crate::adapters::{ClaudeAdapter, CodexAdapter, CommandAdapter, MapOutcome};
use crate::docker::DockerRunner;
use crate::error::{HeartdError, Result};

const PROXY_SCRIPT: &str = r#"
import asyncio, json, os
ALLOW = {tuple(h.rsplit(":", 1)) for h in os.environ["ALLOW"].split(",") if h}
async def pipe(r, w):
    try:
        while data := await r.read(65536):
            w.write(data); await w.drain()
    finally:
        w.close()
async def handle(r, w):
    line = (await r.readline()).decode(errors="replace").strip()
    while (await r.readline()) not in (b"\r\n", b"\n", b""): pass
    parts = line.split()
    if len(parts) != 3 or parts[0] != "CONNECT" or ":" not in parts[1]:
        w.write(b"HTTP/1.1 403 Forbidden\r\n\r\n"); await w.drain(); w.close(); return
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
async def main():
    s = await asyncio.start_server(handle, "0.0.0.0", 3128)
    async with s: await s.serve_forever()
asyncio.run(main())
"#;

pub struct SandboxLaunch {
    pub instance: String,
    pub manifest: RunManifest,
    pub manifest_hash: String,
    pub profile: SandboxProfile,
    pub brief_dir: PathBuf,
    pub mirror_dir: Option<PathBuf>,
    pub seat_cred_file: Option<PathBuf>,
    pub claude_bin: Option<PathBuf>,
    pub vascular_bin: Option<PathBuf>,
    pub command: Vec<String>,
    pub scratch_root: PathBuf,
}

pub struct SandboxOutcome {
    pub status: String,
    pub exit_code: Option<i32>,
    pub artifact_hashes: Value,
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
        let _ = run_git(vec![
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
        .await;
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
        "/tmp:rw,nosuid,nodev,size=64m".into(),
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
    if let Some(bin) = &launch.vascular_bin {
        args.extend([
            "-v".into(),
            format!("{}:/usr/local/bin/vascular:ro", bin.display()),
        ]);
    }

    args.extend([
        "-e".into(),
        "HOME=/tmp".into(),
        "-e".into(),
        "CLAUDE_CONFIG_DIR=/run/claude-config".into(),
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
    docker.create_internal_network(&names.network).await?;
    docker
        .run_checked(&[
            "run",
            "-d",
            "--name",
            &names.proxy,
            "-e",
            &format!("ALLOW={allow_csv}"),
            image,
            "python3",
            "-c",
            PROXY_SCRIPT,
        ])
        .await?;
    docker
        .run_checked(&[
            "network",
            "connect",
            "--alias",
            "vsbx-proxy",
            &names.network,
            &names.proxy,
        ])
        .await?;
    tokio::time::sleep(Duration::from_millis(400)).await;
    Ok(Some(names.network.clone()))
}

async fn emit_mapped_outcome(
    outcome: std::result::Result<MapOutcome, String>,
    line: &str,
    pulse: &PulseStore,
    manifest: &RunManifest,
    manifest_hash: &str,
) {
    match outcome {
        Ok(MapOutcome::Events(evs)) => {
            for ev in evs {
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

async fn stream_and_wait(
    docker: &DockerRunner,
    pulse: &PulseStore,
    launch: &SandboxLaunch,
    container_name: &str,
) -> Result<(String, Option<i32>, String)> {
    let timeout_dur = Duration::from_secs(launch.profile.limits.timeout_s.get());
    let vendor = &launch.manifest.runner.vendor;
    let is_structured = matches!(
        vendor,
        RunManifestRunnerVendor::ClaudeCode | RunManifestRunnerVendor::Codex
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
        let mut claude = ClaudeAdapter::new();
        let mut codex = CodexAdapter::new();
        let mut cmd = CommandAdapter::new(launch.manifest.run_id.as_str());
        if !is_structured && let Ok(ev) = cmd.started() {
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
        if let Some(err_stream) = stderr {
            let mut lines = BufReader::new(err_stream).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                transcript.push_str("[stderr] ");
                transcript.push_str(&line);
                transcript.push('\n');
            }
        }
        let _ = logs_child.wait().await;
        let code = docker.wait_container(container_name).await?;
        Ok::<(i32, String), HeartdError>((code, transcript))
    };

    match tokio::time::timeout(timeout_dur, stream_fut).await {
        Ok(Ok((code, transcript))) => {
            let status = if code == 0 { "completed" } else { "failed" };
            Ok((status.to_owned(), Some(code), transcript))
        }
        Ok(Err(err)) => Err(err),
        Err(_) => {
            let _ = logs_child.kill().await;
            docker.kill_and_remove(container_name).await;
            Ok(("timeout".to_owned(), None, "timed out\n".to_owned()))
        }
    }
}

async fn capture_post_run_artifacts(
    docker: &DockerRunner,
    pulse: &PulseStore,
    prep_container: &str,
    has_git: bool,
    art_map: &mut Map<String, Value>,
) {
    if has_git
        && let Ok(out) = docker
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
        && out.status.success()
        && !out.stdout.is_empty()
        && let Ok(stored) = pulse.put_artifact("text/x-diff", &out.stdout).await
    {
        art_map.insert("diff_patch".into(), Value::String(stored.hash));
    }
    if let Ok(out) = docker
        .command()
        .args(["exec", prep_container, "cat", "/out/report.md"])
        .output()
        .await
        && out.status.success()
        && !out.stdout.is_empty()
        && let Ok(stored) = pulse.put_artifact("text/markdown", &out.stdout).await
    {
        art_map.insert("report_md".into(), Value::String(stored.hash));
    }
}

async fn teardown_sandbox(docker: &DockerRunner, names: &SandboxNames) {
    docker.kill_and_remove(&names.prep).await;
    docker.kill_and_remove(&names.container).await;
    docker.kill_and_remove(&names.proxy).await;
    docker.remove_volume(&names.vol_work).await;
    docker.remove_volume(&names.vol_cfg).await;
    docker.remove_volume(&names.vol_out).await;
    docker.remove_network(&names.network).await;
    let _ = fs::remove_dir_all(&names.scratch);
}

fn run_record_for(
    launch: &SandboxLaunch,
    status: &str,
    ctr_id: Option<String>,
    exit_code: Option<i32>,
    manifest_val: Value,
    artifact_hashes: Value,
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

    let result = async {
        let has_git = launch.mirror_dir.is_some();
        let ro_overlays = match &launch.mirror_dir {
            Some(mirror) => {
                prepare_isolated_clone(
                    mirror,
                    &clone_dir,
                    Some(launch.manifest.base_commit.as_str()),
                )
                .await?;
                prepare_ro_overlays(&clone_dir, &snap_dir)?
            }
            None => {
                fs::create_dir_all(&clone_dir)?;
                Vec::new()
            }
        };

        docker
            .create_tmpfs_volume(&names.vol_work, disk_mb, uid, gid, None)
            .await?;
        docker
            .create_tmpfs_volume(&names.vol_cfg, 32, uid, gid, Some("0700"))
            .await?;
        docker
            .create_tmpfs_volume(&names.vol_out, 32, uid, gid, None)
            .await?;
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
        tar_dir_into_container(docker, &clone_dir, &names.prep, "/work").await?;
        if let Some(cred) = &launch.seat_cred_file {
            copy_file_into_container(docker, cred, &names.prep, "/cfg", "0600").await?;
        }

        let active_net = setup_proxy_if_needed(docker, &launch.profile, &names, &image).await?;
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
        pulse
            .upsert_run(&run_record_for(
                &launch,
                "running",
                Some(ctr_id.clone()),
                None,
                manifest_val.clone(),
                json!({}),
            ))
            .await?;

        let (status, exit_code, transcript) =
            stream_and_wait(docker, pulse, &launch, &names.container).await?;

        let mut art_map = Map::new();
        if !transcript.is_empty()
            && let Ok(stored) = pulse
                .put_artifact("text/plain", transcript.as_bytes())
                .await
        {
            art_map.insert("transcript".into(), Value::String(stored.hash));
        }
        if status != "timeout" {
            capture_post_run_artifacts(docker, pulse, &names.prep, has_git, &mut art_map).await;
        }
        let artifact_hashes = Value::Object(art_map);
        pulse
            .upsert_run(&run_record_for(
                &launch,
                &status,
                Some(ctr_id),
                exit_code,
                manifest_val,
                artifact_hashes.clone(),
            ))
            .await?;

        Ok(SandboxOutcome {
            status,
            exit_code,
            artifact_hashes,
        })
    }
    .await;

    teardown_sandbox(docker, &names).await;
    result
}
