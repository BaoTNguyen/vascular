pub mod claude;
pub mod codex;
pub mod command;

pub use claude::{ClaudeAdapter, MapOutcome, claude_resume_command};
pub use codex::{CodexAdapter, codex_headless_resume_command, codex_resume_command};
pub use command::CommandAdapter;
