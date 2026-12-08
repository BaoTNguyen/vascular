use serde::{Deserialize, Serialize};

use crate::lang::Language;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct FunctionMetrics {
    pub file: String,
    pub name: String,
    pub line: usize,
    pub end_line: usize,
    pub sloc: usize,
    pub is_test: bool,
    pub is_public: bool,
    pub cognitive: u32,
    pub cyclomatic: u32,
    /// Decimal string serialization of saturating `u128` NPath (safe for JS 2^53).
    pub npath_str: String,
    pub log2_npath: f64,
    pub max_nesting: u32,
    pub exits: u32,
    /// Rust `?` operator count, tracked separately from `exits`.
    pub try_ops: u32,
    pub call_sites: u32,
    pub is_dead: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct FileMetrics {
    pub file: String,
    pub language: Language,
    pub sloc: usize,
    pub test_sloc: usize,
    pub functions: usize,
    pub total_cognitive: u32,
    pub worst_cognitive: u32,
    pub total_cyclomatic: u32,
    pub worst_cyclomatic: u32,
    pub max_nesting: u32,
    pub worst_log2_npath: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct WorstRef {
    pub value: String,
    pub function: String,
    pub file: String,
    pub line: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct QualitySummary {
    pub files: usize,
    pub functions: usize,
    pub sloc: usize,
    pub test_functions: usize,
    pub test_sloc: usize,
    pub total_cognitive: u32,
    pub avg_cognitive: f64,
    pub p90_cognitive: f64,
    pub worst_cognitive: u32,
    pub cognitive_per_ksloc: f64,
    pub total_cyclomatic: u32,
    pub avg_cyclomatic: f64,
    pub worst_cyclomatic: u32,
    pub max_nesting: u32,
    pub nesting_gt_3: usize,
    pub worst_npath_str: String,
    pub worst_log2_npath: f64,
    pub p90_log2_npath: f64,
    pub total_exits: u32,
    pub worst_exits: u32,
    pub dead_functions: usize,
    /// SlopCodeBench Structural Erosion: share of CC * sqrt(SLOC) mass in functions with CC > 10.
    pub structural_erosion: f64,
    /// Defensive-bloat / verbosity density per kSLOC (redundant guards, empty catches, wildcard string matches).
    pub verbosity_per_ksloc: f64,
    pub median_fn_sloc: f64,
    /// Private non-test functions < 6 SLOC with exactly 1 call site (anti-fragmentation signal).
    pub single_caller_tiny_fns: usize,
    pub worst_cognitive_ref: Option<WorstRef>,
    pub worst_cyclomatic_ref: Option<WorstRef>,
    pub worst_nesting_ref: Option<WorstRef>,
    pub worst_npath_ref: Option<WorstRef>,
    pub worst_exits_ref: Option<WorstRef>,
    pub top_outliers: Vec<FunctionMetrics>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct QualityReport {
    pub summary: QualitySummary,
    pub files: Vec<FileMetrics>,
    pub functions: Vec<FunctionMetrics>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct FunctionDelta {
    pub file: String,
    pub name: String,
    pub line: usize,
    pub delta_cognitive: i64,
    pub delta_cyclomatic: i64,
    pub delta_nesting: i64,
    pub delta_log2_npath: f64,
    pub after: FunctionMetrics,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct QualityDiff {
    pub base_ref: String,
    pub changed_files: Vec<String>,
    pub function_deltas: Vec<FunctionDelta>,
    pub new_outliers: Vec<FunctionMetrics>,
    pub new_dead_functions: Vec<FunctionMetrics>,
}
