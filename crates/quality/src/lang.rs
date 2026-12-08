use std::path::Path;

use serde::{Deserialize, Serialize};
use tree_sitter::Language as TsLanguage;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Rust,
    TypeScript,
    Tsx,
}

impl Language {
    pub fn from_path(path: &Path) -> Option<Self> {
        match path.extension().and_then(|e| e.to_str()) {
            Some("rs") => Some(Self::Rust),
            Some("ts" | "mts" | "cts") => Some(Self::TypeScript),
            Some("tsx") => Some(Self::Tsx),
            _ => None,
        }
    }

    pub fn ts_language(self) -> TsLanguage {
        match self {
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
            Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        }
    }

    pub fn is_function_node(self, kind: &str) -> bool {
        match self {
            Self::Rust => kind == "function_item",
            Self::TypeScript | Self::Tsx => matches!(
                kind,
                "function_declaration" | "method_definition" | "generator_function_declaration"
            ),
        }
    }

    pub fn is_closure_node(self, kind: &str) -> bool {
        match self {
            Self::Rust => kind == "closure_expression",
            Self::TypeScript | Self::Tsx => {
                matches!(kind, "arrow_function" | "function_expression")
            }
        }
    }

    pub fn is_if_node(self, kind: &str) -> bool {
        match self {
            Self::Rust => kind == "if_expression",
            Self::TypeScript | Self::Tsx => kind == "if_statement",
        }
    }

    pub fn is_else_node(self, kind: &str) -> bool {
        kind == "else_clause"
    }

    pub fn is_loop_node(self, kind: &str) -> bool {
        match self {
            Self::Rust => matches!(
                kind,
                "for_expression" | "while_expression" | "loop_expression"
            ),
            Self::TypeScript | Self::Tsx => matches!(
                kind,
                "for_statement" | "for_in_statement" | "while_statement" | "do_statement"
            ),
        }
    }

    pub fn is_switch_or_match_node(self, kind: &str) -> bool {
        match self {
            Self::Rust => kind == "match_expression",
            Self::TypeScript | Self::Tsx => kind == "switch_statement",
        }
    }

    pub fn is_match_arm_or_case(self, kind: &str) -> bool {
        match self {
            Self::Rust => kind == "match_arm",
            Self::TypeScript | Self::Tsx => kind == "switch_case",
        }
    }

    pub fn is_catch_node(self, kind: &str) -> bool {
        matches!(kind, "catch_clause")
    }

    pub fn is_ternary_node(self, kind: &str) -> bool {
        matches!(kind, "ternary_expression")
    }

    pub fn is_binary_expr_node(self, kind: &str) -> bool {
        matches!(kind, "binary_expression")
    }

    pub fn is_return_or_throw_node(self, kind: &str) -> bool {
        match self {
            Self::Rust => kind == "return_expression",
            Self::TypeScript | Self::Tsx => {
                matches!(kind, "return_statement" | "throw_statement")
            }
        }
    }

    pub fn is_try_op_node(self, kind: &str) -> bool {
        self == Self::Rust && kind == "try_expression"
    }

    pub fn is_labeled_jump(self, kind: &str) -> bool {
        match self {
            Self::Rust => matches!(kind, "break_expression" | "continue_expression"),
            Self::TypeScript | Self::Tsx => {
                matches!(kind, "break_statement" | "continue_statement")
            }
        }
    }

    pub fn is_comment_node(self, kind: &str) -> bool {
        matches!(kind, "line_comment" | "block_comment" | "comment")
    }
}
