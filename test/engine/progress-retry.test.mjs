import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTRACT_VERSION, PROTOCOL_SCHEMA_VERSION, validateContract } from "../../src/contract/index.mjs";
import { failedTestNames, madeProgress } from "../../src/engine/progress-retry.mjs";
import { verificationFailureVerdict } from "../../src/engine/judge-gate.mjs";
import { applyRejection } from "../../src/engine/settle.mjs";
import { runDirectory } from "../../src/run/paths.mjs";
import { fixture, packet, writeContract } from "../helpers.mjs";

/**
 * A node that converges -- each attempt fixes the last failure and finds a
 * new one -- earns one attempt past `maxRevisions`; a node that fails the same
 * way again, or has already spent its bonus, stops.
 */

const NOW = "2026-12-19T00:00:00.000Z";
const CARGO = ["cargo", "test", "-p", "core"];

/** @param {string} name */
function cargoRed(name) {
  return { argv: CARGO, passed: false, attempts: [{ exitCode: 101, stdout: `running 3 tests\ntest ${name} ... FAILED\n\ntest result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n`, stderr: "" }] };
}

/** @param {ReturnType<typeof cargoRed>} command */
function verdictFor(command) {
  return verificationFailureVerdict({ sharedVerification: [] }, { scope: null, verification: { commands: [command] } });
}

test("the red command's evidence names its failing tests across cargo, node and go output", () => {
  assert.deepEqual(failedTestNames("test store::snapshots ... FAILED\ntest store::other ... ok\n"), ["store::snapshots"]);
  assert.deepEqual(failedTestNames("✖ rejects a bad path (12.5ms)\nnot ok 4 - keeps the lock\n"), ["rejects a bad path", "keeps the lock"]);
  assert.deepEqual(failedTestNames("--- FAIL: TestParse (0.00s)\n"), ["TestParse"]);
  assert.match(verdictFor(cargoRed("store::snapshots")).findings[0].evidence, /exit=101 · failed tests: store::snapshots$/u);
});

test("progress means every earlier failure is gone and a different one remains", () => {
  const first = verdictFor(cargoRed("store::snapshots"));
  assert.equal(madeProgress(first, verdictFor(cargoRed("store::ordering"))), true);
  assert.equal(madeProgress(first, verdictFor(cargoRed("store::snapshots"))), false, "the same test failing again is no progress");
  assert.equal(madeProgress(null, first), false, "a first failure has nothing to improve on");
  const unnamed = verificationFailureVerdict({ sharedVerification: [] }, { scope: null, verification: { commands: [{ argv: CARGO, passed: false, attempts: [{ exitCode: 1, stdout: "", stderr: "" }] }] } });
  assert.equal(madeProgress(unnamed, unnamed), false, "a command that fails again without naming tests is no progress");
});

test("a converging node earns exactly one attempt past maxRevisions", () => {
  const directory = mkdtempSync(join(tmpdir(), "progress-retry-"));
  const contractPath = writeContract(directory, fixture({
    id: "progress-retry-run",
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: { review: "blocking", failOn: ["major", "critical"], maxRevisions: 1 } }],
  }));
  const contract = validateContract(JSON.parse(readFileSync(contractPath, "utf8")), contractPath);
  const node = contract.nodes[0];
  const runDir = runDirectory(directory, "progress-retry-run");
  mkdirSync(join(runDir, "nodes"), { recursive: true });
  const state = /** @type {import("../../src/contract/index.mjs").NodeSnapshot} */ ({
    schemaVersion: PROTOCOL_SCHEMA_VERSION, contractVersion: CONTRACT_VERSION, id: node.id, type: node.type,
    sourceIdentity: node.sourceIdentity, packetHash: node.packetHash, status: "running", phase: "worker",
    attempt: 1, revisions: 0, judgeFailures: 0, runtime: null, blockedBy: [], startedAt: NOW, updatedAt: NOW,
    result: null, gate: null, error: null, usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 },
    routing: null, progress: null, worktree: null, invocations: [], executionOverrides: [], verification: null,
    scope: null, scopeFindings: null,
  });
  const states = new Map([[node.id, state]]);
  /** @param {string} name */
  const reject = (name) => {
    state.status = "running";
    applyRejection(contract, node, state, runDir, null, /** @type {any} */ (null), states, contractPath, verdictFor(cargoRed(name)), { code: "verification_failed", label: "verification" });
  };
  reject("store::snapshots");
  assert.equal(state.status, "pending", "the budgeted revision");
  reject("store::ordering");
  assert.equal(state.status, "pending", "the last attempt fixed the first failure, so it earns one more");
  assert.equal(state.revisions, 2);
  const events = readFileSync(join(runDir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.type === "node.progress_retry").length, 1);
  reject("store::receipts");
  assert.equal(state.status, "exhausted", "the bonus is spent once; a node that keeps trading failures still stops");
});
