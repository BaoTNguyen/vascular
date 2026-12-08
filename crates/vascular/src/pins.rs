use std::fs;
use std::path::Path;

use serde::Serialize;
use serde_json::Value;
use vascular_config::FactoryConfig;

use crate::error::Result;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct PinViolation {
    pub source: String,
    pub item: String,
    pub value: String,
    pub reason: String,
}

pub fn is_exact_semver(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    if parts.len() != 3 {
        return false;
    }
    parts
        .iter()
        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

pub fn check_factory_cli_pins(cfg: &FactoryConfig) -> Vec<PinViolation> {
    let mut violations = Vec::new();
    for (seat_id, seat) in &cfg.seats {
        if !is_exact_semver(&seat.cli_version) {
            violations.push(PinViolation {
                source: "factory.toml".into(),
                item: format!("seats.{seat_id}.cli_version"),
                value: seat.cli_version.clone(),
                reason: "CLI version must be an exact X.Y.Z pin (no latest, ^, ~, or *)".into(),
            });
        }
    }
    violations
}

pub fn check_devcontainer_pins(dockerfile_content: &str) -> Vec<PinViolation> {
    let mut violations = Vec::new();
    let mut has_rust_pin = false;
    let mut has_sha256_check = false;
    for line in dockerfile_content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("FROM ")
            && (!trimmed.contains("@sha256:") || trimmed.contains(":latest"))
        {
            violations.push(PinViolation {
                source: ".devcontainer/Dockerfile".into(),
                item: "FROM".into(),
                value: trimmed.to_owned(),
                reason: "base image must be digest-pinned (@sha256:) and never :latest".into(),
            });
        }
        if let Some(ver) = trimmed.strip_prefix("ARG RUST_TOOLCHAIN=")
            && is_exact_semver(ver.trim())
        {
            has_rust_pin = true;
        }
        if trimmed.contains("sha256sum -c") || trimmed.starts_with("ARG RUSTUP_INIT_SHA256=") {
            has_sha256_check = true;
        }
    }
    if !has_rust_pin {
        violations.push(PinViolation {
            source: ".devcontainer/Dockerfile".into(),
            item: "ARG RUST_TOOLCHAIN".into(),
            value: String::new(),
            reason: "missing exact semver RUST_TOOLCHAIN arg".into(),
        });
    }
    if !has_sha256_check {
        violations.push(PinViolation {
            source: ".devcontainer/Dockerfile".into(),
            item: "sha256sum".into(),
            value: String::new(),
            reason: "missing SHA-256 verification of rustup-init".into(),
        });
    }
    violations
}

pub fn check_package_json_pins(path_label: &str, raw_json: &str) -> Result<Vec<PinViolation>> {
    let val: Value = serde_json::from_str(raw_json)?;
    let mut violations = Vec::new();
    let critical_prefixes = ["@earendil-works/", "@gscode1/", "pg"];
    if let Some(deps) = val.get("dependencies").and_then(Value::as_object) {
        for (name, ver) in deps {
            let is_critical = critical_prefixes
                .iter()
                .any(|p| name == p || name.starts_with(p));
            if !is_critical {
                continue;
            }
            let ver_str = ver.as_str().unwrap_or("");
            if !is_exact_semver(ver_str) {
                violations.push(PinViolation {
                    source: path_label.to_owned(),
                    item: name.clone(),
                    value: ver_str.to_owned(),
                    reason: "critical runtime dependency must be exact X.Y.Z pinned".into(),
                });
            }
        }
    }
    Ok(violations)
}

pub fn check_actions_sha_pins(workflow_label: &str, yaml_content: &str) -> Vec<PinViolation> {
    let mut violations = Vec::new();
    for line in yaml_content.lines() {
        let trimmed = line.trim().trim_start_matches('-').trim();
        let Some(rest) = trimmed.strip_prefix("uses:") else {
            continue;
        };
        let target = rest
            .split('#')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches('"')
            .trim_matches('\'');
        if target.starts_with("./") || target.starts_with("docker://") {
            continue;
        }
        let Some((_, reference)) = target.split_once('@') else {
            violations.push(PinViolation {
                source: workflow_label.to_owned(),
                item: target.to_owned(),
                value: target.to_owned(),
                reason: "GitHub Action must pin a full 40-hex commit SHA".into(),
            });
            continue;
        };
        let is_sha40 = reference.len() == 40
            && reference
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
        if !is_sha40 {
            violations.push(PinViolation {
                source: workflow_label.to_owned(),
                item: target.to_owned(),
                value: reference.to_owned(),
                reason: "GitHub Action must be pinned to a full 40-char lowercase commit SHA (not a mutable tag)".into(),
            });
        }
    }
    violations
}

pub fn check_repo_pins(root: &Path, factory_cfg: &FactoryConfig) -> Result<Vec<PinViolation>> {
    let mut violations = check_factory_cli_pins(factory_cfg);
    let dockerfile = root.join(".devcontainer/Dockerfile");
    if dockerfile.exists() {
        violations.extend(check_devcontainer_pins(&fs::read_to_string(dockerfile)?));
    }
    let plexus_pkg = root.join("plexus/package.json");
    if plexus_pkg.exists() {
        violations.extend(check_package_json_pins(
            "plexus/package.json",
            &fs::read_to_string(plexus_pkg)?,
        )?);
    }
    let wf_dir = root.join(".github/workflows");
    if wf_dir.is_dir() {
        for entry in fs::read_dir(&wf_dir)? {
            let entry = entry?;
            let p = entry.path();
            if matches!(p.extension().and_then(|e| e.to_str()), Some("yml" | "yaml")) {
                let label = p
                    .strip_prefix(root)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");
                violations.extend(check_actions_sha_pins(&label, &fs::read_to_string(&p)?));
            }
        }
    }
    Ok(violations)
}
