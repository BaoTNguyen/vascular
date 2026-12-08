use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;
use vascular_contracts::{
    parse_envelope, parse_heartd_rpc, parse_run_manifest, parse_runner_event,
    parse_sandbox_profile, sandbox_profile, validate_sandbox_profile,
};

fn contracts_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn lines(name: &str, set: &str) -> Vec<(String, String)> {
    let dir = contracts_dir().join(format!("fixtures/{name}/{set}"));
    let mut files: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("{} exists", dir.display()))
        .map(|e| e.unwrap().path())
        .collect();
    files.sort();
    let mut out = Vec::new();
    for file in files {
        for (i, line) in fs::read_to_string(&file).unwrap().lines().enumerate() {
            if !line.trim().is_empty() {
                out.push((format!("{}:{}", file.display(), i + 1), line.to_string()));
            }
        }
    }
    assert!(!out.is_empty(), "{name}/{set} has fixtures");
    out
}

fn strip_null_object_keys(v: &Value) -> Value {
    match v {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(_, val)| !val.is_null())
                .map(|(k, val)| (k.clone(), val.clone()))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn json_values_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => na.as_f64() == nb.as_f64(),
        (Value::Array(aa), Value::Array(ab)) => {
            aa.len() == ab.len() && aa.iter().zip(ab).all(|(x, y)| json_values_equal(x, y))
        }
        (Value::Object(oa), Value::Object(ob)) => {
            oa.len() == ob.len()
                && oa
                    .iter()
                    .all(|(k, va)| ob.get(k).is_some_and(|vb| json_values_equal(va, vb)))
        }
        _ => a == b,
    }
}

fn parse_and_roundtrip(name: &str, line: &str) -> Result<(), String> {
    let orig: Value = serde_json::from_str(line.trim()).map_err(|e| format!("json: {e}"))?;
    let rt = match name {
        "envelope" => {
            let parsed = parse_envelope(line).map_err(|e| e.to_string())?;
            serde_json::to_value(&parsed).map_err(|e| e.to_string())?
        }
        "runner-event" => {
            let parsed = parse_runner_event(line).map_err(|e| e.to_string())?;
            serde_json::to_value(&parsed).map_err(|e| e.to_string())?
        }
        "run-manifest" => {
            let parsed = parse_run_manifest(line).map_err(|e| e.to_string())?;
            serde_json::to_value(&parsed).map_err(|e| e.to_string())?
        }
        "sandbox-profile" => {
            let parsed = parse_sandbox_profile(line).map_err(|e| e.to_string())?;
            serde_json::to_value(&parsed).map_err(|e| e.to_string())?
        }
        "heartd-rpc" => {
            let parsed = parse_heartd_rpc(line).map_err(|e| e.to_string())?;
            serde_json::to_value(&parsed).map_err(|e| e.to_string())?
        }
        _ => unreachable!(),
    };

    if name == "envelope" {
        let mut expected = strip_null_object_keys(&orig);
        let mut actual = strip_null_object_keys(&rt);
        // Normalize RFC 3339 timestamp formatting to UTC instant for comparison.
        if let (Some(e_ts), Some(a_ts)) = (
            expected.get("ts").and_then(Value::as_str),
            actual.get("ts").and_then(Value::as_str),
        ) {
            let e_dt = chrono::DateTime::parse_from_rfc3339(e_ts).unwrap();
            let a_dt = chrono::DateTime::parse_from_rfc3339(a_ts).unwrap();
            assert_eq!(e_dt, a_dt);
            expected.as_object_mut().unwrap().remove("ts");
            actual.as_object_mut().unwrap().remove("ts");
        }
        if !json_values_equal(&expected, &actual) {
            return Err(format!(
                "roundtrip mismatch:\n  orig: {expected}\n  got:  {actual}"
            ));
        }
    } else if name == "sandbox-profile" {
        let mut expected = orig.clone();
        let mut actual = rt.clone();
        for v in [&mut expected, &mut actual] {
            if let Some(obj) = v.as_object_mut()
                && obj
                    .get("readonly_paths")
                    .and_then(Value::as_array)
                    .is_some_and(Vec::is_empty)
            {
                obj.remove("readonly_paths");
            }
        }
        if !json_values_equal(&expected, &actual) {
            return Err(format!(
                "roundtrip mismatch:\n  orig: {expected}\n  got:  {actual}"
            ));
        }
    } else if name == "runner-event" || name == "run-manifest" || name == "heartd-rpc" {
        let expected = strip_null_object_keys(&orig);
        let actual = strip_null_object_keys(&rt);
        if !json_values_equal(&expected, &actual) {
            return Err(format!(
                "roundtrip mismatch:\n  orig: {expected}\n  got:  {actual}"
            ));
        }
    }
    Ok(())
}

fn parse_only(name: &str, line: &str) -> Result<(), String> {
    match name {
        "envelope" => parse_envelope(line).map(drop).map_err(|e| e.to_string()),
        "runner-event" => parse_runner_event(line)
            .map(drop)
            .map_err(|e| e.to_string()),
        "run-manifest" => parse_run_manifest(line)
            .map(drop)
            .map_err(|e| e.to_string()),
        "sandbox-profile" => parse_sandbox_profile(line)
            .map(drop)
            .map_err(|e| e.to_string()),
        "heartd-rpc" => parse_heartd_rpc(line).map(drop).map_err(|e| e.to_string()),
        _ => unreachable!(),
    }
}

#[test]
fn every_fixture_is_judged_and_roundtrips_losslessly() {
    let mut failures = Vec::new();
    for name in [
        "envelope",
        "runner-event",
        "run-manifest",
        "sandbox-profile",
        "heartd-rpc",
    ] {
        for (at, line) in lines(name, "valid") {
            if let Err(e) = parse_and_roundtrip(name, &line) {
                failures.push(format!("{at} should be valid and roundtrip: {e}"));
            }
        }
        for (at, line) in lines(name, "invalid") {
            if parse_only(name, &line).is_ok() {
                failures.push(format!("{at} should be invalid"));
            }
        }
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

#[test]
fn in_memory_sandbox_profile_validation_enforces_bounds() {
    let line = lines("sandbox-profile", "valid").remove(0).1;
    let mut profile: sandbox_profile::SandboxProfile = parse_sandbox_profile(&line).unwrap();
    profile.limits.memory_mb = 0;
    assert!(validate_sandbox_profile(&profile).is_err());

    let mut profile = parse_sandbox_profile(&line).unwrap();
    profile.limits.cpus = -1.0;
    assert!(validate_sandbox_profile(&profile).is_err());

    let mut profile = parse_sandbox_profile(&line).unwrap();
    profile.limits.disk_mb = 32;
    assert!(validate_sandbox_profile(&profile).is_err());

    let mut profile = parse_sandbox_profile(&line).unwrap();
    profile.network.mode = sandbox_profile::SandboxProfileNetworkMode::None;
    assert!(validate_sandbox_profile(&profile).is_err());
}
