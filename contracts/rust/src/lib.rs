use std::fmt;
use std::sync::LazyLock;

use jsonschema::Validator;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

pub mod envelope_raw {
    typify::import_types!(schema = "../schemas/envelope.schema.json");
}

pub mod runner_event_raw {
    typify::import_types!(schema = "../schemas/runner-event.schema.json");
}

pub mod run_manifest {
    typify::import_types!(schema = "../schemas/run-manifest.schema.json");
}

pub mod sandbox_profile {
    typify::import_types!(schema = "../schemas/sandbox-profile.schema.json");
}

pub mod heartd_rpc {
    typify::import_types!(schema = "../schemas/heartd-rpc.schema.json");
}

pub mod envelope {
    use super::*;
    pub use crate::envelope_raw::{EnvelopeOrigin, EnvelopeSeverity};

    #[derive(Clone, Debug, Serialize, Deserialize)]
    pub struct Envelope {
        #[serde(flatten)]
        pub known: envelope_raw::Envelope,
        #[serde(flatten)]
        pub extra: Map<String, Value>,
    }
}

pub mod runner_event {
    use super::*;
    pub use crate::runner_event_raw::{
        Exited, ExitedKind, ExitedReason, Result, ResultKind, ResultStopReason, ResultUsage, Seat,
        SeatKind, SeatWindowsItem, Seq, Started, StartedKind, UpdateKind, V, Vendor,
    };

    #[derive(Clone, Debug, Serialize, Deserialize)]
    pub struct AcpUpdate {
        #[serde(rename = "sessionUpdate")]
        pub session_update: String,
        #[serde(flatten)]
        pub fields: Map<String, Value>,
    }

    #[derive(Clone, Debug, Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Update {
        pub v: V,
        pub seq: Seq,
        pub kind: UpdateKind,
        pub update: AcpUpdate,
    }

    #[derive(Clone, Debug, Serialize, Deserialize)]
    #[serde(untagged)]
    pub enum RunnerEvent {
        Started(Started),
        Update(Update),
        Result(Result),
        Seat(Seat),
        Exited(Exited),
    }
}

#[derive(Debug)]
pub struct ContractError(String);

impl fmt::Display for ContractError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ContractError {}

fn compile_schema(raw: &str) -> Validator {
    let schema: Value = serde_json::from_str(raw).expect("embedded schema parses");
    jsonschema::options()
        .should_validate_formats(true)
        .build(&schema)
        .expect("embedded schema compiles")
}

static ENVELOPE_VALIDATOR: LazyLock<Validator> =
    LazyLock::new(|| compile_schema(include_str!("../../schemas/envelope.schema.json")));
static RUNNER_EVENT_VALIDATOR: LazyLock<Validator> =
    LazyLock::new(|| compile_schema(include_str!("../../schemas/runner-event.schema.json")));
static RUN_MANIFEST_VALIDATOR: LazyLock<Validator> =
    LazyLock::new(|| compile_schema(include_str!("../../schemas/run-manifest.schema.json")));
static SANDBOX_PROFILE_VALIDATOR: LazyLock<Validator> =
    LazyLock::new(|| compile_schema(include_str!("../../schemas/sandbox-profile.schema.json")));
static HEARTD_RPC_VALIDATOR: LazyLock<Validator> =
    LazyLock::new(|| compile_schema(include_str!("../../schemas/heartd-rpc.schema.json")));
static ACP_SESSION_UPDATE_VALIDATOR: LazyLock<Validator> = LazyLock::new(|| {
    let acp: Value =
        serde_json::from_str(include_str!("../../vendor/acp-v1.schema.json")).expect("acp parses");
    let wrapper = json!({ "$defs": acp["$defs"], "$ref": "#/$defs/SessionUpdate" });
    jsonschema::options()
        .should_validate_formats(true)
        .build(&wrapper)
        .expect("acp schema compiles")
});

fn check_schema(v: &Validator, value: &Value) -> Result<(), ContractError> {
    if let Some(err) = v.iter_errors(value).next() {
        return Err(ContractError(format!("schema: {err}")));
    }
    Ok(())
}

pub fn validate_sandbox_profile(
    profile: &sandbox_profile::SandboxProfile,
) -> Result<(), ContractError> {
    if profile.limits.memory_mb < 64 {
        return Err(ContractError("limits.memory_mb must be >= 64".into()));
    }
    if !profile.limits.cpus.is_finite() || profile.limits.cpus <= 0.0 {
        return Err(ContractError("limits.cpus must be > 0".into()));
    }
    if profile.limits.pids < 16 {
        return Err(ContractError("limits.pids must be >= 16".into()));
    }
    if profile.limits.disk_mb < 64 {
        return Err(ContractError("limits.disk_mb must be >= 64".into()));
    }
    if let Some(nofile) = profile.limits.nofile
        && nofile < 64
    {
        return Err(ContractError("limits.nofile must be >= 64".into()));
    }
    if matches!(
        profile.network.mode,
        sandbox_profile::SandboxProfileNetworkMode::None
    ) && !profile.network.allow.is_empty()
    {
        return Err(ContractError(
            "network.allow must be empty when network.mode is none".into(),
        ));
    }
    for allow in &profile.network.allow {
        if allow.port.get() > 65535 {
            return Err(ContractError(
                "network.allow[].port must be <= 65535".into(),
            ));
        }
    }
    for mount in &profile.mounts {
        if matches!(
            mount.source,
            sandbox_profile::SandboxProfileMountsItemSource::Brief
        ) && matches!(
            mount.mode,
            sandbox_profile::SandboxProfileMountsItemMode::Rw
        ) {
            return Err(ContractError("brief mount must be read-only".into()));
        }
    }
    Ok(())
}

pub fn parse_envelope(input: &str) -> Result<envelope::Envelope, ContractError> {
    let value: Value =
        serde_json::from_str(input.trim()).map_err(|e| ContractError(format!("parse: {e}")))?;
    check_schema(&ENVELOPE_VALIDATOR, &value)?;
    serde_json::from_value(value).map_err(|e| ContractError(format!("decode: {e}")))
}

pub fn parse_runner_event(input: &str) -> Result<runner_event::RunnerEvent, ContractError> {
    let value: Value =
        serde_json::from_str(input.trim()).map_err(|e| ContractError(format!("parse: {e}")))?;
    check_schema(&RUNNER_EVENT_VALIDATOR, &value)?;
    if value.get("kind").and_then(Value::as_str) == Some("update") {
        let update = value
            .get("update")
            .ok_or_else(|| ContractError("missing update".into()))?;
        if let Some(err) = ACP_SESSION_UPDATE_VALIDATOR.iter_errors(update).next() {
            return Err(ContractError(format!("acp: {err}")));
        }
    }
    serde_json::from_value(value).map_err(|e| ContractError(format!("decode: {e}")))
}

pub fn parse_run_manifest(input: &str) -> Result<run_manifest::RunManifest, ContractError> {
    let value: Value =
        serde_json::from_str(input.trim()).map_err(|e| ContractError(format!("parse: {e}")))?;
    check_schema(&RUN_MANIFEST_VALIDATOR, &value)?;
    serde_json::from_value(value).map_err(|e| ContractError(format!("decode: {e}")))
}

pub fn parse_sandbox_profile(
    input: &str,
) -> Result<sandbox_profile::SandboxProfile, ContractError> {
    let value: Value =
        serde_json::from_str(input.trim()).map_err(|e| ContractError(format!("parse: {e}")))?;
    check_schema(&SANDBOX_PROFILE_VALIDATOR, &value)?;
    let profile: sandbox_profile::SandboxProfile =
        serde_json::from_value(value).map_err(|e| ContractError(format!("decode: {e}")))?;
    validate_sandbox_profile(&profile)?;
    Ok(profile)
}

pub fn parse_heartd_rpc(input: &str) -> Result<heartd_rpc::HeartdRpc, ContractError> {
    let value: Value =
        serde_json::from_str(input.trim()).map_err(|e| ContractError(format!("parse: {e}")))?;
    check_schema(&HEARTD_RPC_VALIDATOR, &value)?;
    if value.get("op").and_then(Value::as_str) == Some("start_run") {
        if let Some(m) = value.get("manifest") {
            check_schema(&RUN_MANIFEST_VALIDATOR, m)?;
        }
        if let Some(p) = value.get("profile") {
            check_schema(&SANDBOX_PROFILE_VALIDATOR, p)?;
            let parsed: sandbox_profile::SandboxProfile = serde_json::from_value(p.clone())
                .map_err(|e| ContractError(format!("profile decode: {e}")))?;
            validate_sandbox_profile(&parsed)?;
        }
    }
    if value.get("op").and_then(Value::as_str) == Some("ok")
        && let Some(p) = value.get("profile")
    {
        check_schema(&SANDBOX_PROFILE_VALIDATOR, p)?;
        let parsed: sandbox_profile::SandboxProfile = serde_json::from_value(p.clone())
            .map_err(|e| ContractError(format!("profile decode: {e}")))?;
        validate_sandbox_profile(&parsed)?;
    }
    serde_json::from_value(value).map_err(|e| ContractError(format!("decode: {e}")))
}
