use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::Result;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Advisory {
    pub id: String,
    pub ecosystem: String,
    pub package: String,
    pub vulnerable_version: String,
    pub fixed_version: String,
    pub severity: String,
    pub summary: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SecurityProposal {
    pub advisory_id: String,
    pub severity: String,
    pub ecosystem: String,
    pub package: String,
    pub installed_version: String,
    pub fixed_version: String,
    pub source_file: String,
    pub action: String,
    pub summary: String,
}

#[derive(Clone, Debug)]
struct InstalledPin {
    ecosystem: String,
    package: String,
    version: String,
    source_file: String,
}

fn collect_cargo_lock_pins(path: &Path) -> Result<Vec<InstalledPin>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)?;
    let mut pins = Vec::new();
    let mut cur_name: Option<String> = None;
    for line in raw.lines() {
        let t = line.trim();
        if t == "[[package]]" {
            cur_name = None;
        } else if let Some(rest) = t.strip_prefix("name = \"")
            && let Some(name) = rest.strip_suffix('"')
        {
            cur_name = Some(name.to_owned());
        } else if let Some(rest) = t.strip_prefix("version = \"")
            && let Some(ver) = rest.strip_suffix('"')
            && let Some(name) = &cur_name
        {
            pins.push(InstalledPin {
                ecosystem: "cargo".into(),
                package: name.clone(),
                version: ver.to_owned(),
                source_file: "Cargo.lock".into(),
            });
        }
    }
    Ok(pins)
}

fn collect_package_lock_pins(path: &Path) -> Result<Vec<InstalledPin>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)?;
    let val: Value = serde_json::from_str(&raw)?;
    let mut pins = Vec::new();
    if let Some(pkgs) = val.get("packages").and_then(Value::as_object) {
        for (pkg_path, meta) in pkgs {
            if pkg_path.is_empty() {
                continue;
            }
            let Some(ver) = meta.get("version").and_then(Value::as_str) else {
                continue;
            };
            let name = pkg_path
                .rsplit("node_modules/")
                .next()
                .unwrap_or(pkg_path)
                .to_owned();
            pins.push(InstalledPin {
                ecosystem: "npm".into(),
                package: name,
                version: ver.to_owned(),
                source_file: "package-lock.json".into(),
            });
        }
    }
    Ok(pins)
}

fn collect_factory_cli_pins(path: &Path) -> Result<Vec<InstalledPin>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let cfg = vascular_config::load_factory_toml(path)?;
    let mut pins = Vec::new();
    for (seat_id, seat) in cfg.seats {
        pins.push(InstalledPin {
            ecosystem: "cli".into(),
            package: seat.vendor,
            version: seat.cli_version,
            source_file: format!("factory.toml#seats.{seat_id}"),
        });
    }
    Ok(pins)
}

/// Scans a repository read-only and returns upgrade proposals without ever mutating repo files.
pub fn scan_repo_read_only(root: &Path, advisories: &[Advisory]) -> Result<Vec<SecurityProposal>> {
    let mut installed = Vec::new();
    installed.extend(collect_cargo_lock_pins(&root.join("Cargo.lock"))?);
    installed.extend(collect_package_lock_pins(&root.join("package-lock.json"))?);
    installed.extend(collect_factory_cli_pins(&root.join("factory.toml"))?);

    let mut proposals = Vec::new();
    for pin in &installed {
        for adv in advisories {
            if adv.ecosystem == pin.ecosystem
                && adv.package == pin.package
                && adv.vulnerable_version == pin.version
            {
                proposals.push(SecurityProposal {
                    advisory_id: adv.id.clone(),
                    severity: adv.severity.clone(),
                    ecosystem: pin.ecosystem.clone(),
                    package: pin.package.clone(),
                    installed_version: pin.version.clone(),
                    fixed_version: adv.fixed_version.clone(),
                    source_file: pin.source_file.clone(),
                    action: "propose_upgrade".into(),
                    summary: adv.summary.clone(),
                });
            }
        }
    }
    Ok(proposals)
}
