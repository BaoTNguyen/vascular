pub mod analyzer;
pub mod error;
pub mod lang;
pub mod model;

pub use analyzer::{
    analyze_diff, analyze_paths, analyze_source, compute_summary, format_text_report,
};
pub use error::{QualityError, Result};
pub use lang::Language;
pub use model::{
    FileMetrics, FunctionDelta, FunctionMetrics, QualityDiff, QualityReport, QualitySummary,
};
