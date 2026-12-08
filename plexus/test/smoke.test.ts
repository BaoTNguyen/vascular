import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeHeartdReply, PLEXUS_RPC_VERSION } from "../src/index.ts";

test("plexus validates heartd-rpc replies via @vascular/contracts", () => {
	const ok = decodeHeartdReply(
		JSON.stringify({ v: PLEXUS_RPC_VERSION, op: "ok", run_id: "run-1", status: "running" }),
	);
	assert.equal(ok.op, "ok");
	assert.equal(ok.run_id, "run-1");

	assert.throws(() => decodeHeartdReply(JSON.stringify({ v: 1, op: "ok", extra_bad: true })));
});
