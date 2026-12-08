import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { Envelope } from "./envelope.ts";
import type { HeartdRpc } from "./heartd-rpc.ts";
import type { RunManifest } from "./run-manifest.ts";
import type { RunnerEvent } from "./runner-event.ts";
import type { SandboxProfile } from "./sandbox-profile.ts";

const root = new URL("../../", import.meta.url);
const readSchema = (path: string) => JSON.parse(readFileSync(new URL(path, root), "utf8"));

const ajv = new Ajv2020.default({ allErrors: false, strict: false });
addFormats.default(ajv);
// ACP v1 schema uses schemars integer formats not bundled in ajv-formats.
ajv.addFormat("uint32", {
	type: "number",
	validate: (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff,
});
ajv.addFormat("uint64", {
	type: "number",
	validate: (n: number) => Number.isInteger(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER,
});

const acp = readSchema("vendor/acp-v1.schema.json");
const validateAcpUpdate = ajv.compile({
	$id: "acp-session-update",
	$defs: acp.$defs,
	$ref: "#/$defs/SessionUpdate",
});
const validateEnvelopeSchema = ajv.compile(readSchema("schemas/envelope.schema.json"));
const validateRunnerEventSchema = ajv.compile(readSchema("schemas/runner-event.schema.json"));
const validateRunManifestSchema = ajv.compile(readSchema("schemas/run-manifest.schema.json"));
const validateSandboxProfileSchema = ajv.compile(readSchema("schemas/sandbox-profile.schema.json"));
const validateHeartdRpcSchema = ajv.compile(readSchema("schemas/heartd-rpc.schema.json"));

function parseJson(input: string): unknown {
	try {
		return JSON.parse(input);
	} catch (err) {
		throw new Error(`parse: ${String(err)}`);
	}
}

function assertSandboxSemantics(profile: SandboxProfile): void {
	if (profile.network.mode === "none" && profile.network.allow.length > 0) {
		throw new Error("sandbox: network.allow must be empty when network.mode is none");
	}
	for (const mount of profile.mounts) {
		if (mount.source === "brief" && mount.mode === "rw") {
			throw new Error("sandbox: brief mount must be read-only");
		}
	}
}

export function parseEnvelope(input: string): Envelope {
	const value = parseJson(input);
	if (!validateEnvelopeSchema(value)) {
		throw new Error(`schema: ${ajv.errorsText(validateEnvelopeSchema.errors)}`);
	}
	return value as Envelope;
}

export function parseRunnerEvent(input: string): RunnerEvent {
	const value = parseJson(input);
	if (!validateRunnerEventSchema(value)) {
		throw new Error(`schema: ${ajv.errorsText(validateRunnerEventSchema.errors)}`);
	}
	const ev = value as RunnerEvent;
	if (ev.kind === "update" && !validateAcpUpdate(ev.update)) {
		throw new Error(`acp: ${ajv.errorsText(validateAcpUpdate.errors)}`);
	}
	return ev;
}

export function parseRunManifest(input: string): RunManifest {
	const value = parseJson(input);
	if (!validateRunManifestSchema(value)) {
		throw new Error(`schema: ${ajv.errorsText(validateRunManifestSchema.errors)}`);
	}
	return value as RunManifest;
}

export function parseSandboxProfile(input: string): SandboxProfile {
	const value = parseJson(input);
	if (!validateSandboxProfileSchema(value)) {
		throw new Error(`schema: ${ajv.errorsText(validateSandboxProfileSchema.errors)}`);
	}
	const profile = value as SandboxProfile;
	assertSandboxSemantics(profile);
	return profile;
}

export function parseHeartdRpc(input: string): HeartdRpc {
	const value = parseJson(input);
	if (!validateHeartdRpcSchema(value)) {
		throw new Error(`schema: ${ajv.errorsText(validateHeartdRpcSchema.errors)}`);
	}
	const msg = value as HeartdRpc;
	if (msg.op === "start_run") {
		if (!validateRunManifestSchema(msg.manifest)) {
			throw new Error(`manifest: ${ajv.errorsText(validateRunManifestSchema.errors)}`);
		}
		if (!validateSandboxProfileSchema(msg.profile)) {
			throw new Error(`profile: ${ajv.errorsText(validateSandboxProfileSchema.errors)}`);
		}
		assertSandboxSemantics(msg.profile as unknown as SandboxProfile);
	}
	if (msg.op === "ok" && msg.profile !== undefined) {
		if (!validateSandboxProfileSchema(msg.profile)) {
			throw new Error(`profile: ${ajv.errorsText(validateSandboxProfileSchema.errors)}`);
		}
		assertSandboxSemantics(msg.profile as unknown as SandboxProfile);
	}
	return msg;
}
