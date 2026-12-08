pub mod claude;
pub mod codex;
pub mod command;

pub use claude::{ClaudeAdapter, MapOutcome};
pub use codex::{CodexAdapter, codex_resume_command};
pub use command::CommandAdapter;
