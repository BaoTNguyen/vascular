use std::path::PathBuf;

use vascular::lints::{check_project_lints, lint_rust_source, lint_ts_source};
use vascular::structure::{
    CrateDeps, check_plexus_module_dag, check_workspace_dag, load_workspace_crate_deps,
};
use vascular_config::load_project_toml;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

#[test]
fn real_repo_passes_workspace_dag_ts_dag_and_custom_lints() {
    let root = repo_root();
    let project = load_project_toml(root.join("vascular.toml")).unwrap();
    let crates = load_workspace_crate_deps(&root.join("Cargo.toml")).unwrap();
    let dag_violations = check_workspace_dag(&project.structure, &crates);
    assert!(
        dag_violations.is_empty(),
        "unexpected workspace DAG violations: {dag_violations:?}"
    );

    let ts_violations = check_plexus_module_dag(&root.join("plexus/src")).unwrap();
    assert!(
        ts_violations.is_empty(),
        "unexpected plexus TS DAG violations: {ts_violations:?}"
    );

    let lint_findings = check_project_lints(&root).unwrap();
    assert!(
        lint_findings.is_empty(),
        "unexpected custom lint findings: {lint_findings:?}"
    );
}

#[test]
fn seeded_forbidden_cross_crate_import_and_banned_crate_are_caught() {
    let root = repo_root();
    let project = load_project_toml(root.join("vascular.toml")).unwrap();
    let mut crates = load_workspace_crate_deps(&root.join("Cargo.toml")).unwrap();

    // Seed 1: forbidden cross-crate dependency `heartd -> vascular-config`.
    let heartd = crates
        .iter_mut()
        .find(|c| c.name == "heartd")
        .expect("heartd crate present");
    heartd.normal_deps.push("vascular-config".into());

    // Seed 2: banned crate `anyhow` in `vascular-policy`.
    let policy = crates
        .iter_mut()
        .find(|c| c.name == "vascular-policy")
        .expect("vascular-policy crate present");
    policy.normal_deps.push("anyhow".into());

    let violations = check_workspace_dag(&project.structure, &crates);
    assert!(
        violations
            .iter()
            .any(|v| v.rule == "forbidden_workspace_dep" && v.subject == "heartd"),
        "expected forbidden_workspace_dep for heartd, got {violations:?}"
    );
    assert!(
        violations
            .iter()
            .any(|v| v.rule == "banned_crate" && v.subject == "vascular-policy"),
        "expected banned_crate for vascular-policy, got {violations:?}"
    );
}

#[test]
fn seeded_workspace_cycle_is_caught() {
    let root = repo_root();
    let project = load_project_toml(root.join("vascular.toml")).unwrap();
    let crates = vec![
        CrateDeps {
            name: "a".into(),
            normal_deps: vec!["b".into()],
            build_deps: vec![],
        },
        CrateDeps {
            name: "b".into(),
            normal_deps: vec!["a".into()],
            build_deps: vec![],
        },
    ];
    let violations = check_workspace_dag(&project.structure, &crates);
    assert!(
        violations.iter().any(|v| v.rule == "workspace_cycle"),
        "expected workspace_cycle, got {violations:?}"
    );
}

#[test]
fn seeded_ast_antipatterns_fail_while_why_comments_pass() {
    let bad_rust = r#"
// Why: this comment mentions .unwrap() and unsafe { only as an explanation.
/* Why: multi-line why-comment explaining why we avoid better-sqlite3 and .unwrap(). */
pub fn ok_with_why_comment(x: Option<i32>) -> Result<i32, &'static str> {
    x.ok_or("missing")
}
pub fn bad_tcb(x: Option<i32>) -> i32 {
    x.unwrap()
}
"#;
    let findings = lint_rust_source("crates/policy/src/sample.rs", bad_rust, true);
    assert_eq!(
        findings.len(),
        1,
        "expected only real code finding: {findings:?}"
    );
    assert_eq!(findings[0].rule, "no_unwrap_in_tcb");
    assert_eq!(findings[0].line, 8);

    let bad_ts = r#"
// Why: we migrated from better-sqlite3 to Postgres per Option 1 ADR.
import Database from "better-sqlite3";
const fn = new Function("return 1");
"#;
    let ts_findings = lint_ts_source("plexus/src/sample.ts", bad_ts);
    assert_eq!(ts_findings.len(), 2, "got {ts_findings:?}");
    assert_eq!(ts_findings[0].rule, "no_sqlite_in_plexus");
    assert_eq!(ts_findings[0].line, 3);
    assert_eq!(ts_findings[1].rule, "no_dynamic_eval");
    assert_eq!(ts_findings[1].line, 4);
}
