/**
 * `faberun check`: a live worker asks the controller to run its verification,
 * reads the answer in the same session, and a green answer over the files it
 * reports is the attempt's verification.
 *
 * The worker is an exec-jsonl program that runs the real CLI, so both halves
 * and the mailbox between them are exercised. The verification command appends
 * the directory it ran in to a log outside the repository, which is how each
 * pass is counted and told apart.
 */
import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runContract } from "../../src/engine/scheduler.mjs";
import { checkCommand } from "../../src/cli/check.mjs";
import { worktreeRoot } from "../../src/run/paths.mjs";
import { SPAWN_WAIT_FACTOR, fixture, packet, writeContract } from "../helpers.mjs";
import { writeExecutable } from "../write-executable.mjs";

const CLI = fileURLToPath(new URL("../../bin/faberun.mjs", import.meta.url));

/**
 * @param {string} id
 * @param {string} body what the worker does, with `write(text)` and `check(...args)` in scope
 * @param {{sleepMs?: number, stallTimeoutSec?: number}} [options]
 */
async function drive(id, body, { sleepMs = 0, stallTimeoutSec } = {}) {
  const directory = mkdtempSync(join(tmpdir(), `${id}-`));
  const outside = mkdtempSync(join(tmpdir(), `${id}-out-`));
  const answers = join(outside, "answers.jsonl");
  const passes = join(outside, "passes.log");
  const executable = writeExecutable(join(outside, "worker.mjs"), `
import { appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const write = (text) => writeFileSync("work.txt", text);
const check = (...args) => {
  const run = spawnSync(process.execPath, [${JSON.stringify(CLI)}, "check", ...args], { encoding: "utf8" });
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ code: run.status, text: run.stdout + run.stderr }) + "\\n");
  return run.status;
};
if (process.argv.includes("--version")) console.log("worker 1.0.0");
else { let input = ""; process.stdin.on("data", (chunk) => { input += chunk; }); process.stdin.on("end", () => {
  if (!input.includes("FABERUN_PREFLIGHT_OK")) {
    appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ offered: /faberun\\.mjs' check/u.test(input) }) + "\\n");
    ${body}
  }
  console.log(JSON.stringify({ schemaVersion: 1, type: "run.completed", result: input.includes("FABERUN_PREFLIGHT_OK") ? "FABERUN_PREFLIGHT_OK" : JSON.stringify({ status: "done", summary: "ok", verification: [], artifacts: [], missingContext: [] }), continuationId: null, usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 1 }, costUsd: null }));
}); }
`);
  // Red until work.txt says "right"; leaves a file behind, as a suite may.
  const command = `const fs = require("node:fs"); fs.appendFileSync(process.argv[1], process.cwd() + "\\n"); fs.writeFileSync("leftover.tmp", "x");
setTimeout(() => { const text = fs.existsSync("work.txt") ? fs.readFileSync("work.txt", "utf8") : ""; if (!text.includes("right")) { console.error("Error: work.txt says " + text); process.exit(1); } }, ${sleepMs});`;
  const outcome = await runContract(writeContract(directory, fixture({
    id,
    pollIntervalMs: 25,
    runtimeDefaults: { worker: "jsonl", judge: "jsonl" },
    runtimes: { jsonl: { harness: "exec-jsonl", model: "m", vendor: "exec-jsonl-worker", executable, ...(stallTimeoutSec ? { stallTimeoutSec } : {}) } },
    nodes: [{
      id: "build",
      type: "backend",
      taskPacket: packet({ writeFiles: ["work.txt"], verification: [{ argv: [process.execPath, "-e", command, passes] }] }),
      gate: { enabled: false, maxRevisions: 0 },
    }],
  })));
  const [prompt, ...replies] = readFileSync(answers, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return {
    outcome,
    state: /** @type {import("../../src/contract/index.mjs").NodeSnapshot} */ (outcome.states.get("build")),
    offered: prompt.offered,
    replies,
    ran: readFileSync(passes, "utf8").trim().split("\n").map((path) => basename(path)),
  };
}

test("a worker reads its red command, fixes it in the same session, and the green check is the attempt's verification", async () => {
  const { outcome, state, offered, replies, ran } = await drive("check-fix", 'write("wrong"); if (check() === 1) { write("right"); check(); }');
  assert.equal(offered, true, "the prompt names the command");
  assert.deepEqual(replies.map((reply) => reply.code), [1, 0]);
  assert.match(replies[0].text, /Failing verification:[\s\S]*work\.txt says wrong/u);
  assert.match(replies[1].text, /Every verification command passed/u);
  assert.equal(outcome.ok, true);
  assert.equal(state.attempt, 1, "one session, no second attempt");
  assert.deepEqual(ran, [".check-build", ".check-build", ".candidate"], "the attempt's own pass did not run again");
  assert.equal(state.verification?.passed, true);
  assert.equal(state.verificationArtifacts, undefined, "what the suite left behind never reached the worker's tree");
  assert.equal(existsSync(join(worktreeRoot(outcome.runDir, basename(outcome.runDir)), ".check-build")), false);
});

test("an edit after the green check is verified again", async () => {
  const { outcome, ran } = await drive("check-edit", 'write("right"); check(); write("right again");');
  assert.equal(outcome.ok, true);
  assert.deepEqual(ran, [".check-build", "build.1", ".candidate"]);
});

test("a worker that stops waiting and reports has its running check waited for, not started over", async () => {
  const { outcome, replies, ran } = await drive("check-abandoned", 'write("right"); check("--wait", "0.2");', { sleepMs: 2_000 });
  assert.equal(replies[0].code, 3);
  assert.match(replies[0].text, /still running/u);
  assert.equal(outcome.ok, true);
  assert.deepEqual(ran, [".check-build", ".candidate"]);
});

test("the stall clock does not run while the controller checks", async () => {
  const stallTimeoutSec = 3 * SPAWN_WAIT_FACTOR;
  const { outcome, state } = await drive("check-stall", 'write("right"); check();', { sleepMs: (stallTimeoutSec + 2) * 1_000, stallTimeoutSec });
  assert.equal(state.error, null);
  assert.equal(outcome.ok, true);
  assert.equal(state.attempt, 1);
});

test("check refuses outside a worker attempt", async () => {
  await assert.rejects(checkCommand({}, {}), /inside a worker attempt/u);
  await assert.rejects(checkCommand({ wait: "soon" }, { FABERUN_CHECK_DIR: dirname(CLI) }), /--wait/u);
});
