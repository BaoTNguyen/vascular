import {
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign as cryptoSign,
	verify as cryptoVerify,
	type KeyObject,
} from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProjectChainHead, PulseClient } from "./pulse.ts";

export interface SignedCheckpoint {
	version: 1 | 2;
	schema: string;
	max_id: number;
	event_hash: string;
	ts: string;
	project_heads?: Record<string, ProjectChainHead>;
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

/**
 * Loads an existing Ed25519 checkpoint keypair from `wormDir` or creates one (`0600` private key).
 */
export function loadOrCreateWormKeyPair(wormDir: string): {
	publicKey: KeyObject;
	privateKey: KeyObject;
	archivePath: string;
} {
	mkdirSync(wormDir, { recursive: true });
	const privPath = join(wormDir, "checkpoint.key.pem");
	const pubPath = join(wormDir, "checkpoint.pub.pem");
	const archivePath = join(wormDir, "checkpoints.ndjson");

	if (existsSync(privPath) && existsSync(pubPath)) {
		return {
			privateKey: createPrivateKey(readFileSync(privPath, "utf8")),
			publicKey: createPublicKey(readFileSync(pubPath, "utf8")),
			archivePath,
		};
	}

	const { publicKey, privateKey } = generateWormKeyPair();
	writeFileSync(privPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
	chmodSync(privPath, 0o600);
	writeFileSync(pubPath, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
	return { publicKey, privateKey, archivePath };
}

export interface WormCheckpointerHandle {
	checkpointNow: () => Promise<SignedCheckpoint | null>;
	verifyNow: () => Promise<WormVerifyResult>;
	stop: () => void;
	archivePath: string;
}

/**
 * Runs periodic Ed25519 WORM checkpointing on the live Pulse ledger:
 * - Signs immediately on startup if new rows exist since the last WORM checkpoint
 * - Re-checks periodically and signs whenever >= `eventInterval` (default 1,000) new events
 *   have arrived OR >= `maxAgeMs` (default 6h) elapsed with new events.
 */
export function startPeriodicWormCheckpointer(opts: {
	pulse: PulseClient;
	wormDir: string;
	eventInterval?: number;
	checkIntervalMs?: number;
	maxAgeMs?: number;
}): WormCheckpointerHandle {
	const { publicKey, privateKey, archivePath } = loadOrCreateWormKeyPair(opts.wormDir);
	const eventInterval = opts.eventInterval ?? 1000;
	const checkIntervalMs = opts.checkIntervalMs ?? 60_000;
	const maxAgeMs = opts.maxAgeMs ?? 6 * 3600_000;

	let lastSignedId = 0;
	let lastSignedAt = 0;
	let lastProjectHeads: Record<string, string> = {};
	if (existsSync(archivePath)) {
		const lines = readFileSync(archivePath, "utf8")
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		const lastLine = lines.at(-1);
		if (lastLine) {
			try {
				const parsed = JSON.parse(lastLine) as SignedCheckpoint;
				lastSignedId = parsed.max_id ?? 0;
				lastSignedAt = Date.parse(parsed.ts) || 0;
				if (parsed.project_heads) {
					for (const [k, v] of Object.entries(parsed.project_heads)) {
						lastProjectHeads[k] = v.event_hash;
					}
				}
			} catch {
				// Ignore malformed tail; verify will flag it.
			}
		}
	}

	const checkpointNow = async (): Promise<SignedCheckpoint | null> => {
		const live = await opts.pulse.verifyHashChain(
			lastSignedId > 0 ? { afterId: lastSignedId, projectHeads: lastProjectHeads } : undefined,
		);
		if (!live.ok || live.headId === null || live.headId <= lastSignedId) {
			return null;
		}
		const cp = await writeSignedCheckpoint({
			pulse: opts.pulse,
			privateKey,
			archivePath,
			sealReadOnly: true,
			previousCheckpoint:
				lastSignedId > 0
					? { max_id: lastSignedId, project_heads: lastProjectHeads }
					: undefined,
		});
		lastSignedId = cp.max_id;
		lastSignedAt = Date.now();
		if (cp.project_heads) {
			for (const [k, v] of Object.entries(cp.project_heads)) {
				lastProjectHeads[k] = v.event_hash;
			}
		}
		return cp;
	};

	const verifyNow = async (): Promise<WormVerifyResult> =>
		verifySignedCheckpointArchive({ archivePath, publicKey, pulse: opts.pulse });

	// Initial startup checkpoint if rows exist beyond last signed checkpoint
	void checkpointNow().catch(() => {});

	const timer = setInterval(() => {
		void (async () => {
			try {
				const live = await opts.pulse.verifyHashChain(
					lastSignedId > 0 ? { afterId: lastSignedId, projectHeads: lastProjectHeads } : undefined,
				);
				if (!live.ok || live.headId === null || live.headId <= lastSignedId) return;
				const delta = live.headId - lastSignedId;
				const age = Date.now() - lastSignedAt;
				if (delta >= eventInterval || age >= maxAgeMs) {
					await checkpointNow();
				}
			} catch {
				// Retry on next tick.
			}
		})();
	}, checkIntervalMs);
	timer.unref();

	return {
		checkpointNow,
		verifyNow,
		stop: () => clearInterval(timer),
		archivePath,
	};
}

function canonicalProjectHeads(heads?: Record<string, ProjectChainHead>): string {
	if (!heads) return "";
	return Object.keys(heads)
		.sort()
		.map((k) => `${k}:${heads[k]!.max_id}:${heads[k]!.event_hash}`)
		.join(",");
}

function canonicalCheckpointMessage(cp: Omit<SignedCheckpoint, "signature">): Buffer {
	if (cp.version === 2) {
		return Buffer.from(
			`checkpoint_v2|${cp.schema}|${cp.max_id}|${cp.event_hash}|${cp.ts}|${canonicalProjectHeads(cp.project_heads)}`,
			"utf8",
		);
	}
	return Buffer.from(`checkpoint_v1|${cp.schema}|${cp.max_id}|${cp.event_hash}|${cp.ts}`, "utf8");
}

/**
 * Layer 4 Gold Standard — Ed25519 Signed Checkpoints / WORM Archive:
 * Verifies the live hash chain (incrementally when `previousCheckpoint` is provided),
 * signs `(schema, max_id, event_hash, ts, project_heads)` with Ed25519,
 * and appends the checkpoint line to an external append-only WORM archive file.
 */
export async function writeSignedCheckpoint(opts: {
	pulse: PulseClient;
	privateKey: KeyObject;
	archivePath: string;
	sealReadOnly?: boolean;
	previousCheckpoint?: {
		max_id: number;
		project_heads?: Record<string, string>;
		project_head_records?: Record<string, ProjectChainHead>;
	};
}): Promise<SignedCheckpoint> {
	const verified = await opts.pulse.verifyHashChain(
		opts.previousCheckpoint
			? {
					afterId: opts.previousCheckpoint.max_id,
					projectHeads: opts.previousCheckpoint.project_heads,
				}
			: undefined,
	);
	if (!verified.ok) {
		throw new Error(`refusing to checkpoint tampered ledger: ${verified.reason}`);
	}
	if (verified.headId === null || !verified.headHash) {
		throw new Error("cannot create checkpoint on empty pulse.events table");
	}

	const mergedHeads: Record<string, ProjectChainHead> = {
		...(opts.previousCheckpoint?.project_head_records ?? {}),
		...verified.projectHeads,
	};

	const unsigned: Omit<SignedCheckpoint, "signature"> = {
		version: 2,
		schema: opts.pulse.schema,
		max_id: verified.headId,
		event_hash: verified.headHash,
		ts: new Date().toISOString(),
		project_heads: mergedHeads,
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
			...(cp.project_heads ? { project_heads: cp.project_heads } : {}),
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
		if (latest.project_heads) {
			for (const [proj, expected] of Object.entries(latest.project_heads)) {
				const liveHead = live.projectHeads[proj];
				if (!liveHead || liveHead.max_id < expected.max_id) {
					return {
						ok: false,
						checkpointsChecked: lines.length,
						latestCheckpoint: latest,
						reason: `project chain '${proj}' truncated or deleted (${liveHead?.max_id ?? 0} < checkpoint ${expected.max_id})`,
					};
				}
				if (liveHead.max_id === expected.max_id && liveHead.event_hash !== expected.event_hash) {
					return {
						ok: false,
						checkpointsChecked: lines.length,
						latestCheckpoint: latest,
						reason: `project chain '${proj}' head hash diverges from signed WORM checkpoint`,
					};
				}
			}
		}
	}

	return { ok: true, checkpointsChecked: lines.length, latestCheckpoint: latest, reason: null };
}
