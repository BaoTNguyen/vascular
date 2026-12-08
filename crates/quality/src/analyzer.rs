use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tree_sitter::{Node, Parser};

use crate::error::{QualityError, Result};
use crate::lang::Language;
use crate::model::{
    FileMetrics, FunctionDelta, FunctionMetrics, QualityDiff, QualityReport, QualitySummary,
    WorstRef,
};

struct WalkAcc {
    cognitive: u32,
    cyclomatic: u32,
    max_nesting: u32,
    exits: u32,
    try_ops: u32,
    verbosity_hits: u32,
}

impl WalkAcc {
    fn new() -> Self {
        Self {
            cognitive: 0,
            cyclomatic: 1,
            max_nesting: 0,
            exits: 1,
            try_ops: 0,
            verbosity_hits: 0,
        }
    }
}

fn node_text<'a>(node: Node<'_>, src: &'a [u8]) -> &'a str {
    node.utf8_text(src).unwrap_or("")
}

fn logical_op_kind(node: Node<'_>, src: &[u8]) -> Option<&'static str> {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if !child.is_named() {
            match node_text(child, src) {
                "&&" => return Some("&&"),
                "||" => return Some("||"),
                "??" => return Some("??"),
                _ => {}
            }
        }
    }
    None
}

fn count_logical_sequences(node: Node<'_>, lang: Language, src: &[u8], acc: &mut WalkAcc) {
    let mut ops = Vec::new();
    collect_logical_ops(node, lang, src, &mut ops);
    let mut prev: Option<&'static str> = None;
    for op in ops {
        acc.cyclomatic += 1;
        if op != "??" && prev != Some(op) {
            acc.cognitive += 1;
            prev = Some(op);
        } else if op == "??" {
            // Null-coalescing counts for cyclomatic (decision point) but not Campbell cognitive chain.
            prev = None;
        }
    }
}

fn collect_logical_ops(node: Node<'_>, lang: Language, src: &[u8], out: &mut Vec<&'static str>) {
    if lang.is_binary_expr_node(node.kind())
        && let Some(op) = logical_op_kind(node, src)
    {
        if let Some(left) = node.child_by_field_name("left") {
            collect_logical_ops(left, lang, src, out);
        }
        out.push(op);
        if let Some(right) = node.child_by_field_name("right") {
            collect_logical_ops(right, lang, src, out);
        }
        return;
    }
    if matches!(node.kind(), "parenthesized_expression" | "unary_expression") {
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            collect_logical_ops(child, lang, src, out);
        }
    }
}

fn is_else_if(else_node: Node<'_>, lang: Language) -> Option<Node<'_>> {
    let mut cursor = else_node.walk();
    else_node
        .named_children(&mut cursor)
        .find(|&child| lang.is_if_node(child.kind()))
}

fn walk_if(
    node: Node<'_>,
    lang: Language,
    src: &[u8],
    depth: u32,
    in_closure: bool,
    is_else_if_branch: bool,
    acc: &mut WalkAcc,
) {
    acc.cognitive += if is_else_if_branch { 1 } else { 1 + depth };
    acc.cyclomatic += 1;
    let body_depth = depth + 1;
    acc.max_nesting = acc.max_nesting.max(body_depth);
    let cond_id = node.child_by_field_name("condition").map(|n| n.id());

    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if lang.is_else_node(child.kind()) {
            walk_else(child, lang, src, depth, body_depth, in_closure, acc);
        } else if Some(child.id()) == cond_id {
            count_logical_sequences(child, lang, src, acc);
        } else {
            walk_node(child, lang, src, body_depth, in_closure, false, acc);
        }
    }
}

fn walk_else(
    else_node: Node<'_>,
    lang: Language,
    src: &[u8],
    depth: u32,
    body_depth: u32,
    in_closure: bool,
    acc: &mut WalkAcc,
) {
    if let Some(nested_if) = is_else_if(else_node, lang) {
        walk_node(nested_if, lang, src, depth, in_closure, true, acc);
        return;
    }
    acc.cognitive += 1;
    let mut ec = else_node.walk();
    for else_child in else_node.named_children(&mut ec) {
        walk_node(else_child, lang, src, body_depth, in_closure, false, acc);
    }
}

fn walk_branch_with_cond(
    node: Node<'_>,
    lang: Language,
    src: &[u8],
    depth: u32,
    in_closure: bool,
    acc: &mut WalkAcc,
) {
    acc.cognitive += 1 + depth;
    acc.cyclomatic += 1;
    let next_depth = depth + 1;
    acc.max_nesting = acc.max_nesting.max(next_depth);
    let cond_id = node.child_by_field_name("condition").map(|n| n.id());

    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if Some(child.id()) == cond_id {
            count_logical_sequences(child, lang, src, acc);
        } else {
            walk_node(child, lang, src, next_depth, in_closure, false, acc);
        }
    }
}

fn walk_switch(
    node: Node<'_>,
    lang: Language,
    src: &[u8],
    depth: u32,
    in_closure: bool,
    acc: &mut WalkAcc,
) {
    acc.cognitive += 1 + depth;
    let next_depth = depth + 1;
    acc.max_nesting = acc.max_nesting.max(next_depth);
    let mut arm_count = 0u32;
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if matches!(child.kind(), "match_block" | "switch_body") {
            let mut bc = child.walk();
            for arm in child.named_children(&mut bc) {
                if lang.is_match_arm_or_case(arm.kind()) {
                    arm_count += 1;
                }
                walk_node(arm, lang, src, next_depth, in_closure, false, acc);
            }
        } else {
            walk_node(child, lang, src, next_depth, in_closure, false, acc);
        }
    }
    acc.cyclomatic += arm_count.saturating_sub(1);
}

fn walk_catch(
    node: Node<'_>,
    lang: Language,
    src: &[u8],
    depth: u32,
    in_closure: bool,
    acc: &mut WalkAcc,
) {
    acc.cognitive += 1 + depth;
    acc.cyclomatic += 1;
    let next_depth = depth + 1;
    acc.max_nesting = acc.max_nesting.max(next_depth);
    if let Some(body) = node.child_by_field_name("body")
        && body.named_child_count() == 0
    {
        acc.verbosity_hits += 1;
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        walk_node(child, lang, src, next_depth, in_closure, false, acc);
    }
}

fn walk_node(
    node: Node<'_>,
    lang: Language,
    src: &[u8],
    depth: u32,
    in_closure: bool,
    is_else_if_branch: bool,
    acc: &mut WalkAcc,
) {
    let kind = node.kind();

    // Do not fold nested named function declarations into the outer function's metrics.
    if lang.is_function_node(kind) {
        return;
    }
    if lang.is_closure_node(kind) {
        let next_depth = depth + 1;
        acc.max_nesting = acc.max_nesting.max(next_depth);
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            walk_node(child, lang, src, next_depth, true, false, acc);
        }
        return;
    }
    if lang.is_if_node(kind) {
        walk_if(node, lang, src, depth, in_closure, is_else_if_branch, acc);
        return;
    }
    if lang.is_loop_node(kind) || lang.is_ternary_node(kind) {
        walk_branch_with_cond(node, lang, src, depth, in_closure, acc);
        return;
    }
    if lang.is_switch_or_match_node(kind) {
        walk_switch(node, lang, src, depth, in_closure, acc);
        return;
    }
    if lang.is_catch_node(kind) {
        walk_catch(node, lang, src, depth, in_closure, acc);
        return;
    }
    if lang.is_binary_expr_node(kind) && logical_op_kind(node, src).is_some() {
        count_logical_sequences(node, lang, src, acc);
        return;
    }

    if lang.is_return_or_throw_node(kind) && !in_closure {
        acc.exits += 1;
    }
    if lang.is_try_op_node(kind) {
        acc.try_ops += 1;
    }
    if lang.is_labeled_jump(kind) {
        let mut cursor = node.walk();
        if node
            .named_children(&mut cursor)
            .any(|c| matches!(c.kind(), "label" | "statement_identifier"))
        {
            acc.cognitive += 1;
        }
    }

    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        walk_node(child, lang, src, depth, in_closure, false, acc);
    }
}

fn npath_node(node: Node<'_>, lang: Language) -> u128 {
    let kind = node.kind();
    if lang.is_function_node(kind) || lang.is_closure_node(kind) {
        return 1;
    }

    if matches!(kind, "block" | "statement_block") {
        let mut prod = 1u128;
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            prod = prod.saturating_mul(npath_node(child, lang));
        }
        return prod.max(1);
    }

    if lang.is_if_node(kind) {
        let consequence = node
            .child_by_field_name("consequence")
            .map(|n| npath_node(n, lang))
            .unwrap_or(1);
        let alt = node.child_by_field_name("alternative").map(|else_node| {
            if let Some(nested_if) = is_else_if(else_node, lang) {
                npath_node(nested_if, lang)
            } else {
                let mut prod = 1u128;
                let mut ec = else_node.walk();
                for ch in else_node.named_children(&mut ec) {
                    prod = prod.saturating_mul(npath_node(ch, lang));
                }
                prod.max(1)
            }
        });
        return match alt {
            Some(alt_paths) => consequence.saturating_add(alt_paths),
            None => consequence.saturating_add(1),
        };
    }

    if lang.is_loop_node(kind) {
        let body = node
            .child_by_field_name("body")
            .map(|n| npath_node(n, lang))
            .unwrap_or(1);
        return body.saturating_add(1);
    }

    if lang.is_switch_or_match_node(kind) {
        let mut sum = 0u128;
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if matches!(child.kind(), "match_block" | "switch_body") {
                let mut bc = child.walk();
                for arm in child.named_children(&mut bc) {
                    if lang.is_match_arm_or_case(arm.kind()) {
                        sum = sum.saturating_add(npath_node(arm, lang));
                    }
                }
            }
        }
        return sum.max(1);
    }

    if lang.is_ternary_node(kind) {
        let c = node
            .child_by_field_name("consequence")
            .map(|n| npath_node(n, lang))
            .unwrap_or(1);
        let a = node
            .child_by_field_name("alternative")
            .map(|n| npath_node(n, lang))
            .unwrap_or(1);
        return c.saturating_add(a).max(2);
    }

    let mut prod = 1u128;
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        prod = prod.saturating_mul(npath_node(child, lang));
    }
    prod.max(1)
}

fn count_sloc(text: &str) -> usize {
    let mut count = 0usize;
    let mut in_block = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if in_block {
            if line.contains("*/") {
                in_block = false;
            }
            continue;
        }
        if line.starts_with("//") {
            continue;
        }
        if line.starts_with("/*") {
            if !line.contains("*/") {
                in_block = true;
            }
            continue;
        }
        count += 1;
    }
    count
}

fn function_name(node: Node<'_>, src: &[u8]) -> String {
    node.child_by_field_name("name")
        .map(|n| node_text(n, src).to_owned())
        .unwrap_or_else(|| "<anonymous>".into())
}

fn is_public_fn(node: Node<'_>, lang: Language, src: &[u8]) -> bool {
    match lang {
        Language::Rust => {
            let mut cursor = node.walk();
            node.named_children(&mut cursor)
                .any(|c| c.kind() == "visibility_modifier")
        }
        Language::TypeScript | Language::Tsx => {
            if let Some(parent) = node.parent()
                && parent.kind() == "export_statement"
            {
                return true;
            }
            node_text(node, src).trim_start().starts_with("export ")
        }
    }
}

fn is_rust_test_fn(node: Node<'_>, src: &[u8]) -> bool {
    let mut sib = node.prev_named_sibling();
    while let Some(s) = sib {
        if s.kind() == "attribute_item" {
            let txt = node_text(s, src);
            if txt.contains("test") {
                return true;
            }
            sib = s.prev_named_sibling();
        } else {
            break;
        }
    }
    false
}

struct FileWalkCtx<'a> {
    lang: Language,
    file: &'a str,
    src: &'a [u8],
    is_test_file: bool,
}

fn collect_functions_and_calls(
    node: Node<'_>,
    ctx: &FileWalkCtx<'_>,
    fns: &mut Vec<FunctionMetrics>,
    call_counts: &mut HashMap<String, u32>,
    verbosity_total: &mut u32,
) {
    let kind = node.kind();

    // Count identifier references in call expressions for dead-function & anti-fragmentation tracking.
    if matches!(kind, "call_expression")
        && let Some(callee) = node.child_by_field_name("function")
    {
        let raw = node_text(callee, ctx.src);
        let ident = raw
            .rsplit(|c: char| !c.is_alphanumeric() && c != '_')
            .find(|s| !s.is_empty());
        if let Some(name) = ident {
            *call_counts.entry(name.to_owned()).or_insert(0) += 1;
        }
    }

    if ctx.lang.is_function_node(kind) {
        let name = function_name(node, ctx.src);
        let start_line = node.start_position().row + 1;
        let end_line = node.end_position().row + 1;
        let fn_src = node_text(node, ctx.src);
        let sloc = count_sloc(fn_src).max(1);
        let is_test =
            ctx.is_test_file || (ctx.lang == Language::Rust && is_rust_test_fn(node, ctx.src));
        let is_public = is_public_fn(node, ctx.lang, ctx.src) || name == "main";

        let mut acc = WalkAcc::new();
        let npath = if let Some(body) = node.child_by_field_name("body") {
            let mut cursor = body.walk();
            for ch in body.named_children(&mut cursor) {
                walk_node(ch, ctx.lang, ctx.src, 0, false, false, &mut acc);
            }
            npath_node(body, ctx.lang)
        } else {
            1
        };
        *verbosity_total += acc.verbosity_hits;

        let log2_npath = (npath as f64).log2();
        fns.push(FunctionMetrics {
            file: ctx.file.to_owned(),
            name,
            line: start_line,
            end_line,
            sloc,
            is_test,
            is_public,
            cognitive: acc.cognitive,
            cyclomatic: acc.cyclomatic,
            npath_str: npath.to_string(),
            log2_npath: (log2_npath * 100.0).round() / 100.0,
            max_nesting: acc.max_nesting,
            exits: acc.exits,
            try_ops: acc.try_ops,
            call_sites: 0,
            is_dead: false,
        });
    }

    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        collect_functions_and_calls(child, ctx, fns, call_counts, verbosity_total);
    }
}

pub fn analyze_source(file: &str, lang: Language, source: &str) -> Result<Vec<FunctionMetrics>> {
    let mut parser = Parser::new();
    parser
        .set_language(&lang.ts_language())
        .map_err(|e| QualityError::Language(e.to_string()))?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| QualityError::Parse(file.to_owned()))?;

    let is_test_file = file.contains("/tests/")
        || file.contains("/test/")
        || file.ends_with(".test.ts")
        || file.ends_with("_test.rs");
    let mut fns = Vec::new();
    let mut calls = HashMap::new();
    let mut verbosity = 0u32;
    let ctx = FileWalkCtx {
        lang,
        file,
        src: source.as_bytes(),
        is_test_file,
    };
    collect_functions_and_calls(tree.root_node(), &ctx, &mut fns, &mut calls, &mut verbosity);
    apply_call_sites(&mut fns, &calls);
    Ok(fns)
}

fn apply_call_sites(fns: &mut [FunctionMetrics], calls: &HashMap<String, u32>) {
    for f in fns {
        let count = calls.get(&f.name).copied().unwrap_or(0);
        f.call_sites = count;
        f.is_dead = !f.is_test
            && !f.is_public
            && count == 0
            && !matches!(f.name.as_str(), "main" | "new" | "default" | "constructor");
    }
}

fn matches_exclude(rel: &str, excludes: &[String]) -> bool {
    for pat in excludes {
        let prefix = pat.trim_end_matches("/**").trim_end_matches('*');
        if !prefix.is_empty() && (rel.starts_with(prefix) || rel.contains(&format!("/{prefix}"))) {
            return true;
        }
    }
    false
}

fn collect_target_files(
    paths: &[PathBuf],
    root: &Path,
    excludes: &[String],
    out: &mut Vec<PathBuf>,
) -> Result<()> {
    for path in paths {
        if path.is_file() {
            if Language::from_path(path).is_some() {
                out.push(path.clone());
            }
            continue;
        }
        if !path.is_dir() {
            continue;
        }
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let p = entry.path();
            let rel = p
                .strip_prefix(root)
                .unwrap_or(&p)
                .to_string_lossy()
                .replace('\\', "/");
            if entry.file_type()?.is_dir() {
                let name = entry.file_name();
                if matches!(
                    name.to_str(),
                    Some(".git" | "target" | "node_modules" | "dist" | ".venv")
                ) || matches_exclude(&rel, excludes)
                {
                    continue;
                }
                collect_target_files(&[p], root, excludes, out)?;
            } else if !matches_exclude(&rel, excludes) && Language::from_path(&p).is_some() {
                out.push(p);
            }
        }
    }
    Ok(())
}

pub fn analyze_paths(root: &Path, paths: &[PathBuf], excludes: &[String]) -> Result<QualityReport> {
    let search_roots = if paths.is_empty() {
        vec![root.to_path_buf()]
    } else {
        paths.to_vec()
    };
    let mut target_files = Vec::new();
    collect_target_files(&search_roots, root, excludes, &mut target_files)?;
    target_files.sort();

    let mut all_fns = Vec::new();
    let mut file_metrics = Vec::new();
    let mut global_calls: HashMap<String, u32> = HashMap::new();
    let mut total_verbosity = 0u32;

    for path in target_files {
        let Some(lang) = Language::from_path(&path) else {
            continue;
        };
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let source = fs::read_to_string(&path)?;
        let mut parser = Parser::new();
        parser
            .set_language(&lang.ts_language())
            .map_err(|e| QualityError::Language(e.to_string()))?;
        let Some(tree) = parser.parse(&source, None) else {
            continue;
        };

        let is_test_file = rel.contains("/tests/")
            || rel.contains("/test/")
            || rel.ends_with(".test.ts")
            || rel.ends_with("_test.rs");
        let mut fns = Vec::new();
        let ctx = FileWalkCtx {
            lang,
            file: &rel,
            src: source.as_bytes(),
            is_test_file,
        };
        collect_functions_and_calls(
            tree.root_node(),
            &ctx,
            &mut fns,
            &mut global_calls,
            &mut total_verbosity,
        );

        let sloc = count_sloc(&source);
        let prod_fns: Vec<&FunctionMetrics> = fns.iter().filter(|f| !f.is_test).collect();
        let test_sloc: usize = fns.iter().filter(|f| f.is_test).map(|f| f.sloc).sum();
        file_metrics.push(FileMetrics {
            file: rel,
            language: lang,
            sloc,
            test_sloc,
            functions: prod_fns.len(),
            total_cognitive: prod_fns.iter().map(|f| f.cognitive).sum(),
            worst_cognitive: prod_fns.iter().map(|f| f.cognitive).max().unwrap_or(0),
            total_cyclomatic: prod_fns.iter().map(|f| f.cyclomatic).sum(),
            worst_cyclomatic: prod_fns.iter().map(|f| f.cyclomatic).max().unwrap_or(0),
            max_nesting: prod_fns.iter().map(|f| f.max_nesting).max().unwrap_or(0),
            worst_log2_npath: prod_fns
                .iter()
                .map(|f| f.log2_npath)
                .fold(0.0_f64, f64::max),
        });
        all_fns.extend(fns);
    }

    apply_call_sites(&mut all_fns, &global_calls);
    let summary = compute_summary(&file_metrics, &all_fns, total_verbosity);
    Ok(QualityReport {
        summary,
        files: file_metrics,
        functions: all_fns,
    })
}

fn percentile_sorted(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

pub fn compute_summary(
    files: &[FileMetrics],
    all_fns: &[FunctionMetrics],
    total_verbosity: u32,
) -> QualitySummary {
    let prod: Vec<&FunctionMetrics> = all_fns.iter().filter(|f| !f.is_test).collect();
    let test_functions = all_fns.len() - prod.len();
    let sloc: usize = files.iter().map(|f| f.sloc).sum();
    let test_sloc: usize = files.iter().map(|f| f.test_sloc).sum();

    let total_cognitive: u32 = prod.iter().map(|f| f.cognitive).sum();
    let total_cyclomatic: u32 = prod.iter().map(|f| f.cyclomatic).sum();
    let total_exits: u32 = prod.iter().map(|f| f.exits).sum();
    let fn_count = prod.len();

    let mut cogs: Vec<f64> = prod.iter().map(|f| f.cognitive as f64).collect();
    cogs.sort_by(f64::total_cmp);
    let mut npaths: Vec<f64> = prod.iter().map(|f| f.log2_npath).collect();
    npaths.sort_by(f64::total_cmp);
    let mut slocs: Vec<f64> = prod.iter().map(|f| f.sloc as f64).collect();
    slocs.sort_by(f64::total_cmp);

    let worst_cog_fn = prod.iter().copied().max_by_key(|f| f.cognitive);
    let worst_cyc_fn = prod.iter().copied().max_by_key(|f| f.cyclomatic);
    let worst_nest_fn = prod.iter().copied().max_by_key(|f| f.max_nesting);
    let worst_npath_fn = prod
        .iter()
        .copied()
        .max_by(|a, b| a.log2_npath.total_cmp(&b.log2_npath));
    let worst_exits_fn = prod.iter().copied().max_by_key(|f| f.exits);

    let to_ref = |f: &FunctionMetrics, val: String| WorstRef {
        value: val,
        function: f.name.clone(),
        file: f.file.clone(),
        line: f.line,
    };

    // SlopCodeBench Structural Erosion: share of CC * sqrt(SLOC) mass in functions with CC > 10.
    let mut total_mass = 0.0_f64;
    let mut eroded_mass = 0.0_f64;
    for f in &prod {
        let mass = (f.cyclomatic as f64) * (f.sloc as f64).sqrt();
        total_mass += mass;
        if f.cyclomatic > 10 {
            eroded_mass += mass;
        }
    }
    let structural_erosion = if total_mass > 0.0 {
        round2(eroded_mass / total_mass)
    } else {
        0.0
    };

    let ksloc = (sloc as f64) / 1000.0;
    let cognitive_per_ksloc = if ksloc > 0.0 {
        round2((total_cognitive as f64) / ksloc)
    } else {
        0.0
    };
    let verbosity_per_ksloc = if ksloc > 0.0 {
        round2((total_verbosity as f64) / ksloc)
    } else {
        0.0
    };

    let mut outliers: Vec<FunctionMetrics> = prod.iter().map(|f| (*f).clone()).collect();
    outliers.sort_by(|a, b| {
        b.cognitive
            .cmp(&a.cognitive)
            .then_with(|| b.cyclomatic.cmp(&a.cyclomatic))
            .then_with(|| a.file.cmp(&b.file))
    });
    outliers.truncate(10);

    QualitySummary {
        files: files.len(),
        functions: fn_count,
        sloc,
        test_functions,
        test_sloc,
        total_cognitive,
        avg_cognitive: if fn_count > 0 {
            round2(total_cognitive as f64 / fn_count as f64)
        } else {
            0.0
        },
        p90_cognitive: round2(percentile_sorted(&cogs, 0.90)),
        worst_cognitive: worst_cog_fn.map(|f| f.cognitive).unwrap_or(0),
        cognitive_per_ksloc,
        total_cyclomatic,
        avg_cyclomatic: if fn_count > 0 {
            round2(total_cyclomatic as f64 / fn_count as f64)
        } else {
            0.0
        },
        worst_cyclomatic: worst_cyc_fn.map(|f| f.cyclomatic).unwrap_or(0),
        max_nesting: worst_nest_fn.map(|f| f.max_nesting).unwrap_or(0),
        nesting_gt_3: prod.iter().filter(|f| f.max_nesting > 3).count(),
        worst_npath_str: worst_npath_fn
            .map(|f| f.npath_str.clone())
            .unwrap_or_else(|| "1".into()),
        worst_log2_npath: worst_npath_fn.map(|f| f.log2_npath).unwrap_or(0.0),
        p90_log2_npath: round2(percentile_sorted(&npaths, 0.90)),
        total_exits,
        worst_exits: worst_exits_fn.map(|f| f.exits).unwrap_or(0),
        dead_functions: prod.iter().filter(|f| f.is_dead).count(),
        structural_erosion,
        verbosity_per_ksloc,
        median_fn_sloc: round2(percentile_sorted(&slocs, 0.50)),
        single_caller_tiny_fns: prod
            .iter()
            .filter(|f| !f.is_public && f.sloc < 6 && f.call_sites == 1)
            .count(),
        worst_cognitive_ref: worst_cog_fn.map(|f| to_ref(f, f.cognitive.to_string())),
        worst_cyclomatic_ref: worst_cyc_fn.map(|f| to_ref(f, f.cyclomatic.to_string())),
        worst_nesting_ref: worst_nest_fn.map(|f| to_ref(f, f.max_nesting.to_string())),
        worst_npath_ref: worst_npath_fn.map(|f| to_ref(f, f.npath_str.clone())),
        worst_exits_ref: worst_exits_fn.map(|f| to_ref(f, f.exits.to_string())),
        top_outliers: outliers,
    }
}

pub fn analyze_diff(root: &Path, base_ref: &str, excludes: &[String]) -> Result<QualityDiff> {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["diff", "--name-only", base_ref])
        .output()?;
    if !out.status.success() {
        return Err(QualityError::Git(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    let changed_files: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !matches_exclude(l, excludes))
        .filter(|l| Language::from_path(Path::new(l)).is_some())
        .map(ToOwned::to_owned)
        .collect();

    let mut deltas = Vec::new();
    let mut new_outliers = Vec::new();
    let mut new_dead = Vec::new();

    for rel in &changed_files {
        let Some(lang) = Language::from_path(Path::new(rel)) else {
            continue;
        };
        let full = root.join(rel);
        if !full.exists() {
            continue;
        }
        let after_src = fs::read_to_string(&full)?;
        let after_fns = analyze_source(rel, lang, &after_src)?;

        let before_out = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(["show", &format!("{base_ref}:{rel}")])
            .output()?;
        let before_map: BTreeMap<String, FunctionMetrics> = if before_out.status.success() {
            let before_src = String::from_utf8_lossy(&before_out.stdout);
            analyze_source(rel, lang, &before_src)?
                .into_iter()
                .map(|f| (f.name.clone(), f))
                .collect()
        } else {
            BTreeMap::new()
        };
        let before_dead: HashSet<String> = before_map
            .values()
            .filter(|f| f.is_dead)
            .map(|f| f.name.clone())
            .collect();

        for f in after_fns {
            if f.is_test {
                continue;
            }
            let prev = before_map.get(&f.name);
            let d_cog = f.cognitive as i64 - prev.map(|p| p.cognitive as i64).unwrap_or(0);
            let d_cyc = f.cyclomatic as i64 - prev.map(|p| p.cyclomatic as i64).unwrap_or(0);
            let d_nest = f.max_nesting as i64 - prev.map(|p| p.max_nesting as i64).unwrap_or(0);
            let d_np = round2(f.log2_npath - prev.map(|p| p.log2_npath).unwrap_or(0.0));
            if d_cog != 0 || d_cyc != 0 || d_nest != 0 || prev.is_none() {
                if f.cognitive >= 15 && prev.map(|p| p.cognitive).unwrap_or(0) < 15 {
                    new_outliers.push(f.clone());
                }
                if f.is_dead && !before_dead.contains(&f.name) {
                    new_dead.push(f.clone());
                }
                deltas.push(FunctionDelta {
                    file: f.file.clone(),
                    name: f.name.clone(),
                    line: f.line,
                    delta_cognitive: d_cog,
                    delta_cyclomatic: d_cyc,
                    delta_nesting: d_nest,
                    delta_log2_npath: d_np,
                    after: f,
                });
            }
        }
    }

    deltas.sort_by_key(|a| std::cmp::Reverse(a.delta_cognitive));
    Ok(QualityDiff {
        base_ref: base_ref.to_owned(),
        changed_files,
        function_deltas: deltas,
        new_outliers,
        new_dead_functions: new_dead,
    })
}

pub fn format_text_report(
    report: &QualityReport,
    show_files: bool,
    show_functions: bool,
) -> String {
    let s = &report.summary;
    let mut out = String::new();
    out.push_str("Overview\n");
    out.push_str(&format!("  functions          {}\n", s.functions));
    out.push_str(&format!("  files              {}\n", s.files));
    out.push_str(&format!("  sloc               {}\n", s.sloc));
    out.push_str(&format!("  tests              {}\n", s.test_functions));
    out.push_str(&format!("  test sloc          {}\n", s.test_sloc));
    out.push_str(&format!("  dead functions     {}\n", s.dead_functions));
    out.push_str(&format!(
        "  structural erosion {:.2}\n",
        s.structural_erosion
    ));
    out.push_str(&format!("  median fn sloc     {:.1}\n", s.median_fn_sloc));
    out.push_str(&format!(
        "  tiny 1-caller fns  {}\n\n",
        s.single_caller_tiny_fns
    ));

    out.push_str("Complexity\n");
    out.push_str("              total    avg    max  worst\n");
    let fmt_worst = |r: &Option<WorstRef>| match r {
        Some(w) => format!("{}  {}:{}", w.function, w.file, w.line),
        None => "-".into(),
    };
    out.push_str(&format!(
        "  cognitive   {:>5}  {:>5.1}  {:>5}  {}\n",
        s.total_cognitive,
        s.avg_cognitive,
        s.worst_cognitive,
        fmt_worst(&s.worst_cognitive_ref)
    ));
    out.push_str(&format!(
        "  cyclomatic  {:>5}  {:>5.1}  {:>5}  {}\n",
        s.total_cyclomatic,
        s.avg_cyclomatic,
        s.worst_cyclomatic,
        fmt_worst(&s.worst_cyclomatic_ref)
    ));
    out.push_str(&format!(
        "  nesting         -      -  {:>5}  {}\n",
        s.max_nesting,
        fmt_worst(&s.worst_nesting_ref)
    ));
    out.push_str(&format!(
        "  log2(npath)     -  {:>5.1}  {:>5.1}  {}\n",
        s.p90_log2_npath,
        s.worst_log2_npath,
        fmt_worst(&s.worst_npath_ref)
    ));
    out.push_str(&format!(
        "  exits       {:>5}      -  {:>5}  {}\n",
        s.total_exits,
        s.worst_exits,
        fmt_worst(&s.worst_exits_ref)
    ));

    if show_files {
        out.push_str("\nFiles\n");
        for f in &report.files {
            out.push_str(&format!(
                "  {:<44} sloc={:>4} fns={:>3} cog={:>4} max_cog={:>3} nest={}\n",
                f.file, f.sloc, f.functions, f.total_cognitive, f.worst_cognitive, f.max_nesting
            ));
        }
    }

    if show_functions {
        out.push_str("\nFunctions (top by cognitive)\n");
        let mut fns: Vec<&FunctionMetrics> =
            report.functions.iter().filter(|f| !f.is_test).collect();
        fns.sort_by(|a, b| {
            b.cognitive
                .cmp(&a.cognitive)
                .then_with(|| b.cyclomatic.cmp(&a.cyclomatic))
        });
        for f in fns.into_iter().take(40) {
            out.push_str(&format!(
                "  cog={:>2} cyc={:>2} nest={:>2} npath={:<8} exits={:>2} sloc={:>3}  {} ({}:{})\n",
                f.cognitive,
                f.cyclomatic,
                f.max_nesting,
                f.npath_str,
                f.exits,
                f.sloc,
                f.name,
                f.file,
                f.line
            ));
        }
    }

    out.trim_end().to_owned()
}
