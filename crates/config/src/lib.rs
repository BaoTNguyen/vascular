use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use jsonschema::Validator;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("toml parse error: {0}")]
    Toml(#[from] toml::de::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("schema validation failed: {0}")]
    Schema(String),

    #[error("semantic validation failed: {0}")]
    Semantic(String),
}

pub type Result<T> = std::result::Result<T, ConfigError>;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FactoryConfig {
    pub version: u32,
    pub runtime: RuntimeConfig,
    pub seats: BTreeMap<String, SeatConfig>,
    pub roles: BTreeMap<String, RoleConfig>,
    #[serde(default)]
    pub checks: BTreeMap<String, CheckConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RuntimeConfig {
    pub sandbox_runtime: String,
    pub docker_socket: String,
    pub pulse_schema: String,
    pub default_image: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SeatConfig {
    pub vendor: String,
    pub cli_version: String,
    pub max_concurrency: u32,
    pub model: Option<String>,
    pub endpoint: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct NetworkHostPort {
    pub host: String,
    pub port: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RoleLimitsConfig {
    pub memory_mb: u64,
    pub cpus: f64,
    pub pids: u64,
    pub disk_mb: u64,
    pub nofile: u64,
    pub timeout_s: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RoleConfig {
    pub fallback_chain: Vec<String>,
    pub allow_network: bool,
    #[serde(default)]
    pub allowed_network: Vec<NetworkHostPort>,
    #[serde(default)]
    pub allowed_secrets: BTreeMap<String, String>,
    #[serde(default)]
    pub allowed_writable_paths: Vec<String>,
    pub max_limits: RoleLimitsConfig,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CheckConfig {
    pub command: Vec<String>,
    pub blocking: bool,
    pub phase: String,
    pub parser: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectConfig {
    pub version: u32,
    pub project: String,
    pub env: ProjectEnvConfig,
    #[serde(default)]
    pub checks: BTreeMap<String, CheckConfig>,
    #[serde(default)]
    pub quality: QualityConfig,
    #[serde(default)]
    pub structure: StructureConfig,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectEnvConfig {
    pub image: Option<String>,
    #[serde(default)]
    pub setup: Vec<String>,
    pub test: Vec<String>,
    #[serde(default)]
    pub lint: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct QualityConfig {
    #[serde(default)]
    pub exclude: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct StructureConfig {
    #[serde(default)]
    pub banned_crates: Vec<String>,
    #[serde(default)]
    pub allowed_crate_deps: BTreeMap<String, Vec<String>>,
}

fn compile_schema(raw: &str) -> Validator {
    let schema: Value = serde_json::from_str(raw).expect("embedded schema parses");
    jsonschema::options()
        .should_validate_formats(true)
        .build(&schema)
        .expect("embedded schema compiles")
}

static FACTORY_SCHEMA: LazyLock<Validator> = LazyLock::new(|| {
    compile_schema(include_str!(
        "../../../contracts/schemas/factory-config.schema.json"
    ))
});

static PROJECT_SCHEMA: LazyLock<Validator> = LazyLock::new(|| {
    compile_schema(include_str!(
        "../../../contracts/schemas/project-config.schema.json"
    ))
});

fn check_schema(validator: &Validator, value: &Value) -> Result<()> {
    if let Some(err) = validator.iter_errors(value).next() {
        return Err(ConfigError::Schema(err.to_string()));
    }
    Ok(())
}

pub fn parse_factory_toml(raw: &str) -> Result<FactoryConfig> {
    let toml_val: toml::Value = toml::from_str(raw)?;
    let json_val = serde_json::to_value(toml_val)?;
    check_schema(&FACTORY_SCHEMA, &json_val)?;
    let cfg: FactoryConfig = serde_json::from_value(json_val)?;
    validate_factory_semantics(&cfg)?;
    Ok(cfg)
}

pub fn load_factory_toml(path: impl AsRef<Path>) -> Result<FactoryConfig> {
    parse_factory_toml(&fs::read_to_string(path)?)
}

fn validate_factory_semantics(cfg: &FactoryConfig) -> Result<()> {
    for (role_name, role) in &cfg.roles {
        for target in &role.fallback_chain {
            if target != "command" && !cfg.seats.contains_key(target) {
                return Err(ConfigError::Semantic(format!(
                    "role `{role_name}` fallback_chain references unknown seat `{target}`"
                )));
            }
        }
        if !role.allow_network && !role.allowed_network.is_empty() {
            return Err(ConfigError::Semantic(format!(
                "role `{role_name}` has allow_network=false with non-empty allowed_network"
            )));
        }
    }
    Ok(())
}

pub fn parse_project_toml(raw: &str) -> Result<ProjectConfig> {
    let toml_val: toml::Value = toml::from_str(raw)?;
    let json_val = serde_json::to_value(toml_val)?;
    check_schema(&PROJECT_SCHEMA, &json_val)?;
    Ok(serde_json::from_value(json_val)?)
}

pub fn load_project_toml(path: impl AsRef<Path>) -> Result<ProjectConfig> {
    parse_project_toml(&fs::read_to_string(path)?)
}
