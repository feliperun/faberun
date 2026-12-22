/**
 * `resume --amend`: a stopped node is corrected inside its own run. The worker
 * is an exec-jsonl program that logs which runtime ran, so a test can tell work
 * that was kept from work that was paid for twice.
 */
import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumeRun } from "../../src/engine/resume.mjs";
import { runContract } from "../../src/engine/scheduler.mjs";
import { resumeOptionsOf } from "../../src/cli.mjs";
import { fixture, packet, writeContract } from "../helpers.mjs";
import { writeExecutable } from "../write-executable.mjs";

/** @param {string} script */
const command = (script) => ({ argv: [process.execPath, "-e", script] });
const HAS_WORK = command('process.exit(require("node:fs").existsSync("work.txt") ? 0 : 1)');

/**
 * @param {string} id
 * @param {Record<string, unknown>} overrides node fields
 * @param {Record<string, unknown>} [contractFields]
 */
async function stopped(id, overrides, contractFields = {}) {
  const directory = mkdtempSync(join(tmpdir(), `${id}-`));
  const outside = mkdtempSync(join(tmpdir(), `${id}-out-`));
  const log = join(outside, "workers.log");
  /** @param {string} name @param {boolean} works @param {string} [answer] a judge's reply, instead of a worker's */
  const runtime = (name, works, answer) => ({
    harness: "exec-jsonl", model: "m", vendor: answer === undefined ? "exec-jsonl-worker" : "exec-jsonl-judge",
    executable: writeExecutable(join(outside, `${name}.mjs`), `
import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv.includes("--version")) console.log("${name} 1.0.0");
else { let input = ""; process.stdin.on("data", (chunk) => { input += chunk; }); process.stdin.on("end", () => {
  const ask = input.includes("FABERUN_PREFLIGHT_OK");
  if (!ask) { appendFileSync(${JSON.stringify(log)}, "${name}\\n"); if (${works}) writeFileSync("work.txt", "x"); }
  console.log(JSON.stringify({ schemaVersion: 1, type: "run.completed", result: ask ? "FABERUN_PREFLIGHT_OK" : ${JSON.stringify(answer ?? null)} ?? JSON.stringify({ status: "done", summary: "ok", verification: [], artifacts: [], missingContext: [] }), continuationId: null, usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 1 }, costUsd: null }));
}); }
`),
  });
  const outcome = await runContract(writeContract(directory, fixture({
    id,
    pollIntervalMs: 20,
    runtimeDefaults: { worker: "first", judge: "first" },
    runtimes: { first: runtime("first", !contractFields.idle), asking: runtime("asking", false, JSON.stringify({ status: "blocked_context", summary: "missing", verification: [], artifacts: [], missingContext: ["extra.txt"] })), mute: runtime("mute", false, "no verdict") },
    nodes: [
      { id: "build", type: "backend", gate: { enabled: false, maxRevisions: 0 }, ...overrides },
      { id: "after", type: "backend", dependsOn: ["build"], gate: { enabled: false, maxRevisions: 0 }, taskPacket: packet({ writeFiles: ["work.txt"], verification: [command("process.exit(1)")] }) },
    ],
  })));
  const amendment = join(outside, "amendment.json");
  return {
    runDir: outcome.runDir,
    states: outcome.states,
    second: runtime("second", true),
    judge: runtime("judge", false, JSON.stringify({ verdict: "pass", maxSeverity: "none", summary: "ok", findings: [] })),
    workers: () => readFileSync(log, "utf8").trim().split("\n"),
    /** @param {string} node @param {unknown} patch */
    amend: (node, patch) => {
      writeFileSync(amendment, JSON.stringify(patch));
      return resumeRun(outcome.runDir, { amend: { node, path: amendment } });
    },
  };
}

test("a wrong command is replaced and the work that was already right is verified, not redone", async () => {
  const run = await stopped("amend-command", { taskPacket: packet({ writeFiles: ["work.txt"], verification: [command("process.exit(1)")] }) });
  assert.equal(run.states.get("build")?.status, "failed");

  const fixed = await run.amend("build", { verification: [HAS_WORK] });
  assert.equal(fixed.states.get("build")?.status, "done");
  assert.equal(fixed.states.get("build")?.attempt, 1);
  assert.deepEqual(run.workers(), ["first", "first"], "one worker per node: nobody redid `build`");
  assert.equal(fixed.states.get("after")?.status, "failed", "the node behind it ran and met its own wrong command");
  const [record] = readFileSync(join(run.runDir, "amendments.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(record.stoppedBy, "verification_failed");
  assert.deepEqual(record.before.verification[0].argv, command("process.exit(1)").argv);

  // The next resume compares the run with the packets as amended.
  const closed = await run.amend("after", { verification: [HAS_WORK] });
  assert.equal(closed.ok, true);
  assert.deepEqual(run.workers(), ["first", "first"]);
});

test("a red command that is still red stops the node again without a worker", async () => {
  const run = await stopped("amend-still-red", { taskPacket: packet({ writeFiles: ["work.txt"], verification: [command("process.exit(1)")] }) });
  const again = await run.amend("build", { verification: [command("process.exit(2)")] });
  assert.equal(again.states.get("build")?.error?.code, "verification_failed");
  assert.deepEqual(run.workers(), ["first"]);
});

test("a new worker is declared and takes the node over", async () => {
  const run = await stopped("amend-worker", { taskPacket: packet({ writeFiles: ["work.txt"], verification: [HAS_WORK] }) }, { idle: true });
  assert.equal(run.states.get("build")?.status, "failed");
  const moved = await run.amend("build", { worker: "second", runtimes: { second: run.second } });
  assert.equal(moved.states.get("build")?.status, "done");
  assert.deepEqual(run.workers().slice(0, 2), ["first", "second"]);
});

test("a node that lacked context gets the file and a worker, and what waited for it runs", async () => {
  const run = await stopped("amend-scope", { runtime: "asking", taskPacket: packet({ writeFiles: ["work.txt"], verification: [HAS_WORK] }) });
  assert.equal(run.states.get("build")?.error?.code, "context_missing");
  assert.equal(run.states.get("after")?.status, "blocked");
  const widened = await run.amend("build", { readFiles: ["contract.json", "README.md"], worker: "first" });
  assert.equal(widened.states.get("build")?.status, "done");
  assert.deepEqual(run.workers(), ["asking", "first", "first"]);
  assert.equal(widened.states.get("after")?.error?.code, "verification_failed", "the dependent left its block and ran");
});

test("a new judge reviews the work that is already there", async () => {
  const run = await stopped("amend-judge", {
    taskPacket: packet({ writeFiles: ["work.txt"], verification: [HAS_WORK] }),
    definitionOfDone: [{ id: "right", text: "The work is right", judgment: true }],
    gate: { runtime: "mute", review: "blocking", failOn: ["major", "critical"], maxRevisions: 0 },
  });
  assert.equal(run.states.get("build")?.error?.code, "judge_unavailable");
  const asked = run.workers();
  const judged = await run.amend("build", { judge: "judge", runtimes: { judge: run.judge } });
  assert.equal(judged.states.get("build")?.status, "done");
  assert.deepEqual(run.workers().slice(asked.length), ["judge", "first"], "the judge, then the next node's worker");
});

test("an amendment that does not hold is refused with the contract as it was", async () => {
  const run = await stopped("amend-refused", { taskPacket: packet({ writeFiles: ["work.txt"], verification: [HAS_WORK] }) });
  const before = readFileSync(join(run.runDir, "contract.json"), "utf8");
  await assert.rejects(run.amend("build", { verification: [HAS_WORK] }), /build is done/u);
  await assert.rejects(run.amend("after", { objective: "Something else" }), /unexpected field objective/u);
  await assert.rejects(run.amend("after", {}), /changes nothing/u);
  await assert.rejects(run.amend("after", { worker: "nobody" }), /unknown runtime/u);
  await assert.rejects(run.amend("after", { runtimes: { first: run.second } }), /already declared/u);
  await assert.rejects(run.amend("after", { readFiles: ["absent.txt"] }), /absent\.txt/u);
  assert.equal(readFileSync(join(run.runDir, "contract.json"), "utf8"), before);
  assert.deepEqual(resumeOptionsOf({ amend: "after=fix.json" }).amend, { node: "after", path: "fix.json" });
});
