use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::process::Command;

use serde::Serialize;
use serde_json::Value;
use vascular_config::StructureConfig;

use crate::error::{CliError, Result};

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct StructureViolation {
    pub rule: String,
    pub subject: String,
    pub detail: String,
}

#[derive(Clone, Debug)]
pub struct CrateDeps {
    pub name: String,
    pub normal_deps: Vec<String>,
    pub build_deps: Vec<String>,
}

pub fn load_workspace_crate_deps(manifest_path: &Path) -> Result<Vec<CrateDeps>> {
    let out = Command::new("cargo")
        .args([
            "metadata",
            "--format-version",
            "1",
            "--no-deps",
            "--manifest-path",
        ])
        .arg(manifest_path)
        .output()?;
    if !out.status.success() {
        return Err(CliError::CheckFailed(format!(
            "cargo metadata failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let meta: Value = serde_json::from_slice(&out.stdout)?;
    parse_cargo_metadata_crates(&meta)
}

pub fn parse_cargo_metadata_crates(meta: &Value) -> Result<Vec<CrateDeps>> {
    let packages = meta
        .get("packages")
        .and_then(Value::as_array)
        .ok_or_else(|| CliError::CheckFailed("cargo metadata missing packages array".into()))?;
    let mut crates = Vec::with_capacity(packages.len());
    for pkg in packages {
        let name = pkg
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| CliError::CheckFailed("package missing name".into()))?
            .to_owned();
        let mut normal_deps = Vec::new();
        let mut build_deps = Vec::new();
        if let Some(deps) = pkg.get("dependencies").and_then(Value::as_array) {
            for dep in deps {
                let Some(dep_name) = dep.get("name").and_then(Value::as_str) else {
                    continue;
                };
                match dep.get("kind").and_then(Value::as_str) {
                    None => normal_deps.push(dep_name.to_owned()),
                    Some("build") => build_deps.push(dep_name.to_owned()),
                    _ => {}
                }
            }
        }
        crates.push(CrateDeps {
            name,
            normal_deps,
            build_deps,
        });
    }
    Ok(crates)
}

pub fn check_workspace_dag(
    structure: &StructureConfig,
    crates: &[CrateDeps],
) -> Vec<StructureViolation> {
    let mut violations = Vec::new();
    let workspace_names: BTreeSet<&str> = crates.iter().map(|c| c.name.as_str()).collect();
    let banned: BTreeSet<&str> = structure.banned_crates.iter().map(String::as_str).collect();
    let mut ws_adj: BTreeMap<&str, Vec<&str>> = BTreeMap::new();

    for krate in crates {
        for dep in krate.normal_deps.iter().chain(krate.build_deps.iter()) {
            if banned.contains(dep.as_str()) {
                violations.push(StructureViolation {
                    rule: "banned_crate".into(),
                    subject: krate.name.clone(),
                    detail: format!("depends on banned crate `{dep}`"),
                });
            }
        }

        let ws_deps: Vec<&str> = krate
            .normal_deps
            .iter()
            .map(String::as_str)
            .filter(|d| workspace_names.contains(d))
            .collect();
        ws_adj.insert(krate.name.as_str(), ws_deps.clone());

        if structure.allowed_crate_deps.is_empty() {
            continue;
        }
        let Some(allowed) = structure.allowed_crate_deps.get(&krate.name) else {
            violations.push(StructureViolation {
                rule: "undeclared_crate".into(),
                subject: krate.name.clone(),
                detail: "workspace crate is not listed in [structure.allowed_crate_deps]".into(),
            });
            continue;
        };
        let allowed_set: BTreeSet<&str> = allowed.iter().map(String::as_str).collect();
        for dep in ws_deps {
            if !allowed_set.contains(dep) {
                violations.push(StructureViolation {
                    rule: "forbidden_workspace_dep".into(),
                    subject: krate.name.clone(),
                    detail: format!("forbidden workspace dependency `{}` -> `{dep}`", krate.name),
                });
            }
        }
    }

    if let Some(cycle) = find_cycle(&ws_adj) {
        violations.push(StructureViolation {
            rule: "workspace_cycle".into(),
            subject: cycle.join(" -> "),
            detail: "cyclic workspace crate dependency detected".into(),
        });
    }
    violations
}

fn find_cycle(adj: &BTreeMap<&str, Vec<&str>>) -> Option<Vec<String>> {
    // 0 = unvisited, 1 = visiting, 2 = done
    let mut state: BTreeMap<&str, u8> = BTreeMap::new();
    let mut stack: Vec<&str> = Vec::new();
    for &node in adj.keys() {
        if state.get(node).copied().unwrap_or(0) != 0 {
            continue;
        }
        if let Some(cycle) = dfs_cycle(node, adj, &mut state, &mut stack) {
            return Some(cycle);
        }
    }
    None
}

fn dfs_cycle<'a>(
    node: &'a str,
    adj: &BTreeMap<&'a str, Vec<&'a str>>,
    state: &mut BTreeMap<&'a str, u8>,
    stack: &mut Vec<&'a str>,
) -> Option<Vec<String>> {
    state.insert(node, 1);
    stack.push(node);
    if let Some(neighbors) = adj.get(node) {
        for &next in neighbors {
            match state.get(next).copied().unwrap_or(0) {
                1 => {
                    let pos = stack.iter().position(|&n| n == next).unwrap_or(0);
                    let mut cycle: Vec<String> =
                        stack[pos..].iter().map(|s| (*s).to_owned()).collect();
                    cycle.push(next.to_owned());
                    return Some(cycle);
                }
                0 => {
                    if let Some(cycle) = dfs_cycle(next, adj, state, stack) {
                        return Some(cycle);
                    }
                }
                _ => {}
            }
        }
    }
    stack.pop();
    state.insert(node, 2);
    None
}

/// Checks that `plexus/src` TS modules follow a clean acyclic layering:
/// leaf modules (`pulse`, `capillaries`, `heartd-client`, `seats`) never import
/// orchestrators (`lymph`, `workflow`, `worker-cli`), and `lymph` never imports `workflow`.
pub fn check_plexus_module_dag(plexus_src: &Path) -> Result<Vec<StructureViolation>> {
    if !plexus_src.exists() {
        return Ok(Vec::new());
    }
    let rules: BTreeMap<&str, &[&str]> = BTreeMap::from([
        (
            "pulse.ts",
            &["lymph.ts", "workflow.ts", "worker-cli.ts"][..],
        ),
        (
            "capillaries.ts",
            &["lymph.ts", "workflow.ts", "worker-cli.ts"][..],
        ),
        (
            "heartd-client.ts",
            &["lymph.ts", "workflow.ts", "worker-cli.ts"][..],
        ),
        (
            "seats.ts",
            &["lymph.ts", "workflow.ts", "worker-cli.ts"][..],
        ),
        ("lymph.ts", &["workflow.ts", "worker-cli.ts"][..]),
    ]);

    let mut violations = Vec::new();
    for (file, forbidden) in rules {
        let p = plexus_src.join(file);
        if !p.exists() {
            continue;
        }
        let content = fs::read_to_string(&p)?;
        for target in forbidden {
            let needle = format!("./{target}");
            if content.contains(&needle) {
                violations.push(StructureViolation {
                    rule: "forbidden_ts_import".into(),
                    subject: format!("plexus/src/{file}"),
                    detail: format!("forbidden upward import of `{needle}`"),
                });
            }
        }
    }
    Ok(violations)
}
