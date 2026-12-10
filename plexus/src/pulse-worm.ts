import {
	generateKeyPairSync,
	sign as cryptoSign,
	verify as cryptoVerify,
	type KeyObject,
} from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PulseClient } from "./pulse.ts";

export interface SignedCheckpoint {
	version: 1;
	schema: string;
	max_id: number;
	event_hash: string;
	ts: string;
	signature: string;
}

export interface WormVerifyResult {
	ok: boolean;
	checkpointsChecked: number;
	latestCheckpoint: SignedCheckpoint | null;
	reason: string | null;
}

export function generateWormKeyPair(): { publicKey: KeyObject; privateKey: KeyObject } {
	return generateKeyPairSync("ed25519");
}

function canonicalCheckpointMessage(cp: Omit<SignedCheckpoint, "signature">): Buffer {
	return Buffer.from(`checkpoint_v1|${cp.schema}|${cp.max_id}|${cp.event_hash}|${cp.ts}`, "utf8");
}

/**
 * Layer 4 Gold Standard — Ed25519 Signed Checkpoints / WORM Archive:
 * Verifies the live hash chain, signs `(schema, max_id, event_hash, ts)` with Ed25519,
 * and appends the checkpoint line to an external append-only WORM archive file.
 */
export async function writeSignedCheckpoint(opts: {
	pulse: PulseClient;
	privateKey: KeyObject;
	archivePath: string;
	sealReadOnly?: boolean;
}): Promise<SignedCheckpoint> {
	const verified = await opts.pulse.verifyHashChain();
	if (!verified.ok) {
		throw new Error(`refusing to checkpoint tampered ledger: ${verified.reason}`);
	}
	if (verified.headId === null || !verified.headHash) {
		throw new Error("cannot create checkpoint on empty pulse.events table");
	}

	const unsigned: Omit<SignedCheckpoint, "signature"> = {
		version: 1,
		schema: opts.pulse.schema,
		max_id: verified.headId,
		event_hash: verified.headHash,
		ts: new Date().toISOString(),
	};
	const sig = cryptoSign(null, canonicalCheckpointMessage(unsigned), opts.privateKey).toString("base64url");
	const signed: SignedCheckpoint = { ...unsigned, signature: sig };

	mkdirSync(dirname(opts.archivePath), { recursive: true });
	if (opts.sealReadOnly && existsSync(opts.archivePath)) {
		chmodSync(opts.archivePath, 0o600);
	}
	appendFileSync(opts.archivePath, `${JSON.stringify(signed)}\n`, "utf8");
	if (opts.sealReadOnly) {
		chmodSync(opts.archivePath, 0o444);
	}
	return signed;
}

/**
 * Verifies every Ed25519 signature in the WORM archive, ensures monotonically increasing
 * `max_id`, and cross-checks the latest checkpoint against the live Postgres ledger so
 * even a full DB rewrite cannot forge past history.
 */
export async function verifySignedCheckpointArchive(opts: {
	archivePath: string;
	publicKey: KeyObject;
	pulse?: PulseClient;
}): Promise<WormVerifyResult> {
	if (!existsSync(opts.archivePath)) {
		return { ok: false, checkpointsChecked: 0, latestCheckpoint: null, reason: "archive does not exist" };
	}
	const lines = readFileSync(opts.archivePath, "utf8")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);

	let prevMaxId = 0;
	let latest: SignedCheckpoint | null = null;

	for (let i = 0; i < lines.length; i++) {
		let cp: SignedCheckpoint;
		try {
			cp = JSON.parse(lines[i]!) as SignedCheckpoint;
		} catch {
			return { ok: false, checkpointsChecked: i, latestCheckpoint: latest, reason: `corrupt JSON at line ${i + 1}` };
		}
		if (cp.max_id < prevMaxId) {
			return {
				ok: false,
				checkpointsChecked: i,
				latestCheckpoint: latest,
				reason: `non-monotonic max_id at line ${i + 1} (${cp.max_id} < ${prevMaxId})`,
			};
		}
		const sigBuf = Buffer.from(cp.signature ?? "", "base64url");
		const msgBuf = canonicalCheckpointMessage({
			version: cp.version,
			schema: cp.schema,
			max_id: cp.max_id,
			event_hash: cp.event_hash,
			ts: cp.ts,
		});
		const valid = cryptoVerify(null, msgBuf, opts.publicKey, sigBuf);
		if (!valid) {
			return {
				ok: false,
				checkpointsChecked: i,
				latestCheckpoint: latest,
				reason: `invalid Ed25519 signature at checkpoint line ${i + 1}`,
			};
		}
		prevMaxId = cp.max_id;
		latest = cp;
	}

	if (opts.pulse && latest) {
		const live = await opts.pulse.verifyHashChain();
		if (!live.ok) {
			return {
				ok: false,
				checkpointsChecked: lines.length,
				latestCheckpoint: latest,
				reason: `live hash chain invalid: ${live.reason}`,
			};
		}
		if (live.headId === null || live.headId < latest.max_id) {
			return {
				ok: false,
				checkpointsChecked: lines.length,
				latestCheckpoint: latest,
				reason: `database history truncated (${live.headId ?? 0} < checkpoint ${latest.max_id})`,
			};
		}
		if (live.headId === latest.max_id && live.headHash !== latest.event_hash) {
			return {
				ok: false,
				checkpointsChecked: lines.length,
				latestCheckpoint: latest,
				reason: "database head hash diverges from signed WORM checkpoint (full DB rewrite detected)",
			};
		}
	}

	return { ok: true, checkpointsChecked: lines.length, latestCheckpoint: latest, reason: null };
}
