import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionCostUsd } from "../../src/engine/phase-session.mjs";
import { invocationResult } from "../../src/engine/process.mjs";
import { runContract } from "../../src/engine/scheduler.mjs";
import { normalizeProviderResult } from "../../src/harnesses/index.mjs";
import { fakeCodex, fixture, packet, writeContract } from "../helpers.mjs";
import { nodeState } from "../runner-helpers.mjs";

// Claude Code reports a resumed session's running total, so a judge asked twice
// in one session was billed for its first call twice. Measured 2026-12-15: 59
// of 59 resumed judges.

/** @param {number} total @param {string} [session] */
function stream(total, session = "s") {
  return JSON.stringify({ type: "result", subtype: "success", result: "ok", session_id: session, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: total });
}

test("a resumed Claude session is charged only what this invocation added", () => {
  const prior = { priorSessionCostUsd: 0.5 };
  assert.equal(normalizeProviderResult("claude", stream(0.75), 0, null, prior).costUsd, 0.25);
  assert.equal(normalizeProviderResult("claude", stream(0.75), 0, null).costUsd, 0.75, "a fresh session owes all of it");
  assert.equal(normalizeProviderResult("claude", stream(0), 0, null, prior).costUsd, 0, "a refused resume reports zero, never a credit");

  const stdoutPath = join(mkdtempSync(join(tmpdir(), "runner-session-cost-")), "out.jsonl");
  writeFileSync(stdoutPath, `${stream(0.75)}\n`);
  assert.equal(invocationResult({ stdoutPath, ...prior }, { harness: "claude", model: "m" })?.costUsd, 0.25, "recovery reads the same charge");

  const jsonl = JSON.stringify({ schemaVersion: 1, type: "run.completed", result: "ok", continuationId: "s", usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0 }, costUsd: 0.75 });
  assert.equal(normalizeProviderResult("exec-jsonl", jsonl, 0, null, prior).costUsd, 0.75, "a harness that bills per call is left alone");
});

test("a session's running total survives an unpriced call and a new session id", () => {
  /** @param {Record<string, unknown>[]} invocations */
  const spent = (invocations, id = "s") => sessionCostUsd(
    /** @type {any} */ ({ nodes: [{ id: "build" }] }), /** @type {any} */ ({ id: "build", invocations }), "/nowhere", id,
  );
  assert.equal(spent([{ continuationId: "s", costUsd: 0.5 }, { continuationId: "other", costUsd: 9 }]), 0.5);
  assert.equal(spent([{ continuationId: "s", costUsd: 0.5 }, { continuationId: "s", costUsd: null, priorSessionCostUsd: 0.5 }]), 0.5);
  assert.equal(spent([{ continuationId: "s", costUsd: 0.5 }, { continuationId: "t", costUsd: 0.25, priorSessionCostUsd: 0.5 }], "t"), 0.75);
});

test("a judge asked twice in one session adds up to the session's bill", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-session-cost-run-"));
  const executable = join(directory, "fake-claude.mjs");
  const verdict = { verdict: "pass", maxSeverity: "none", summary: "holds", findings: [] };
  writeFileSync(executable, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("fake-claude 1.0.0"); process.exit(0); }
const resumed = args.includes("--resume");
const result = resumed ? ${JSON.stringify(JSON.stringify(verdict))} : "no verdict here";
console.log(JSON.stringify({ type: "result", subtype: "success", result, session_id: "judge", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: resumed ? 0.75 : 0.5 }));
`);
  chmodSync(executable, 0o755);
  const result = await runContract(writeContract(directory, fixture({
    id: "session-cost-run",
    pollIntervalMs: 10,
    runtimeDefaults: { worker: "worker", judge: "judge" },
    runtimes: { worker: { harness: "codex", model: "a", executable: fakeCodex(directory, "pass") }, judge: { harness: "claude", model: "b", executable } },
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), definitionOfDone: [{ id: "works", text: "It works", judgment: true }], gate: { review: "advisory" } }],
  })));
  const state = nodeState(result);
  assert.equal(state.status, "done", state.error?.message);
  const judges = (state.invocations ?? []).filter((invocation) => invocation.role === "judge");
  assert.deepEqual(judges.map((invocation) => invocation.costUsd), [0.5, 0.25]);
  const ledger = readFileSync(join(result.runDir, "usage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(ledger.filter((record) => record.role === "judge").map((record) => record.costUsd), [0.5, 0.25]);
});
