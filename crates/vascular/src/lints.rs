use std::fs;
use std::path::Path;

use serde::Serialize;

use crate::error::Result;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct LintFinding {
    pub rule: String,
    pub path: String,
    pub line: usize,
    pub message: String,
}

fn strip_line_comment(line: &str) -> &str {
    // Strip `//` comments outside string literals so *why*-comments are never flagged.
    let bytes = line.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && (in_single || in_double) {
            i += 2;
            continue;
        }
        if b == b'"' && !in_single {
            in_double = !in_double;
        } else if b == b'\'' && !in_double {
            in_single = !in_single;
        } else if b == b'/' && !in_single && !in_double && bytes.get(i + 1) == Some(&b'/') {
            return &line[..i];
        }
        i += 1;
    }
    line
}

pub fn lint_rust_source(rel_path: &str, content: &str, strict_tcb: bool) -> Vec<LintFinding> {
    let mut findings = Vec::new();
    let mut in_block_comment = false;

    for (idx, raw_line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = raw_line.trim();
        if in_block_comment {
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.starts_with("/*") {
            if !trimmed.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }
        let code = strip_line_comment(raw_line);
        if code.trim().is_empty() {
            continue;
        }

        if code.contains("allow(unsafe_code)") || code.contains("unsafe {") {
            findings.push(LintFinding {
                rule: "no_unsafe_code".into(),
                path: rel_path.to_owned(),
                line: line_no,
                message: "unsafe code or #[allow(unsafe_code)] is forbidden".into(),
            });
        }
        if strict_tcb && code.contains(".unwrap()") {
            findings.push(LintFinding {
                rule: "no_unwrap_in_tcb".into(),
                path: rel_path.to_owned(),
                line: line_no,
                message: "avoid .unwrap() in enforcement code; propagate typed errors or use .expect(\"invariant\")".into(),
            });
        }
    }
    findings
}

pub fn lint_ts_source(rel_path: &str, content: &str) -> Vec<LintFinding> {
    let mut findings = Vec::new();
    let mut in_block_comment = false;

    for (idx, raw_line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = raw_line.trim();
        if in_block_comment {
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.starts_with("/*") {
            if !trimmed.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }
        let code = strip_line_comment(raw_line);
        if code.trim().is_empty() {
            continue;
        }

        for banned_sqlite in ["better-sqlite3", "node:sqlite", "sql.js"] {
            if code.contains(banned_sqlite) {
                findings.push(LintFinding {
                    rule: "no_sqlite_in_plexus".into(),
                    path: rel_path.to_owned(),
                    line: line_no,
                    message: format!(
                        "SQLite (`{banned_sqlite}`) is forbidden by Option 1 Postgres ADR"
                    ),
                });
            }
        }
        if code.contains("eval(") || code.contains("new Function(") {
            findings.push(LintFinding {
                rule: "no_dynamic_eval".into(),
                path: rel_path.to_owned(),
                line: line_no,
                message: "dynamic eval()/new Function() is forbidden".into(),
            });
        }
    }
    findings
}

fn walk_files(dir: &Path, ext: &str, out: &mut Vec<std::path::PathBuf>) -> Result<()> {
    if !dir.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            let name = entry.file_name();
            if matches!(
                name.to_str(),
                Some("target" | "node_modules" | ".git" | "vendor")
            ) {
                continue;
            }
            walk_files(&path, ext, out)?;
        } else if path.extension().and_then(|e| e.to_str()) == Some(ext) {
            out.push(path);
        }
    }
    Ok(())
}

pub fn check_project_lints(repo_root: &Path) -> Result<Vec<LintFinding>> {
    let mut findings = Vec::new();

    for rust_dir in [
        repo_root.join("crates"),
        repo_root.join("contracts/rust/src"),
    ] {
        let mut files = Vec::new();
        walk_files(&rust_dir, "rs", &mut files)?;
        for file in files {
            let rel = file
                .strip_prefix(repo_root)
                .unwrap_or(&file)
                .to_string_lossy()
                .replace('\\', "/");
            // Only apply TCB no-unwrap rule to production src/ of policy and heartd, not tests/.
            let strict_tcb =
                rel.starts_with("crates/policy/src/") || rel.starts_with("crates/heartd/src/");
            // Skip test files for general lints where fixtures may mention strings.
            if rel.contains("/tests/") || rel.ends_with("lints.rs") {
                continue;
            }
            let content = fs::read_to_string(&file)?;
            findings.extend(lint_rust_source(&rel, &content, strict_tcb));
        }
    }

    let mut ts_files = Vec::new();
    walk_files(&repo_root.join("plexus/src"), "ts", &mut ts_files)?;
    for file in ts_files {
        let rel = file
            .strip_prefix(repo_root)
            .unwrap_or(&file)
            .to_string_lossy()
            .replace('\\', "/");
        let content = fs::read_to_string(&file)?;
        findings.extend(lint_ts_source(&rel, &content));
    }

    Ok(findings)
}
