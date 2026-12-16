import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgePrompt, judgeSchema, parseJudge, retryPrompt } from "../../src/engine/prompts.mjs";
import { runContract } from "../../src/engine/scheduler.mjs";
import { uncitedRejection } from "../../src/engine/judge-gate.mjs";
import { renderFindings } from "../../src/report/render.mjs";
import { fixture, packet, writeContract } from "../helpers.mjs";
import { nodeState } from "../runner-helpers.mjs";

// A judge that approves and still has something to say. Measured 2026-12 over
// three campaigns: half of the judge invocations that bought no verdict were a
// `pass` with a minor note beside it, thrown away as inconsistent and asked again.

/** @typedef {import("../../src/engine/prompts.mjs").JudgeNode} JudgeNode */

const definitionOfDone = /** @type {JudgeNode["definitionOfDone"]} */ ([{ id: "works", text: "It works", judgment: true }]);
const BLOCKING = { review: "blocking", failOn: ["major", "critical"], maxRevisions: 0 };

/** @param {"minor"|"major"|"critical"} severity @param {Record<string, unknown>} [finding] */
function passWith(severity, finding = {}) {
  return { verdict: "pass", maxSeverity: severity, summary: "holds", findings: [{ severity, description: "a stale comment", evidence: "a.mjs:3", ...finding }] };
}

/**
 * Run one node whose judge answers `verdicts` in order, repeating the last.
 *
 * @param {string} id
 * @param {unknown[]} verdicts
 * @param {Record<string, unknown>} [gate]
 */
async function judged(id, verdicts, gate = BLOCKING) {
  const directory = mkdtempSync(join(tmpdir(), `runner-${id}-`));
  const log = join(mkdtempSync(join(tmpdir(), `runner-${id}-out-`)), "prompts.jsonl");
  const executable = join(directory, "provider.mjs");
  writeFileSync(executable, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("provider 1.0.0"); process.exit(0); }
const request = JSON.parse(readFileSync(0, "utf8"));
const verdicts = ${JSON.stringify(verdicts)};
let result = { status: "done", summary: "worker complete", verification: [], artifacts: [], missingContext: [] };
if (request.prompt.startsWith("Review node")) {
  const asked = existsSync(${JSON.stringify(log)}) ? readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length : 0;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(request.prompt) + "\\n");
  result = verdicts[Math.min(asked, verdicts.length - 1)];
}
console.log(JSON.stringify({ schemaVersion: 1, type: "run.started", continuationId: "c" }));
console.log(JSON.stringify({ schemaVersion: 1, type: "run.completed", result: JSON.stringify(result), continuationId: "c", usage: { inputTokens: 2, outputTokens: 1, cacheReadInputTokens: 0 } }));
`);
  chmodSync(executable, 0o755);
  const result = await runContract(writeContract(directory, fixture({
    id,
    pollIntervalMs: 10,
    runtimeDefaults: { worker: "worker", judge: "judge" },
    runtimes: {
      worker: { harness: "exec-jsonl", model: "fake", vendor: "vendor-a", executable },
      judge: { harness: "exec-jsonl", model: "fake", vendor: "vendor-b", executable },
    },
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), definitionOfDone, gate }],
  })));
  return { result, state: nodeState(result), prompts: readFileSync(log, "utf8").trim().split("\n").map((line) => /** @type {string} */ (JSON.parse(line))) };
}

test("a pass may carry findings the gate does not fail on, and nothing else is loosened", () => {
  assert.deepEqual(parseJudge(JSON.stringify(passWith("minor")), BLOCKING), passWith("minor"));
  assert.equal(parseJudge(JSON.stringify(passWith("critical")), { review: "advisory", failOn: ["critical"] }).verdict, "pass", "an advisory gate fails on nothing");
  assert.throws(() => parseJudge(JSON.stringify(passWith("major")), BLOCKING), /passed the node with a finding this gate fails on/u);
  assert.throws(() => parseJudge(JSON.stringify({ ...passWith("minor"), maxSeverity: "none" }), BLOCKING), /maxSeverity does not match/u);
  assert.throws(() => parseJudge(JSON.stringify({ verdict: "fail", maxSeverity: "none", summary: "s", findings: [] }), BLOCKING), /inconsistent/u);
});

test("a pass with a minor finding settles on the first answer and keeps the finding readable", async () => {
  const { result, state, prompts } = await judged("judge-pass-note", [passWith("minor")]);
  assert.equal(state.status, "done", state.error?.message);
  assert.equal(prompts.length, 1, "no second judge call");
  assert.equal(state.gate?.verdict, "pass");
  assert.equal(state.gate?.findings.length, 1);
  assert.match(renderFindings(result.runDir), /a stale comment/u);
});

test("a pass that reports a blocking finding is asked to settle the contradiction", async () => {
  const { state, prompts } = await judged("judge-pass-contradiction", [passWith("major"), passWith("minor")]);
  assert.equal(state.status, "done", state.error?.message);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /passed the node and reported a finding at a severity this gate fails on/u);
  assert.equal(state.gate?.maxSeverity, "minor");

  const stubborn = await judged("judge-pass-stubborn", [passWith("major")]);
  assert.equal(stubborn.state.status, "blocked", "a blocking gate never passes a major finding on the judge's word");
  assert.equal(stubborn.state.error?.code, "judge_unavailable");
});

test("an advisory pass with findings is announced like an advisory fail", async () => {
  const { result, state } = await judged("judge-pass-advisory", [passWith("major")], { review: "advisory" });
  assert.equal(state.status, "done", state.error?.message);
  assert.match(readFileSync(join(result.runDir, "events.jsonl"), "utf8"), /"type":"gate\.advisory"/u);
  assert.match(readFileSync(join(result.runDir, "STATUS.md"), "utf8"), /advisory: 1 finding/u);
});

test("the judge prompt states which severities its gate fails on", () => {
  const node = /** @type {JudgeNode} */ (/** @type {unknown} */ ({ id: "build", taskPacket: packet(), definitionOfDone }));
  assert.match(judgePrompt({ ...node, gate: /** @type {JudgeNode["gate"]} */ (BLOCKING) }, "done"), /This gate fails on: major, critical\./u);
  assert.match(judgePrompt({ ...node, gate: { enabled: true, review: "advisory", failOn: ["critical"] } }, "done"), /This gate is advisory and fails on no severity\./u);
});

test("a finding names its item in a field, and prose that cites the id still counts", () => {
  const item = judgeSchema({ definitionOfDone: [...definitionOfDone, { id: "proven", text: "t", proof: { kind: "path", ref: "a.mjs" } }] }).properties.findings.items;
  assert.deepEqual(item.properties.item.enum, ["works", "none"], "only the judgment items are the judge's to name");
  assert.deepEqual(item.required.slice().sort(), Object.keys(item.properties).sort(), "OpenAI structured output rejects an optional property");

  /** @param {Record<string, unknown>} finding */
  const fail = (finding) => parseJudge(JSON.stringify({ ...passWith("major", finding), verdict: "fail" }), BLOCKING);
  assert.equal(fail({ item: "works" }).findings[0].item, "works");
  assert.equal(fail({ item: " [works] " }).findings[0].item, "works", "the checklist prints ids in brackets and judges copy them");
  assert.equal("item" in fail({ item: "none" }).findings[0], false);
  assert.throws(() => fail({ item: "w".repeat(257) }), /judge finding exceeds limits/u);

  assert.equal(uncitedRejection(fail({ item: "works" }), { definitionOfDone }), false);
  assert.equal(uncitedRejection(fail({ description: "[works] does not hold" }), { definitionOfDone }), false, "a harness without a schema sends no item");
  assert.equal(uncitedRejection(fail({ item: "none" }), { definitionOfDone }), true);
  assert.equal(uncitedRejection(fail({ item: "another" }), { definitionOfDone }), true, "an id the node does not declare is no citation");

  const node = /** @type {Parameters<typeof retryPrompt>[0]} */ ({ prompt: "Do it." });
  assert.match(retryPrompt(node, fail({ item: "works" })), /\[major\] \[works\] a stale comment/u, "the revision worker reads which item failed");
});

test("a rejection that names its item only in the field spends no second judge call", async () => {
  const { result, state, prompts } = await judged("judge-item-field", [{ ...passWith("major", { item: "works" }), verdict: "fail" }]);
  assert.equal(state.status, "exhausted", state.error?.message);
  assert.equal(state.error?.code, "revision_cap");
  assert.equal(prompts.length, 1);
  assert.equal(state.gate?.findings[0].item, "works");
  assert.match(readFileSync(join(result.runDir, "judge.build.schema.json"), "utf8"), /"works"/u);
  assert.match(renderFindings(result.runDir), /\[major\] \[works\] a stale comment/u);
});
