use std::fs;
use std::io::{self, BufRead, BufReader, IsTerminal, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{Value, json};
use vascular_config::{load_factory_toml, load_project_toml};
use vascular_contracts::parse_heartd_rpc;
use vascular_pulse::{EmitOutcome, PulseStore, SchemaName, SeatRecord};
use vascular_quality::{analyze_diff, analyze_paths, format_text_report};

use crate::error::{CliError, Result};
use crate::lints::check_project_lints;
use crate::pins::check_repo_pins;
use crate::scanner::{Advisory, scan_repo_read_only};
use crate::structure::{check_plexus_module_dag, check_workspace_dag, load_workspace_crate_deps};

#[derive(Clone, Debug)]
pub struct RuntimeEnv {
    pub pg_dsn: String,
    pub pulse_schema: String,
    pub plexus_schema: String,
    pub home: PathBuf,
    pub heartd_socket: PathBuf,
    pub plexus_worker_cli: PathBuf,
}

impl RuntimeEnv {
    pub fn from_env() -> Self {
        let home = PathBuf::from(
            std::env::var("VASCULAR_HOME").unwrap_or_else(|_| "/tmp/vascular-home".into()),
        );
        let heartd_socket = PathBuf::from(
            std::env::var("HEARTD_SOCKET")
                .unwrap_or_else(|_| home.join("heartd.sock").to_string_lossy().into_owned()),
        );
        let plexus_worker_cli = PathBuf::from(
            std::env::var("VASCULAR_PLEXUS_CLI")
                .unwrap_or_else(|_| "plexus/src/worker-cli.ts".into()),
        );
        Self {
            pg_dsn: std::env::var("VASCULAR_PG_DSN")
                .unwrap_or_else(|_| "host=/var/run/postgresql dbname=vascular_test".into()),
            pulse_schema: std::env::var("VASCULAR_PULSE_SCHEMA").unwrap_or_else(|_| "pulse".into()),
            plexus_schema: std::env::var("VASCULAR_PLEXUS_SCHEMA")
                .unwrap_or_else(|_| "plexus".into()),
            home,
            heartd_socket,
            plexus_worker_cli,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct RunArgs {
    pub spec: String,
    pub project: String,
    pub repo: PathBuf,
    pub remote: Option<String>,
    pub runner: String,
    pub workflow_id: Option<String>,
    pub image: String,
    pub builder_cmd: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Cmd {
    Status {
        run_id: Option<String>,
        json_out: bool,
    },
    SeatStatus {
        json_out: bool,
    },
    SeatUsage {
        seat_id: Option<String>,
        json_out: bool,
    },
    SeatLogin {
        seat_id: String,
        vendor: String,
        cred_file: Option<PathBuf>,
    },
    PulseEmit {
        raw: String,
    },
    PulseVerify,
    Run(RunArgs),
    ConfigCheck {
        factory: PathBuf,
        project: PathBuf,
    },
    StructureCheck {
        project: PathBuf,
        manifest: PathBuf,
        root: PathBuf,
    },
    Lint {
        root: PathBuf,
    },
    Quality {
        root: PathBuf,
        paths: Vec<PathBuf>,
        show_files: bool,
        show_functions: bool,
        diff_base: Option<String>,
        json_out: bool,
        emit_pulse: bool,
        project: String,
    },
    PinsCheck {
        root: PathBuf,
        factory: PathBuf,
    },
    Scan {
        root: PathBuf,
        advisories: Option<PathBuf>,
        emit_pulse: bool,
        project: String,
    },
    Attach {
        run_id: String,
        steer: Option<String>,
        owner: Option<String>,
        release: bool,
        rex: bool,
        cwd: Option<PathBuf>,
    },
    RepoConnect {
        repo_path: PathBuf,
        name: Option<String>,
        default_branch: Option<String>,
        plexus_url: String,
    },
    RepoList {
        plexus_url: String,
    },
    RepoDisconnect {
        name: String,
        plexus_url: String,
    },
}

fn next_arg(args: &[String], idx: &mut usize, flag: &str) -> Result<String> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| CliError::Usage(format!("missing value for {flag}")))
}

pub fn parse_args(args: &[String]) -> Result<Cmd> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err(CliError::Usage(
            "vascular <run|status|seat|pulse|config> ...".into(),
        ));
    };
    match sub {
        "status" => parse_status(&args[1..]),
        "seat" => parse_seat(&args[1..]),
        "pulse" => parse_pulse(&args[1..]),
        "run" => parse_run(&args[1..]),
        "config" => parse_config(&args[1..]),
        "structure" => parse_structure(&args[1..]),
        "lint" => parse_lint(&args[1..]),
        "quality" => parse_quality(&args[1..]),
        "pins" => parse_pins(&args[1..]),
        "scan" => parse_scan(&args[1..]),
        "attach" => parse_attach(&args[1..]),
        "repo" => parse_repo(&args[1..]),
        other => Err(CliError::Usage(format!("unknown subcommand: {other}"))),
    }
}

fn parse_status(args: &[String]) -> Result<Cmd> {
    let mut run_id = None;
    let mut json_out = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--run" => run_id = Some(next_arg(args, &mut i, "--run")?),
            "--json" => json_out = true,
            arg if !arg.starts_with('-') && run_id.is_none() => run_id = Some(arg.to_owned()),
            other => return Err(CliError::Usage(format!("unexpected status arg: {other}"))),
        }
        i += 1;
    }
    Ok(Cmd::Status { run_id, json_out })
}

fn parse_seat(args: &[String]) -> Result<Cmd> {
    let Some(action) = args.first().map(String::as_str) else {
        return Err(CliError::Usage("vascular seat <status|login> ...".into()));
    };
    match action {
        "status" => Ok(Cmd::SeatStatus {
            json_out: args[1..].iter().any(|a| a == "--json"),
        }),
        "usage" => {
            let mut seat_id = None;
            let mut json_out = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--seat" => seat_id = Some(next_arg(args, &mut i, "--seat")?),
                    "--json" => json_out = true,
                    other => {
                        return Err(CliError::Usage(format!(
                            "unexpected seat usage arg: {other}"
                        )));
                    }
                }
                i += 1;
            }
            Ok(Cmd::SeatUsage { seat_id, json_out })
        }
        "login" => {
            let seat_id = args
                .get(1)
                .filter(|s| !s.starts_with('-'))
                .cloned()
                .ok_or_else(|| {
                    CliError::Usage(
                        "vascular seat login <seat_id> --vendor <claude-code|codex> [--cred-file <path>]"
                            .into(),
                    )
                })?;
            let mut vendor = String::from("claude-code");
            let mut cred_file = None;
            let mut i = 2;
            while i < args.len() {
                match args[i].as_str() {
                    "--vendor" => vendor = next_arg(args, &mut i, "--vendor")?,
                    "--cred-file" => {
                        cred_file = Some(PathBuf::from(next_arg(args, &mut i, "--cred-file")?))
                    }
                    other => {
                        return Err(CliError::Usage(format!(
                            "unexpected seat login arg: {other}"
                        )));
                    }
                }
                i += 1;
            }
            Ok(Cmd::SeatLogin {
                seat_id,
                vendor,
                cred_file,
            })
        }
        other => Err(CliError::Usage(format!("unknown seat action: {other}"))),
    }
}

fn parse_pulse(args: &[String]) -> Result<Cmd> {
    match args.first().map(String::as_str) {
        Some("emit") => {
            let raw = args
                .get(1)
                .cloned()
                .ok_or_else(|| CliError::Usage("vascular pulse emit <json|->".into()))?;
            Ok(Cmd::PulseEmit { raw })
        }
        Some("verify") => Ok(Cmd::PulseVerify),
        _ => Err(CliError::Usage(
            "vascular pulse <emit <json|-> | verify>".into(),
        )),
    }
}

fn parse_run(args: &[String]) -> Result<Cmd> {
    let mut spec = None;
    let mut project = String::from("vascular");
    let mut repo = PathBuf::from(".");
    let mut remote = None;
    let mut runner = String::from("claude-code");
    let mut workflow_id = None;
    let mut image = String::from(
        "vascular-dev:0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    let mut builder_cmd = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--project" => project = next_arg(args, &mut i, "--project")?,
            "--repo" => repo = PathBuf::from(next_arg(args, &mut i, "--repo")?),
            "--remote" => remote = Some(next_arg(args, &mut i, "--remote")?),
            "--runner" => runner = next_arg(args, &mut i, "--runner")?,
            "--workflow-id" => workflow_id = Some(next_arg(args, &mut i, "--workflow-id")?),
            "--image" => image = next_arg(args, &mut i, "--image")?,
            "--builder-cmd" => builder_cmd = Some(next_arg(args, &mut i, "--builder-cmd")?),
            arg if !arg.starts_with('-') && spec.is_none() => spec = Some(arg.to_owned()),
            other => return Err(CliError::Usage(format!("unexpected run arg: {other}"))),
        }
        i += 1;
    }
    let spec = spec.ok_or_else(|| CliError::Usage("vascular run <spec> [options]".into()))?;
    Ok(Cmd::Run(RunArgs {
        spec,
        project,
        repo,
        remote,
        runner,
        workflow_id,
        image,
        builder_cmd,
    }))
}

fn parse_config(args: &[String]) -> Result<Cmd> {
    if args.first().map(String::as_str) != Some("check") {
        return Err(CliError::Usage(
            "vascular config check [--factory <path>] [--project <path>]".into(),
        ));
    }
    let mut factory = PathBuf::from("factory.toml");
    let mut project = PathBuf::from("vascular.toml");
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--factory" => factory = PathBuf::from(next_arg(args, &mut i, "--factory")?),
            "--project" => project = PathBuf::from(next_arg(args, &mut i, "--project")?),
            other => return Err(CliError::Usage(format!("unexpected config arg: {other}"))),
        }
        i += 1;
    }
    Ok(Cmd::ConfigCheck { factory, project })
}

fn parse_structure(args: &[String]) -> Result<Cmd> {
    if args.first().map(String::as_str) != Some("check") {
        return Err(CliError::Usage(
            "vascular structure check [--project <vascular.toml>] [--manifest <Cargo.toml>] [--root <dir>]"
                .into(),
        ));
    }
    let mut project = PathBuf::from("vascular.toml");
    let mut manifest = PathBuf::from("Cargo.toml");
    let mut root = PathBuf::from(".");
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--project" => project = PathBuf::from(next_arg(args, &mut i, "--project")?),
            "--manifest" => manifest = PathBuf::from(next_arg(args, &mut i, "--manifest")?),
            "--root" => root = PathBuf::from(next_arg(args, &mut i, "--root")?),
            other => {
                return Err(CliError::Usage(format!(
                    "unexpected structure arg: {other}"
                )));
            }
        }
        i += 1;
    }
    Ok(Cmd::StructureCheck {
        project,
        manifest,
        root,
    })
}

fn parse_lint(args: &[String]) -> Result<Cmd> {
    let mut root = PathBuf::from(".");
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--root" => root = PathBuf::from(next_arg(args, &mut i, "--root")?),
            other => return Err(CliError::Usage(format!("unexpected lint arg: {other}"))),
        }
        i += 1;
    }
    Ok(Cmd::Lint { root })
}

fn parse_quality(args: &[String]) -> Result<Cmd> {
    let mut root = PathBuf::from(".");
    let mut paths = Vec::new();
    let mut show_files = false;
    let mut show_functions = false;
    let mut diff_base = None;
    let mut json_out = false;
    let mut emit_pulse = false;
    let mut project = String::from("vascular");
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--root" => root = PathBuf::from(next_arg(args, &mut i, "--root")?),
            "--files" => show_files = true,
            "--functions" => show_functions = true,
            "--diff" => diff_base = Some(next_arg(args, &mut i, "--diff")?),
            "--json" => json_out = true,
            "--emit-pulse" => emit_pulse = true,
            "--project" => project = next_arg(args, &mut i, "--project")?,
            arg if !arg.starts_with('-') => paths.push(PathBuf::from(arg)),
            other => return Err(CliError::Usage(format!("unexpected quality arg: {other}"))),
        }
        i += 1;
    }
    Ok(Cmd::Quality {
        root,
        paths,
        show_files,
        show_functions,
        diff_base,
        json_out,
        emit_pulse,
        project,
    })
}

fn parse_pins(args: &[String]) -> Result<Cmd> {
    if args.first().map(String::as_str) != Some("check") {
        return Err(CliError::Usage(
            "vascular pins check [--root <dir>] [--factory <path>]".into(),
        ));
    }
    let mut root = PathBuf::from(".");
    let mut factory = PathBuf::from("factory.toml");
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--root" => root = PathBuf::from(next_arg(args, &mut i, "--root")?),
            "--factory" => factory = PathBuf::from(next_arg(args, &mut i, "--factory")?),
            other => return Err(CliError::Usage(format!("unexpected pins arg: {other}"))),
        }
        i += 1;
    }
    Ok(Cmd::PinsCheck { root, factory })
}

fn parse_scan(args: &[String]) -> Result<Cmd> {
    let mut root = PathBuf::from(".");
    let mut advisories = None;
    let mut emit_pulse = false;
    let mut project = String::from("vascular");
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--root" => root = PathBuf::from(next_arg(args, &mut i, "--root")?),
            "--advisories" => {
                advisories = Some(PathBuf::from(next_arg(args, &mut i, "--advisories")?))
            }
            "--emit-pulse" => emit_pulse = true,
            "--project" => project = next_arg(args, &mut i, "--project")?,
            other => return Err(CliError::Usage(format!("unexpected scan arg: {other}"))),
        }
        i += 1;
    }
    Ok(Cmd::Scan {
        root,
        advisories,
        emit_pulse,
        project,
    })
}

fn parse_attach(args: &[String]) -> Result<Cmd> {
    let run_id = args
        .first()
        .filter(|a| !a.starts_with('-'))
        .cloned()
        .ok_or_else(|| {
            CliError::Usage(
                "vascular attach <run_id> [--steer <message>] [--owner <name>] [--release] [--rex] [--cwd <dir>]".into(),
            )
        })?;
    let mut steer = None;
    let mut owner = None;
    let mut release = false;
    let mut rex = false;
    let mut cwd = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--steer" => steer = Some(next_arg(args, &mut i, "--steer")?),
            "--owner" => owner = Some(next_arg(args, &mut i, "--owner")?),
            "--release" => release = true,
            "--rex" => rex = true,
            "--cwd" => cwd = Some(PathBuf::from(next_arg(args, &mut i, "--cwd")?)),
            other => return Err(CliError::Usage(format!("unexpected attach arg: {other}"))),
        }
        i += 1;
    }
    Ok(Cmd::Attach {
        run_id,
        steer,
        owner,
        release,
        rex,
        cwd,
    })
}

async fn connect_pulse(env: &RuntimeEnv) -> Result<PulseStore> {
    let schema = SchemaName::parse(&env.pulse_schema)?;
    Ok(PulseStore::connect(&env.pg_dsn, schema, &env.home).await?)
}

fn pg_config_json(dsn: &str) -> Value {
    let mut map = serde_json::Map::new();
    for token in dsn.split_whitespace() {
        if let Some((k, v)) = token.split_once('=') {
            match k {
                "host" => {
                    map.insert("host".into(), Value::String(v.to_owned()));
                }
                "dbname" => {
                    map.insert("database".into(), Value::String(v.to_owned()));
                }
                "user" => {
                    map.insert("user".into(), Value::String(v.to_owned()));
                }
                "port" => {
                    if let Ok(p) = v.parse::<u16>() {
                        map.insert("port".into(), Value::Number(p.into()));
                    }
                }
                _ => {}
            }
        }
    }
    if map.is_empty() {
        json!({ "connectionString": dsn })
    } else {
        Value::Object(map)
    }
}

pub async fn execute(cmd: Cmd, env: &RuntimeEnv) -> Result<String> {
    match cmd {
        Cmd::Status { run_id, json_out } => exec_status(env, run_id.as_deref(), json_out).await,
        Cmd::SeatStatus { json_out } => exec_seat_status(env, json_out).await,
        Cmd::SeatUsage { seat_id, json_out } => {
            exec_seat_usage(env, seat_id.as_deref(), json_out).await
        }
        Cmd::SeatLogin {
            seat_id,
            vendor,
            cred_file,
        } => exec_seat_login(env, &seat_id, &vendor, cred_file.as_deref()).await,
        Cmd::PulseEmit { raw } => exec_pulse_emit(env, &raw).await,
        Cmd::PulseVerify => exec_pulse_verify(env).await,
        Cmd::Run(run_args) => exec_run(env, &run_args).await,
        Cmd::ConfigCheck { factory, project } => {
            let f = load_factory_toml(&factory)?;
            let p = load_project_toml(&project)?;
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "factory_seats": f.seats.len(),
                "factory_roles": f.roles.len(),
                "project": p.project,
            }))?)
        }
        Cmd::StructureCheck {
            project,
            manifest,
            root,
        } => {
            let proj = load_project_toml(&project)?;
            let crates = load_workspace_crate_deps(&manifest)?;
            let mut violations = check_workspace_dag(&proj.structure, &crates);
            violations.extend(check_plexus_module_dag(&root.join("plexus/src"))?);
            if !violations.is_empty() {
                return Err(CliError::CheckFailed(serde_json::to_string_pretty(
                    &violations,
                )?));
            }
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "crates_checked": crates.len(),
                "banned_crates": proj.structure.banned_crates,
            }))?)
        }
        Cmd::Lint { root } => {
            let findings = check_project_lints(&root)?;
            if !findings.is_empty() {
                return Err(CliError::CheckFailed(serde_json::to_string_pretty(
                    &findings,
                )?));
            }
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "findings": 0,
            }))?)
        }
        Cmd::Quality {
            root,
            paths,
            show_files,
            show_functions,
            diff_base,
            json_out,
            emit_pulse,
            project,
        } => {
            exec_quality(
                env,
                &QualityOpts {
                    root: &root,
                    paths: &paths,
                    show_files,
                    show_functions,
                    diff_base: diff_base.as_deref(),
                    json_out,
                    emit_pulse,
                    project: &project,
                },
            )
            .await
        }
        Cmd::PinsCheck { root, factory } => {
            let f = load_factory_toml(&factory)?;
            let violations = check_repo_pins(&root, &f)?;
            if !violations.is_empty() {
                return Err(CliError::CheckFailed(serde_json::to_string_pretty(
                    &violations,
                )?));
            }
            Ok(serde_json::to_string_pretty(&json!({
                "ok": true,
                "seats_checked": f.seats.len(),
            }))?)
        }
        Cmd::Scan {
            root,
            advisories,
            emit_pulse,
            project,
        } => exec_scan(env, &root, advisories.as_deref(), emit_pulse, &project).await,
        Cmd::Attach {
            run_id,
            steer,
            owner,
            release,
            rex,
            cwd,
        } => exec_attach(
            env,
            &run_id,
            steer.as_deref(),
            owner.as_deref(),
            release,
            rex,
            cwd.as_deref(),
        ),
        Cmd::RepoConnect {
            repo_path,
            name,
            default_branch,
            plexus_url,
        } => exec_repo_connect(
            &repo_path,
            name.as_deref(),
            default_branch.as_deref(),
            &plexus_url,
        ),
        Cmd::RepoList { plexus_url } => exec_repo_list(&plexus_url),
        Cmd::RepoDisconnect { name, plexus_url } => exec_repo_disconnect(&name, &plexus_url),
    }
}

fn default_plexus_url() -> String {
    std::env::var("VASCULAR_PLEXUS_URL").unwrap_or_else(|_| "http://127.0.0.1:8787".into())
}

fn parse_repo(args: &[String]) -> Result<Cmd> {
    let Some(action) = args.first().map(String::as_str) else {
        return Err(CliError::Usage(
            "vascular repo <connect <path> [--name <name>] [--branch <branch>] [--url <url>] | list [--url <url>]>".into(),
        ));
    };
    let mut plexus_url = default_plexus_url();
    match action {
        "list" => {
            let mut idx = 1;
            while idx < args.len() {
                if args[idx] == "--url" {
                    plexus_url = next_arg(args, &mut idx, "--url")?;
                } else {
                    return Err(CliError::Usage(format!(
                        "unknown repo list flag: {}",
                        args[idx]
                    )));
                }
                idx += 1;
            }
            Ok(Cmd::RepoList { plexus_url })
        }
        "connect" => {
            let mut repo_path: Option<PathBuf> = None;
            let mut name: Option<String> = None;
            let mut default_branch: Option<String> = None;
            let mut idx = 1;
            while idx < args.len() {
                match args[idx].as_str() {
                    "--name" => name = Some(next_arg(args, &mut idx, "--name")?),
                    "--branch" => default_branch = Some(next_arg(args, &mut idx, "--branch")?),
                    "--url" => plexus_url = next_arg(args, &mut idx, "--url")?,
                    val if !val.starts_with("--") && repo_path.is_none() => {
                        repo_path = Some(PathBuf::from(val));
                    }
                    other => {
                        return Err(CliError::Usage(format!(
                            "unknown repo connect arg: {other}"
                        )));
                    }
                }
                idx += 1;
            }
            let repo_path = repo_path.ok_or_else(|| {
                CliError::Usage(
                    "vascular repo connect <path> [--name <name>] [--branch <branch>]".into(),
                )
            })?;
            Ok(Cmd::RepoConnect {
                repo_path,
                name,
                default_branch,
                plexus_url,
            })
        }
        "disconnect" | "remove" => {
            let mut name: Option<String> = None;
            let mut idx = 1;
            while idx < args.len() {
                match args[idx].as_str() {
                    "--url" => plexus_url = next_arg(args, &mut idx, "--url")?,
                    val if !val.starts_with("--") && name.is_none() => {
                        name = Some(val.to_owned());
                    }
                    other => {
                        return Err(CliError::Usage(format!(
                            "unknown repo disconnect arg: {other}"
                        )));
                    }
                }
                idx += 1;
            }
            let name = name.ok_or_else(|| {
                CliError::Usage("vascular repo disconnect <name> [--url <url>]".into())
            })?;
            Ok(Cmd::RepoDisconnect { name, plexus_url })
        }
        other => Err(CliError::Usage(format!("unknown repo action: {other}"))),
    }
}

fn exec_repo_connect(
    repo_path: &Path,
    name: Option<&str>,
    default_branch: Option<&str>,
    plexus_url: &str,
) -> Result<String> {
    let abs = fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf());
    let mut body = json!({ "repo_path": abs.to_string_lossy() });
    if let Some(n) = name {
        body["name"] = json!(n);
    }
    if let Some(b) = default_branch {
        body["default_branch"] = json!(b);
    }
    let url = format!("{}/api/projects", plexus_url.trim_end_matches('/'));
    let out = Command::new("curl")
        .args([
            "-sS",
            "--fail-with-body",
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "-d",
            &body.to_string(),
            &url,
        ])
        .output()?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stdout).to_string()
            + &String::from_utf8_lossy(&out.stderr);
        return Err(CliError::Usage(format!(
            "repo connect failed: {}",
            err.trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn exec_repo_list(plexus_url: &str) -> Result<String> {
    let url = format!("{}/api/projects", plexus_url.trim_end_matches('/'));
    let out = Command::new("curl")
        .args(["-sS", "--fail-with-body", &url])
        .output()?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(CliError::Usage(format!("repo list failed: {}", err.trim())));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn exec_repo_disconnect(name: &str, plexus_url: &str) -> Result<String> {
    let url = format!(
        "{}/api/projects/{}",
        plexus_url.trim_end_matches('/'),
        name
    );
    let out = Command::new("curl")
        .args(["-sS", "--fail-with-body", "-X", "DELETE", &url])
        .output()?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stdout).to_string()
            + &String::from_utf8_lossy(&out.stderr);
        return Err(CliError::Usage(format!(
            "repo disconnect failed: {}",
            err.trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

async fn exec_status(env: &RuntimeEnv, run_id: Option<&str>, json_out: bool) -> Result<String> {
    let pulse = connect_pulse(env).await?;
    if let Some(id) = run_id {
        let run = pulse.get_run(id).await?;
        let verdicts = pulse.list_verdicts(id).await?;
        let events = pulse.query_events_by_run(id).await?;
        let val = json!({
            "run": run,
            "verdicts": verdicts,
            "event_count": events.len(),
            "event_kinds": events.iter().map(|e| e.known.kind.to_string()).collect::<Vec<_>>(),
        });
        if json_out {
            return Ok(serde_json::to_string_pretty(&val)?);
        }
        let status = run
            .as_ref()
            .map(|r| r.status.as_str())
            .unwrap_or("not_found");
        return Ok(format!(
            "run={id} status={status} verdicts={} events={}",
            verdicts.len(),
            events.len()
        ));
    }

    let runs = pulse.list_runs(25).await?;
    let seats = pulse.list_seats().await?;
    if json_out {
        return Ok(serde_json::to_string_pretty(&json!({
            "runs": runs,
            "seats": seats,
        }))?);
    }
    let mut out = format!("runs: {}  seats: {}\n", runs.len(), seats.len());
    for r in &runs {
        out.push_str(&format!(
            "  {}  {}  role={}  status={}  exit={:?}\n",
            r.run_id,
            r.project,
            r.role.as_deref().unwrap_or("-"),
            r.status,
            r.exit_code
        ));
    }
    Ok(out.trim_end().to_owned())
}

async fn exec_seat_status(env: &RuntimeEnv, json_out: bool) -> Result<String> {
    let pulse = connect_pulse(env).await?;
    let seats = pulse.list_seats().await?;
    if json_out {
        return Ok(serde_json::to_string_pretty(&seats)?);
    }
    if seats.is_empty() {
        return Ok("no seats registered".into());
    }
    let lines: Vec<String> = seats
        .iter()
        .map(|s| {
            format!(
                "{} vendor={} status={} util={:?} active={}",
                s.seat_id, s.vendor, s.status, s.utilization, s.active_runs
            )
        })
        .collect();
    Ok(lines.join("\n"))
}

async fn exec_seat_usage(
    env: &RuntimeEnv,
    seat_id: Option<&str>,
    json_out: bool,
) -> Result<String> {
    let pulse = connect_pulse(env).await?;
    let usage = pulse.seat_usage_today(seat_id).await?;
    if json_out {
        return Ok(serde_json::to_string_pretty(&usage)?);
    }
    if usage.is_empty() {
        return Ok("no seat usage recorded today".into());
    }
    let lines: Vec<String> = usage
        .iter()
        .map(|u| {
            format!(
                "{} runs_today={} tokens_in={} tokens_out={} cost_usd={:.4}",
                u.seat_id, u.runs_today, u.tokens_in_today, u.tokens_out_today, u.cost_usd_today
            )
        })
        .collect();
    Ok(lines.join("\n"))
}

async fn exec_scan(
    env: &RuntimeEnv,
    root: &Path,
    advisories_path: Option<&Path>,
    emit_pulse: bool,
    project: &str,
) -> Result<String> {
    let advisories: Vec<Advisory> = match advisories_path {
        Some(p) => serde_json::from_str(&fs::read_to_string(p)?)?,
        None => Vec::new(),
    };
    let proposals = scan_repo_read_only(root, &advisories)?;
    if emit_pulse && !proposals.is_empty() {
        let schema = SchemaName::parse(&env.pulse_schema)?;
        let store = match PulseStore::connect(&env.pg_dsn, schema.clone(), &env.home).await {
            Ok(s) => s,
            Err(_) => PulseStore::spool_only(schema, &env.home),
        };
        for prop in &proposals {
            let ev = json!({
                "ts": chrono::Utc::now().to_rfc3339(),
                "source": "security-scanner",
                "kind": "surveillance.proposal",
                "project": project,
                "payload": prop,
            });
            let _ = store.emit_json(&ev.to_string()).await?;
        }
    }
    Ok(serde_json::to_string_pretty(&json!({
        "ok": true,
        "mutated_files": 0,
        "proposals": proposals,
    }))?)
}

/// Formats an OSC 7501 Program Status Protocol sequence for Rex Activity Mode.
pub fn format_osc7501(state: &str, message: Option<&str>) -> String {
    match message {
        Some(m) if !m.trim().is_empty() => {
            let clean: String = m
                .chars()
                .map(|c| if c.is_control() || c == ';' { ' ' } else { c })
                .collect();
            format!("\x1b]7501;state={state};message={}\x07", clean.trim())
        }
        _ => format!("\x1b]7501;state={state}\x07"),
    }
}

fn emit_osc7501(state: &str, message: Option<&str>) {
    let forced = std::env::var("VASCULAR_OSC7501").as_deref() == Ok("1");
    if forced || io::stderr().is_terminal() {
        let seq = format_osc7501(state, message);
        let _ = io::stderr().write_all(seq.as_bytes());
        let _ = io::stderr().flush();
    }
}

fn send_heartd_rpc(socket: &Path, req: &Value) -> Result<String> {
    let raw_req = serde_json::to_string(req)?;
    let _ = parse_heartd_rpc(&raw_req)
        .map_err(|e| CliError::Usage(format!("invalid heartd request: {e}")))?;

    let mut stream = UnixStream::connect(socket)?;
    stream.write_all(raw_req.as_bytes())?;
    stream.write_all(b"\n")?;
    stream.flush()?;

    let mut line = String::new();
    let mut reader = BufReader::new(stream);
    reader.read_line(&mut line)?;
    let trimmed = line.trim().to_owned();
    let _ = parse_heartd_rpc(&trimmed)
        .map_err(|e| CliError::Workflow(format!("invalid heartd reply: {e}")))?;
    Ok(trimmed)
}

fn exec_attach(
    env: &RuntimeEnv,
    run_id: &str,
    steer: Option<&str>,
    owner: Option<&str>,
    release: bool,
    rex: bool,
    cwd: Option<&Path>,
) -> Result<String> {
    let effective_owner = owner.unwrap_or(if rex {
        "rex"
    } else if steer.is_some() {
        "cli-steer"
    } else {
        "terminal"
    });
    let req = if release {
        json!({
            "v": 1,
            "op": "release_writer",
            "run_id": run_id,
            "owner": effective_owner,
        })
    } else {
        let mut r = json!({
            "v": 1,
            "op": "resume_run",
            "run_id": run_id,
            "mode": if steer.is_some() && !rex { "headless" } else { "pty" },
            "owner": effective_owner,
        });
        if let Some(msg) = steer {
            r["message"] = Value::String(msg.to_owned());
        }
        r
    };

    emit_osc7501("working", Some(&format!("vascular attach {run_id}")));
    let reply_raw = send_heartd_rpc(&env.heartd_socket, &req)?;
    if !rex || release {
        emit_osc7501("done", None);
        return Ok(reply_raw);
    }

    let reply_val: Value = serde_json::from_str(&reply_raw)?;
    if reply_val["op"] != "ok" {
        emit_osc7501("error", Some("heartd attach rejected"));
        return Ok(reply_raw);
    }
    let resume_cmd: Vec<String> = reply_val["resume_command"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .unwrap_or_else(|| vec!["sh".into()]);

    let workdir = cwd
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let rex_bin = std::env::var("VASCULAR_REX_BIN").unwrap_or_else(|_| "rex".into());
    let vascular_bin = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "vascular".into());
    let label = format!("vascular-{run_id}");
    let wrapper = concat!(
        r#"VASCULAR_BIN="$1"; RUN_ID="$2"; OWNER="$3"; shift 3; "#,
        r#"cleanup() { "$VASCULAR_BIN" attach "$RUN_ID" --owner "$OWNER" --release >/dev/null 2>&1 || true; }; "#,
        r#"trap cleanup EXIT; "#,
        r#"printf "\033]7501;state=working;message=Vascular %s\007" "$RUN_ID"; "#,
        r#""$@"; code=$?; "#,
        r#"if [ "$code" -eq 0 ]; then printf "\033]7501;state=done\007"; else printf "\033]7501;state=error\007"; fi; "#,
        r#"exit "$code""#,
    );

    let mut rex_args = vec![
        "new".into(),
        label.chars().take(64).collect::<String>(),
        "--cwd".into(),
        workdir.to_string_lossy().into_owned(),
        "--json".into(),
        "--".into(),
        "sh".into(),
        "-c".into(),
        wrapper.into(),
        "_".into(),
        vascular_bin,
        run_id.to_owned(),
        effective_owner.to_owned(),
    ];
    rex_args.extend(resume_cmd);

    let out = Command::new(&rex_bin).args(&rex_args).output();
    match out {
        Ok(o) if o.status.success() => {
            emit_osc7501("done", Some(&format!("opened in Rex: {run_id}")));
            Ok(json!({
                "ok": true,
                "run_id": run_id,
                "writer_owner": effective_owner,
                "rex_output": String::from_utf8_lossy(&o.stdout).trim(),
            })
            .to_string())
        }
        other => {
            // Roll back writer lock cleanly if Rex fails to spawn.
            let _ = send_heartd_rpc(
                &env.heartd_socket,
                &json!({
                    "v": 1,
                    "op": "release_writer",
                    "run_id": run_id,
                    "owner": effective_owner,
                }),
            );
            emit_osc7501("error", Some("rex launch failed"));
            let err_msg = match other {
                Ok(o) => String::from_utf8_lossy(&o.stderr).trim().to_owned(),
                Err(e) => e.to_string(),
            };
            Err(CliError::Workflow(format!("rex handoff failed: {err_msg}")))
        }
    }
}

async fn exec_seat_login(
    env: &RuntimeEnv,
    seat_id: &str,
    vendor: &str,
    cred_file: Option<&Path>,
) -> Result<String> {
    if !matches!(vendor, "claude-code" | "codex" | "agy" | "local") {
        return Err(CliError::Usage(format!(
            "unsupported seat vendor: {vendor}"
        )));
    }
    let mut has_cred = false;
    if let Some(src) = cred_file {
        let dst_dir = env.home.join("seats").join(seat_id);
        fs::create_dir_all(&dst_dir)?;
        fs::set_permissions(&dst_dir, fs::Permissions::from_mode(0o700))?;
        let dst = dst_dir.join(".credentials.json");
        fs::copy(src, &dst)?;
        fs::set_permissions(&dst, fs::Permissions::from_mode(0o600))?;
        has_cred = true;
    }
    let pulse = connect_pulse(env).await?;
    pulse
        .upsert_seat(&SeatRecord {
            seat_id: seat_id.to_owned(),
            vendor: vendor.to_owned(),
            status: "ready".into(),
            utilization: Some(0.0),
            resets_at: None,
            active_runs: 0,
            meta: json!({ "credentials_installed": has_cred }),
        })
        .await?;
    Ok(serde_json::to_string(&json!({
        "ok": true,
        "seat_id": seat_id,
        "vendor": vendor,
        "status": "ready",
        "credentials_installed": has_cred,
    }))?)
}

async fn exec_pulse_emit(env: &RuntimeEnv, raw: &str) -> Result<String> {
    let payload = if raw == "-" {
        let mut buf = String::new();
        io::stdin().read_to_string(&mut buf)?;
        buf
    } else {
        raw.to_owned()
    };
    let schema = SchemaName::parse(&env.pulse_schema)?;
    let store = match PulseStore::connect(&env.pg_dsn, schema.clone(), &env.home).await {
        Ok(s) => s,
        Err(_) => PulseStore::spool_only(schema, &env.home),
    };
    let outcome = store.emit_json(payload.trim()).await?;
    let label = match outcome {
        EmitOutcome::Stored => "stored",
        EmitOutcome::Spooled => "spooled",
    };
    Ok(serde_json::to_string(
        &json!({ "ok": true, "outcome": label }),
    )?)
}

async fn exec_pulse_verify(env: &RuntimeEnv) -> Result<String> {
    let pulse = connect_pulse(env).await?;
    let report = pulse.verify_hash_chain().await?;
    let rendered = serde_json::to_string_pretty(&report)?;
    if !report.ok {
        return Err(CliError::CheckFailed(rendered));
    }
    Ok(rendered)
}

async fn exec_run(env: &RuntimeEnv, args: &RunArgs) -> Result<String> {
    let repo_abs = fs::canonicalize(&args.repo)?;
    let project_toml = repo_abs.join("vascular.toml");
    if project_toml.exists() {
        let _ = load_project_toml(&project_toml)?;
    }
    let wf_id = args
        .workflow_id
        .clone()
        .unwrap_or_else(|| format!("run-{}", chrono::Utc::now().timestamp_millis()));
    fs::create_dir_all(&env.home)?;
    let cfg_path = env.home.join(format!("wf-{wf_id}.json"));
    let out_path = env.home.join(format!("wf-{wf_id}-out.json"));
    let mut cfg = json!({
        "workflowId": wf_id,
        "project": args.project,
        "spec": args.spec,
        "repoDir": repo_abs.to_string_lossy(),
        "baseRef": "main",
        "image": args.image,
        "runner": args.runner,
        "networkMode": if args.builder_cmd.is_some() || args.runner == "command" { "none" } else { "proxy" },
        "pgConfig": pg_config_json(&env.pg_dsn),
        "plexusSchema": env.plexus_schema,
        "pulseSchema": env.pulse_schema,
        "home": env.home.to_string_lossy(),
        "heartdSocket": env.heartd_socket.to_string_lossy(),
    });
    if let Some(r) = &args.remote {
        cfg["pushRemote"] = Value::String(r.clone());
    }
    if let Some(cmd) = &args.builder_cmd {
        cfg["builderCommand"] = json!(["sh", "-c", cmd]);
    }
    fs::write(&cfg_path, serde_json::to_string_pretty(&cfg)?)?;

    let status = Command::new("node")
        .args([
            "--experimental-strip-types",
            "--no-warnings",
            &env.plexus_worker_cli.to_string_lossy(),
            &cfg_path.to_string_lossy(),
            &out_path.to_string_lossy(),
        ])
        .status()?;
    let out_text = fs::read_to_string(&out_path).unwrap_or_default();
    if !status.success() {
        return Err(CliError::Workflow(if out_text.is_empty() {
            format!("plexus exited with {:?}", status.code())
        } else {
            out_text
        }));
    }
    Ok(out_text.trim().to_owned())
}

struct QualityOpts<'a> {
    root: &'a Path,
    paths: &'a [PathBuf],
    show_files: bool,
    show_functions: bool,
    diff_base: Option<&'a str>,
    json_out: bool,
    emit_pulse: bool,
    project: &'a str,
}

async fn exec_quality(env: &RuntimeEnv, opts: &QualityOpts<'_>) -> Result<String> {
    let project_toml = opts.root.join("vascular.toml");
    let excludes = if project_toml.exists() {
        load_project_toml(&project_toml)?.quality.exclude
    } else {
        Vec::new()
    };

    if let Some(base) = opts.diff_base {
        let diff = analyze_diff(opts.root, base, &excludes)?;
        return Ok(serde_json::to_string_pretty(&diff)?);
    }

    let report = analyze_paths(opts.root, opts.paths, &excludes)?;
    if opts.emit_pulse {
        let schema = SchemaName::parse(&env.pulse_schema)?;
        let store = match PulseStore::connect(&env.pg_dsn, schema.clone(), &env.home).await {
            Ok(s) => s,
            Err(_) => PulseStore::spool_only(schema, &env.home),
        };
        let event = json!({
            "ts": chrono::Utc::now().to_rfc3339(),
            "source": "vascular-quality",
            "kind": "quality.snapshot",
            "project": opts.project,
            "payload": {
                "summary": report.summary,
            }
        });
        let _ = store.emit_json(&event.to_string()).await?;
    }

    if opts.json_out {
        return Ok(serde_json::to_string_pretty(&report)?);
    }
    Ok(format_text_report(
        &report,
        opts.show_files,
        opts.show_functions,
    ))
}
