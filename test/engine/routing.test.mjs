import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runContract } from "../../src/engine/scheduler.mjs";
import { failoverEdges, nextHop, nextSynthesizedRuntime } from "../../src/engine/failover.mjs";
import { NETWORK_BACKOFF_CAP_MS, NETWORK_MAX_ATTEMPTS, backoffDelayMs, buildRouting, classifyTransition, isRepairable, isTimeoutOrStall, networkBackoffAttempts, quotaResetSchedule } from "../../src/engine/backoff.mjs";
import { recoverOrphan } from "../../src/engine/recover.mjs";
import { runtimeAssignments } from "../../src/engine/assignment.mjs";
import { recoveryExhaustionEnvelope, resumeRun } from "../../src/engine/resume.mjs";
import { validateContract } from "../../src/contract/index.mjs";
import { validateNodeSnapshot } from "../../src/contract/snapshot.mjs";
import { fakeCodex, fakeExecJsonl, fixture, packet, withFakeAgy, withFakeCodex, writeContract } from "../helpers.mjs";
import { nodeState, notifications, failoverContract, RESET_NOW, NETWORK_NOW, NETWORK_DEADLINE, halfJitter } from "../runner-helpers.mjs";
import { fixture as contractFixture, snapshot as contractSnapshot } from "../contract/helpers.mjs";
import { preflightContract } from "../../src/engine/live-preflight.mjs";
import { runsRoot } from "../../src/run/paths.mjs";

// Routing: which runtime a role resolves to, and the backoff around it.
// Exhaustion and the failover edge are in failover.test.mjs.

test("preflight probes every routed worker and judge runtime", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-preflight-"));
  const path = writeContract(directory, fixture({
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: { failOn: ["critical"] } }],
  }));
  const checks = await withFakeCodex(directory, "pass", () => preflightContract(path));
  assert.deepEqual(checks.map((check) => check.id).sort(), ["luna", "sol"]);
  assert.ok(checks.every((check) => check.ok), JSON.stringify(checks));
});

test("preflight runs an agy runtime through its native stream protocol", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-preflight-agy-"));
  const path = writeContract(directory, fixture({
    runtimeDefaults: { worker: "agy", judge: "sol" },
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: false }],
  }));
  const checks = await withFakeAgy(directory, () => preflightContract(path));
  assert.deepEqual(checks.map((check) => check.id), ["agy"]);
  assert.equal(checks[0].ok, true, checks[0].detail ?? undefined);
});

test("preflight reports a missing credential by variable name only", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-preflight-key-"));
  const path = writeContract(directory, fixture({
    nodes: [{ id: "build", type: "mechanic", taskPacket: packet(), runtime: "flash", gate: false }],
  }));
  const previous = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const checks = await withFakeCodex(directory, "pass", () => preflightContract(path));
    assert.deepEqual(checks.map((check) => check.id), ["flash"]);
    assert.equal(checks[0].ok, false);
    assert.equal(checks[0].harness, "codex");
    // The fixture is spawned by the file this host can run: the module on
    // POSIX, the `.cmd` beside it on Windows — the shape npm installs a Node
    // CLI as, and what `writeExecutable` hands back there.
    assert.match(checks[0].executable, /fake-codex-pass\.(?:mjs|cmd)$/u);
    assert.equal(checks[0].model, "deepseek-v4-flash");
    assert.equal(checks[0].version, "fake-codex 1.0.0");
    assert.match(checks[0].detail ?? "", /missing environment variable DEEPSEEK_API_KEY/u);
  } finally {
    if (previous !== undefined) process.env.DEEPSEEK_API_KEY = previous;
  }
});

test("preflight fails a runtime the provider rejects", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-preflight-fail-"));
  const path = writeContract(directory, fixture());
  const checks = await withFakeCodex(directory, "version-fail", () => preflightContract(path));
  assert.equal(checks[0].ok, false);
  assert.match(checks[0].detail ?? "", /deliberate failure/u);
});

test("preflight preserves conflicting runtime and node capability requirements", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-preflight-capabilities-"));
  const path = writeContract(directory, fixture({
    runtimeDefaults: {},
    runtimes: {
      luna: { harness: "codex", model: "gpt-5.6-luna", executable: "/nonexistent/codex", requiredCapabilities: { sandbox: true } },
      sol: { harness: "codex", model: "gpt-5.6-sol", executable: "/nonexistent/codex" },
    },
    nodes: [{
      id: "build",
      type: "backend",
      taskPacket: packet(),
      requiredCapabilities: { sandbox: false },
      gate: false,
    }],
  }));
  const checks = await withFakeCodex(directory, "pass", () => preflightContract(path));
  // With no declared rules the worker's synthesized chain reaches sol as well,
  // so both runtimes are capability-checked against the node's demand before
  // anything spends — and the codex sandbox conflicts with sandbox=false on both.
  assert.deepEqual(checks.map((check) => check.ok), [false, false]);
  assert.match(checks[0].detail ?? "", /requirement 2: sandbox=false/u);
});

test("live preflight proves generation, redacts failures, and static mode stays mutation-free", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-live-preflight-"));
  const executable = fakeExecJsonl(directory, "secret");
  const path = join(directory, "contract.json");
  writeFileSync(path, `${JSON.stringify(fixture({
    runtimeDefaults: { worker: "jsonl", judge: "jsonl" },
    runtimes: { jsonl: { harness: "exec-jsonl", model: "fake", vendor: "exec-jsonl-worker", executable } },
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: false }],
  }), null, 2)}\n`);
  const previous = process.env.FABERUN_TEST_LIVE_SECRET;
  process.env.FABERUN_TEST_LIVE_SECRET = "preflight-secret-value";
  try {
    const checks = await preflightContract(path);
    assert.equal(checks.length, 1);
    assert.equal(checks[0].version, "fake-jsonl 1.0.0");
    assert.equal(checks[0].liveStatus, "failed");
    assert.equal(checks[0].ok, false);
    assert.match(checks[0].detail ?? "", /402/u);
    assert.doesNotMatch(checks[0].detail ?? "", /preflight-secret-value/u);
    assert.equal(existsSync(runsRoot(directory)), false);

    const staticExecutable = fakeExecJsonl(directory, "pass");
    const staticPath = join(directory, "static-contract.json");
    writeFileSync(staticPath, `${JSON.stringify(fixture({
      runtimeDefaults: { worker: "jsonl", judge: "jsonl" },
      runtimes: { jsonl: { harness: "exec-jsonl", model: "fake", vendor: "exec-jsonl-worker", executable: staticExecutable } },
      nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: false }],
    }), null, 2)}\n`);
    const staticChecks = await preflightContract(staticPath, { static: true });
    assert.equal(staticChecks[0].ok, true);
    assert.equal(staticChecks[0].live, undefined);
    assert.equal(existsSync(runsRoot(directory)), false);
  } finally {
    if (previous === undefined) delete process.env.FABERUN_TEST_LIVE_SECRET;
    else process.env.FABERUN_TEST_LIVE_SECRET = previous;
  }
});

test("live preflight providers never receive the controller-only notification transport", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-live-preflight-notify-env-"));
  const marker = join(directory, "preflight-env.json");
  const provider = join(directory, "preflight-provider.mjs");
  writeFileSync(provider, `#!${process.execPath}
import { writeFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("preflight-provider 1.0.0");
} else {
  writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
    notify: process.env.FABERUN_NOTIFY_BIN ?? null,
    ambient: process.env.FABERUN_AMBIENT ?? null,
  }));
  const result = JSON.stringify({ status: "done", summary: "ok", verification: [], artifacts: [], missingContext: [] });
  console.log(JSON.stringify({ schemaVersion: 1, type: "run.completed", result, continuationId: "fake-thread", usage: { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 1 }, costUsd: 0.01 }));
}
`);
  chmodSync(provider, 0o755);
  const path = join(directory, "contract.json");
  writeFileSync(path, `${JSON.stringify(fixture({
    runtimeDefaults: { worker: "jsonl", judge: "jsonl" },
    runtimes: { jsonl: { harness: "exec-jsonl", model: "fake", vendor: "exec-jsonl-worker", executable: provider } },
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: false }],
  }), null, 2)}\n`);
  const previousNotify = process.env.FABERUN_NOTIFY_BIN;
  const previousAmbient = process.env.FABERUN_AMBIENT;
  process.env.FABERUN_NOTIFY_BIN = provider;
  process.env.FABERUN_AMBIENT = "ambient-value";
  try {
    const checks = await preflightContract(path);
    assert.equal(checks[0].ok, true, checks[0].detail ?? undefined);
    const observed = JSON.parse(readFileSync(marker, "utf8"));
    assert.equal(observed.notify, null, "FABERUN_NOTIFY_BIN must not reach the live preflight provider");
    assert.equal(observed.ambient, "ambient-value", "ambient runtime variables must survive");
  } finally {
    if (previousNotify === undefined) delete process.env.FABERUN_NOTIFY_BIN;
    else process.env.FABERUN_NOTIFY_BIN = previousNotify;
    if (previousAmbient === undefined) delete process.env.FABERUN_AMBIENT;
    else process.env.FABERUN_AMBIENT = previousAmbient;
  }
});

test("preflight deduplicates initial runtimes and follows failover targets", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-preflight-reachable-"));
  const executable = fakeExecJsonl(directory, "pass");
  const path = join(directory, "contract.json");
  writeFileSync(path, `${JSON.stringify(fixture({
    runtimeDefaults: { worker: "primary", judge: "primary" },
    runtimes: {
      primary: { harness: "exec-jsonl", model: "primary", vendor: "primary-vendor", executable, fallback: "backup" },
      backup: { harness: "exec-jsonl", model: "backup", vendor: "backup-vendor", executable },
    },
    nodes: [
      { id: "first", type: "backend", taskPacket: packet(), gate: false },
      { id: "second", type: "backend", taskPacket: packet(), gate: false },
    ],
  }), null, 2)}\n`);
  const checks = await preflightContract(path, { static: true });
  assert.deepEqual(checks.map((check) => check.id), ["primary", "backup"]);
});

test("failoverEdges lists one declared edge per runtime, ordered by costRank", () => {
  const contract = failoverContract("runner-declared-failover-", {
    runtimes: {
      mid: { harness: "codex", model: "mid", executable: "/nonexistent/codex", costRank: 2, fallback: "dear" },
      dear: { harness: "codex", model: "dear", executable: "/nonexistent/codex", costRank: 9 },
      cheap: { harness: "codex", model: "cheap", executable: "/nonexistent/codex", costRank: 1, fallback: "dear" },
    },
  });
  assert.deepEqual(
    failoverEdges(contract),
    [
      { from: "cheap", to: "dear", source: "declared" },
      { from: "mid", to: "dear", source: "declared" },
    ],
    "edges are ordered by the declaring runtime's own costRank, cheapest first",
  );
  assert.equal(nextSynthesizedRuntime(contract, "worker", "mid"), "dear");
  assert.equal(nextSynthesizedRuntime(contract, "worker", "mid", ["dear"]), null, "a spent hop routes nowhere");
  // A declared `fallback` is a property of the runtime, not the role: a judge
  // reaches the same one-hop edge a worker would. Judge admissibility (the
  // vendor-conflict refusal) is resolved at routing time in runner.mjs, not
  // in this role-agnostic edge lookup — phase 1 removed the worker-only cut.
  assert.equal(nextSynthesizedRuntime(contract, "judge", "mid"), "dear");
});

test("an unranked runtime's declared edge sorts after every ranked runtime", () => {
  // costRank only has to be a finite non-negative number, so a contract may
  // declare one at or past any sentinel a ranked-last encoding could pick.
  const contract = failoverContract("runner-unranked-failover-", {
    runtimes: {
      mid: { harness: "codex", model: "mid", executable: "/nonexistent/codex", costRank: 2, fallback: "target" },
      unranked: { harness: "codex", model: "unranked", executable: "/nonexistent/codex", fallback: "target" },
      astronomical: { harness: "codex", model: "astronomical", executable: "/nonexistent/codex", costRank: Number.MAX_SAFE_INTEGER, fallback: "target" },
      target: { harness: "codex", model: "target", executable: "/nonexistent/codex" },
    },
  });
  assert.deepEqual(
    failoverEdges(contract).map((edge) => edge.from),
    ["mid", "astronomical", "unranked"],
    "every ranked runtime, however costly, still sorts ahead of an unranked one",
  );
});

test("a quota reset before the node deadline schedules the retry at the reset time", () => {
  const resetAt = "2026-09-04T12:00:00.000Z";
  const deadline = "2026-09-04T18:00:00.000Z";
  assert.deepEqual(quotaResetSchedule({ error: { code: "quota_exhausted", resetAt } }, deadline, RESET_NOW), { kind: "reset", at: resetAt });
  assert.deepEqual(quotaResetSchedule({ resetAt: Date.parse(resetAt) }, deadline, RESET_NOW), { kind: "reset", at: resetAt });
  assert.deepEqual(quotaResetSchedule({ resetAt }, null, RESET_NOW), { kind: "reset", at: resetAt }, "a node with no deadline can always wait");
});

test("a quota reset at or after the node deadline takes the failover edge", () => {
  const deadline = "2026-09-04T12:00:00.000Z";
  assert.deepEqual(quotaResetSchedule({ error: { resetAt: "2026-09-04T18:00:00.000Z" } }, deadline, RESET_NOW), { kind: "failover" });
  assert.deepEqual(quotaResetSchedule({ resetAt: deadline }, deadline, RESET_NOW), { kind: "failover" }, "a reset exactly at the deadline is too late");
  assert.deepEqual(quotaResetSchedule({ error: { code: "quota_exhausted" } }, deadline, RESET_NOW), { kind: "failover" }, "no announced reset always fails over");
  assert.deepEqual(quotaResetSchedule({ resetAt: "not a time" }, deadline, RESET_NOW), { kind: "failover" });
  assert.deepEqual(quotaResetSchedule(null, deadline, RESET_NOW), { kind: "failover" });
});

test("a quota reset at or before now takes the failover edge instead of hot-looping", () => {
  const deadline = "2026-09-04T18:00:00.000Z";
  // A stale reset would otherwise park the phase on a zero-length backoff and
  // re-invoke the exhausted runtime at once, forever if the provider repeats it.
  assert.deepEqual(quotaResetSchedule({ resetAt: "2026-09-04T05:00:00.000Z" }, deadline, RESET_NOW), { kind: "failover" }, "a reset already in the past buys no wait");
  assert.deepEqual(quotaResetSchedule({ error: { resetAt: new Date(RESET_NOW) } }, deadline, RESET_NOW), { kind: "failover" }, "a reset exactly at now buys no wait");
  assert.deepEqual(quotaResetSchedule({ resetAt: RESET_NOW + 1 }, deadline, RESET_NOW), { kind: "reset", at: new Date(RESET_NOW + 1).toISOString() }, "one millisecond of wait still beats a hop");
});

test("a quota reset retry spends no failover hop", () => {
  const reset = /** @type {const} */ ({ kind: "reset" });
  const failover = /** @type {const} */ ({ kind: "failover" });
  const parked = { routing: { currentOverride: { role: "worker", revision: 0, hop: 1 }, history: [{ role: "worker", revision: 0, hop: 1 }] } };
  assert.equal(nextHop({ routing: null }, "worker", 0, failover), 1, "the first real edge is hop 1");
  assert.equal(nextHop({ routing: null }, "worker", 0, reset), 0, "a reset retry off a fresh node stays at hop 0");
  assert.equal(nextHop(parked, "worker", 0, reset), 1, "waiting again never advances the budget");
  assert.equal(nextHop(parked, "worker", 0, failover), 2, "only an actual edge advances it");
  // The regression the hop cap made possible: with two runtimes the cap is 2,
  // so charging a reset retry would push the following real edge to 2 and get
  // it rejected before the second runtime was ever tried.
  assert.equal(nextHop({ routing: { currentOverride: { role: "worker", revision: 0, hop: nextHop({ routing: null }, "worker", 0, reset) } } }, "worker", 0, failover), 1);
  assert.equal(nextHop({ routing: { history: [{ role: "worker", revision: 0, hop: 3 }, { role: "judge", revision: 0, hop: 9 }] } }, "worker", 0, failover), 4, "another role's hops are not this role's budget");
  assert.equal(nextHop({ routing: { history: [{ role: "worker", revision: 0, hop: 3 }] } }, "worker", 1, failover), 1, "a new revision starts its budget over");
});

test("network backoff classifies a dropped connection but hands node-owned deadlines straight to failover", () => {
  const options = { now: NETWORK_NOW, random: halfJitter, deadline: NETWORK_DEADLINE };
  assert.deepEqual(
    classifyTransition({ status: "failed", error: { code: "provider_error", message: "socket hang up" } }, options),
    { kind: "reset", at: new Date(NETWORK_NOW + 750).toISOString(), reason: "network_backoff" },
    "a CLI that reports only prose is still classified off its message",
  );
  assert.equal(classifyTransition({ error: { code: "ECONNRESET", message: "" } }, options).reason, "network_backoff", "an error class needs no message");
  assert.equal(classifyTransition({ error: { code: "provider_error", message: "boom" } }, { ...options, exitCode: 28 }).reason, "network_backoff", "a timeout exit code is enough on its own");
  assert.deepEqual(
    classifyTransition({ error: { code: "provider_error", message: "deliberate failure" } }, { ...options, exitCode: 1 }),
    { kind: "failover", reason: "provider" },
    "a provider CLI exits 1 for everything, so exit 1 is evidence of nothing",
  );
  for (const error of [
    { code: "wall_clock_timeout", message: "worker ran longer than 30s" },
    { code: "progress_stalled", message: "allowed workspace scope made no progress" },
    { code: "stall_timeout", message: "no provider output for 30s" },
  ]) {
    assert.equal(isTimeoutOrStall(error), true, `${error.code} is the node's own deadline`);
    assert.equal(classifyTransition({ error }, options).reason, "provider", `${error.code} never buys a network wait`);
  }
  assert.equal(isTimeoutOrStall({ code: "ECONNRESET", message: "socket hang up" }), false);
  assert.equal(
    classifyTransition({ error: { code: "unexpected_write", message: "verification log mentions connection reset by peer" } }, options).reason,
    "provider",
    "a failure the run imposed on itself keeps its own settlement, whatever its message quotes",
  );
  assert.equal(
    classifyTransition({ resetAt: "2026-09-04T07:00:00.000Z", error: { code: "ECONNRESET", message: "" } }, options).reason,
    "quota_reset",
    "an announced reset instant outranks a guessed wait",
  );
});

test("network backoff windows grow exponentially, stay jittered, and cap at two minutes", () => {
  assert.equal(backoffDelayMs(0, () => 0), 500);
  assert.equal(backoffDelayMs(0, () => 1), 1_000);
  assert.equal(backoffDelayMs(1, () => 0), 1_000);
  assert.equal(backoffDelayMs(2, () => 1), 4_000);
  assert.equal(backoffDelayMs(20, () => 1), NETWORK_BACKOFF_CAP_MS, "the cap holds however far the exponent runs");
  assert.equal(backoffDelayMs(20, () => 0), NETWORK_BACKOFF_CAP_MS / 2);
  // No wait may round to zero: a zero-length backoff parks the phase and
  // re-invokes the same failing runtime in the same tick, forever.
  for (let attempt = 0; attempt < 8; attempt += 1) assert.ok(backoffDelayMs(attempt, () => 0) > 0, `attempt ${attempt} waited nothing`);
});

test("network backoff spends three attempts on the warm runtime before it takes the failover edge", () => {
  const envelope = { status: "failed", error: { code: "provider_error", message: "connection reset by peer" } };
  const options = { now: NETWORK_NOW, random: halfJitter, deadline: NETWORK_DEADLINE };
  /** @param {number} count @param {string} [errorCode] */
  const parked = (count, errorCode = "network_backoff:provider_error") => ({
    routing: {
      history: Array.from({ length: count }, () => ({ role: "worker", revision: 0, runtime: "first", nextRuntime: "first", errorCode })),
      currentOverride: null,
    },
  });
  for (let spent = 0; spent < NETWORK_MAX_ATTEMPTS; spent += 1) {
    const attempt = networkBackoffAttempts(parked(spent), "worker", 0);
    assert.equal(attempt, spent, "the attempt budget is read back off the durable node");
    assert.equal(classifyTransition(envelope, { ...options, attempt }).kind, "reset");
  }
  assert.deepEqual(classifyTransition(envelope, { ...options, attempt: NETWORK_MAX_ATTEMPTS }), { kind: "failover", reason: "network_backoff" });
  assert.equal(networkBackoffAttempts(parked(3), "judge", 0), 0, "another role's waits are not this role's budget");
  assert.equal(networkBackoffAttempts(parked(3), "worker", 1), 0, "a new revision starts its budget over");
  assert.equal(networkBackoffAttempts(parked(3, "quota_exhausted"), "worker", 0), 0, "a quota wait is not a network wait");
  assert.deepEqual(
    classifyTransition(envelope, { ...options, deadline: new Date(NETWORK_NOW + 100).toISOString() }),
    { kind: "failover", reason: "network_backoff" },
    "a wait the node cannot outlive is not a recovery",
  );
  assert.equal(nextHop({ routing: null }, "worker", 0, classifyTransition(envelope, options)), 0, "staying on the warm runtime costs no hop");
});

test("an unspent repair keeps the worker result on its provider and a spent one takes the failover edge", () => {
  assert.equal(isRepairable({ gate: { enabled: true, maxRevisions: 1 } }, { revisions: 0 }), true);
  assert.equal(isRepairable({ gate: { enabled: true, maxRevisions: 1 } }, { revisions: 1 }), false);
  assert.equal(isRepairable({ gate: { enabled: true, maxRevisions: 0 } }, { revisions: 0 }), false);
  assert.equal(isRepairable({ gate: { enabled: true } }, { revisions: 0 }), true, "one repair by default");
  // The budget is the node's, gate or not (measured 2026-09-20: a gateless node
  // died on one flaky verification while its judged twin got its retry).
  assert.equal(isRepairable({ gate: { enabled: false, maxRevisions: 3 } }, { revisions: 0 }), true, "a gateless node spends its own revision budget");
  assert.equal(isRepairable({ gate: { enabled: false } }, { revisions: 0 }), true, "one repair by default, gate or not");
  assert.equal(isRepairable({ gate: { enabled: false, maxRevisions: 0 } }, { revisions: 0 }), false, "zero makes the first red verification final");
});

test("a transient network failure retries on the warm runtime before it spends a failover hop", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-network-backoff-"));
  // The counter lives outside the workspace: a provider that writes into the
  // contract cwd trips the unexpected-write gate before the network path runs.
  const outside = mkdtempSync(join(tmpdir(), "runner-network-calls-"));
  const calls = join(outside, "network-calls.txt");
  const flaky = join(outside, "flaky-provider.mjs");
  writeFileSync(flaky, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("flaky 1.0.0"); process.exit(0); }
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  // The dispatch gate says hello before any dispatch, and this fixture keys
  // its network failures on the call count, so the hello must answer without
  // being counted: a real provider answers a liveness prompt whether or not
  // its next turn will fail.
  if (input.includes("FABERUN_PREFLIGHT_OK")) {
    console.log(JSON.stringify({ type: "thread.started", thread_id: "preflight-hello" }));
    const hello = JSON.stringify({ status: "done", summary: "preflight hello answered", verification: [], artifacts: [], missingContext: [] });
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: hello } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
    return;
  }
  appendFileSync(${JSON.stringify(calls)}, "call\\n");
  const seen = readFileSync(${JSON.stringify(calls)}, "utf8").trim().split("\\n").length;
  console.log(JSON.stringify({ type: "thread.started", thread_id: "flaky" }));
  if (seen <= 2) {
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "socket hang up: connection reset by peer" } }));
    process.exit(1);
  }
  const text = JSON.stringify({ status: "done", summary: "worker complete", verification: [], artifacts: [], missingContext: [] });
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }));
});
`);
  chmodSync(flaky, 0o755);
  const path = writeContract(directory, fixture({
    id: "network-backoff-run",
    pollIntervalMs: 10,
    timeoutSec: 60,
    runtimeDefaults: { worker: "primary", judge: "primary" },
    runtimes: {
      primary: { harness: "codex", model: "primary", executable: flaky, costRank: 1 },
      spare: { harness: "codex", model: "spare", executable: fakeCodex(directory, "pass"), costRank: 2 },
    },
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: false }],
  }));
  const state = nodeState(await runContract(path));
  assert.equal(state.status, "done", state.error?.message);
  assert.deepEqual((state.invocations ?? []).map((invocation) => invocation.runtimeId), ["primary", "primary", "primary"], "the first failure is the automatic retry, then the warm runtime gets the network wait, not the spare");
  const history = state.routing?.history ?? [];
  assert.equal(history.length, 1);
  assert.equal(history[0].status, "failed");
  assert.equal(history[0].errorCode, "network_backoff:provider_error", "the wait is countable and the provider's own code stays visible");
  assert.equal(history[0].nextRuntime, "primary");
  assert.equal(history[0].hop, 0, "a network wait spends no failover hop");
  const waited = history[0].backoffSec ?? 0;
  assert.ok(waited > 0 && waited <= 1, `unexpected backoff ${waited}`);
});

test("a judge that lost its socket takes the network backoff, not its one judge_unavailable re-dispatch", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-judge-network-backoff-"));
  // Outside the workspace: a provider that writes into the contract cwd trips
  // the unexpected-write gate before the network path ever runs.
  const outside = mkdtempSync(join(tmpdir(), "runner-judge-network-calls-"));
  const calls = join(outside, "judge-calls.txt");
  const flaky = join(outside, "flaky-judge.mjs");
  writeFileSync(flaky, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("flaky 1.0.0"); process.exit(0); }
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const prompt = input || process.argv.at(-1) || "";
  console.log(JSON.stringify({ type: "thread.started", thread_id: "flaky" }));
  if (!prompt.startsWith("Review node")) {
    const text = JSON.stringify({ status: "done", summary: "worker complete", verification: [], artifacts: [], missingContext: [] });
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }));
    return;
  }
  appendFileSync(${JSON.stringify(calls)}, "judge\\n");
  const seen = readFileSync(${JSON.stringify(calls)}, "utf8").trim().split("\\n").length;
  if (seen === 1) {
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "socket hang up: connection reset by peer" } }));
    process.exit(1);
  }
  const verdict = JSON.stringify({ verdict: "pass", maxSeverity: "none", summary: "clean", findings: [] });
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: verdict } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }));
});
`);
  chmodSync(flaky, 0o755);
  const path = writeContract(directory, fixture({
    id: "judge-network-backoff-run",
    pollIntervalMs: 10,
    timeoutSec: 60,
    runtimeDefaults: { worker: "primary-worker", judge: "primary" },
    runtimes: {
      "primary-worker": { harness: "codex", model: "primary", executable: flaky },
      primary: { harness: "codex", model: "primary", config: { model_provider: "deepseek" }, executable: flaky },
    },
    nodes: [{
      id: "build",
      type: "backend",
      definitionOfDone: [{ id: "quality", text: "the result is high quality", judgment: true }],
      taskPacket: packet(),
      gate: { failOn: ["critical"] },
    }],
  }));
  const result = await runContract(path);
  const state = nodeState(result);
  assert.equal(state.status, "done", state.error?.message);
  assert.equal(state.judgeFailures ?? 0, 0, "a network wait spends none of the judge_unavailable budget");
  const history = (state.routing?.history ?? []).filter((entry) => entry.role === "judge");
  assert.equal(history.length, 1);
  assert.equal(history[0].errorCode, "network_backoff:provider_error");
  assert.equal(history[0].nextRuntime, "primary", "the judge stays on the runtime the gate named");
  assert.equal(history[0].hop, 0, "a network wait spends no failover hop");
  assert.ok(!notifications(result.runDir).some((event) => event.type === "attention"), "a recovered socket raises no attention");
});

// Phase 3 of the follow-up spec: cost provenance on routing entries, both
// routing allowlists, and deadline evidence through the three recovery sites.

test("done-when 4: a routing entry carries costProvenance only for an independently priced runtime", () => {
  const now = Date.parse("2026-09-04T06:00:00.000Z");
  const plan = {
    blocked: null,
    nextRuntime: "a",
    ruleIndex: undefined,
    revision: 0,
    hop: 1,
    backoffSec: 0,
    backoffUntil: "2026-09-04T06:00:00.000Z",
    composed: false,
    tierExhaustion: null,
  };
  const schedule = /** @type {const} */ ({ kind: "failover", reason: "provider" });
  const state = /** @type {any} */ ({ routing: { history: [], currentOverride: null } });
  const options = {
    role: /** @type {const} */ ("worker"),
    error: { code: "provider_error", message: "boom" },
    current: "a",
    plan,
    schedule,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0 },
    status: "failed",
    now,
  };
  const priced = buildRouting(state, { ...options, costUsd: 1.65, costProvenance: "priced" });
  const pricedRouting = /** @type {any} */ (priced.routing);
  assert.equal(pricedRouting.history.at(-1).costProvenance, "priced");
  assert.equal(pricedRouting.currentOverride.costProvenance, "priced");

  const provider = buildRouting(state, { ...options, costUsd: 0.0005, costProvenance: undefined });
  const providerRouting = /** @type {any} */ (provider.routing);
  assert.equal(Object.hasOwn(providerRouting.history.at(-1), "costProvenance"), false, "a provider-reported cost leaves the history entry's field absent");
  assert.equal(Object.hasOwn(providerRouting.currentOverride, "costProvenance"), false, "and the override's too");
});

test("done-when 5: both routing allowlists round-trip costProvenance priced and still reject unknown fields", () => {
  const history = { at: "2026-01-01T00:00:00.000Z", role: "worker", runtime: "a", status: "failed", errorCode: "provider_error", costProvenance: "priced" };
  const override = { at: "2026-01-01T00:00:00.000Z", role: "worker", runtime: "a", reason: "quota reset", costProvenance: "priced" };
  const validated = validateNodeSnapshot(contractSnapshot({ routing: { history: [history], currentOverride: override } }));
  const routing = /** @type {any} */ (validated.routing);
  assert.equal(routing.history[0].costProvenance, "priced", "the non-override allowlist admits the pinned provenance");
  assert.equal(routing.currentOverride.costProvenance, "priced", "the override allowlist admits it too");

  const rejected = [
    [contractSnapshot({ routing: { history: [{ ...history, bogus: true }], currentOverride: null } }), /history\[0\] has unexpected field bogus/u],
    [contractSnapshot({ routing: { history: [], currentOverride: { ...override, bogus: true } } }), /currentOverride has unexpected field bogus/u],
    [contractSnapshot({ routing: { history: [{ ...history, costProvenance: "provider" }], currentOverride: null } }), /history\[0\]\.costProvenance must be "priced" when present/u],
    [contractSnapshot({ routing: { history: [], currentOverride: { ...override, costProvenance: "provider" } } }), /currentOverride\.costProvenance must be "priced" when present/u],
  ];
  for (const [value, expected] of rejected) {
    assert.throws(() => validateNodeSnapshot(/** @type {any} */ (value)), expected);
  }
});

test("runtimeAssignments records the applied strategy and reason on every assignment", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-assignment-strategy-"));
  writeFileSync(join(directory, "README.md"), "read me\n");
  const declaredValue = contractFixture({
    id: "assignment-strategy-declared",
    cwd: directory,
    runtimeDefaults: { worker: "luna", judge: "sol" },
    runtimes: {
      luna: { harness: "codex", model: "gpt-5.6-luna" },
      sol: { harness: "codex", model: "gpt-5.6-sol", config: { model_provider: "deepseek" } },
    },
    nodes: [
      { id: "plain", type: "backend", taskPacket: packet(), runtime: "luna", gate: false },
      { id: "gated", type: "backend", taskPacket: packet(), gate: { failOn: ["critical"], runtime: "sol" } },
    ],
  });
  // The packet helper's read files name the contract itself, so the fixture
  // is written into the cwd it declares, like writeContract does.
  writeFileSync(join(directory, "contract.json"), JSON.stringify(declaredValue, null, 2));
  const declared = validateContract(declaredValue, join(directory, "contract.json"));
  const { decisions } = await runtimeAssignments(declared);
  // Declared roles record `declared` and the field that named the runtime: an
  // operator instruction prevails over every strategy, and the record must
  // read as a declaration, not as a strategy outcome.
  assert.equal(decisions.plain.worker.strategy, "declared");
  assert.equal(decisions.plain.worker.reason, "node runtime");
  assert.equal(decisions.plain.judge.strategy, "declared");
  assert.equal(decisions.plain.judge.reason, "runtimeDefaults.judge");
  assert.equal(decisions.gated.judge.strategy, "declared");
  assert.equal(decisions.gated.judge.reason, "gate runtime");

  // Roles the contract left open are composed by discovery's own ranking,
  // and the record names it: cheapest for a worker, strongest for a judge.
  const openValue = contractFixture({
    id: "assignment-strategy-composed",
    cwd: directory,
    runtimeDefaults: {},
    runtimes: {
      luna: { harness: "codex", model: "gpt-5.6-luna", executable: fakeCodex(directory, "pass"), costRank: 1, tier: 1 },
      spare: { harness: "exec-jsonl", model: "spare", vendor: "spare-vendor", executable: fakeExecJsonl(directory, "pass"), costRank: 3, tier: 2 },
    },
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: { failOn: ["critical"] } }],
  });
  writeFileSync(join(directory, "open-contract.json"), JSON.stringify(openValue, null, 2));
  const open = validateContract(openValue, join(directory, "open-contract.json"));
  const composed = await withFakeCodex(directory, "pass", () => runtimeAssignments(open));
  assert.equal(composed.decisions.build.worker.strategy, "cost");
  assert.equal(composed.decisions.build.worker.reason, "discovery: cheapest available runtime");
  assert.equal(composed.assignments.build.worker, "luna");
  assert.equal(composed.assignments.build.judge, "spare");
  assert.equal(composed.decisions.build.judge.strategy, "priority");
  assert.equal(composed.decisions.build.judge.reason, "discovery: judge above the worker's tier");
});

const RECOVERED_UNTIL = "2026-09-04T12:00:00.000Z";

/** @param {Record<string, unknown>} envelope @returns {Record<string, unknown>} */
function exhaustedEnvelope(envelope = {}) {
  return {
    status: "exhausted",
    result: null,
    continuationId: null,
    usage: { inputTokens: 1_000_000, outputTokens: 200_000, cacheReadInputTokens: 500_000 },
    costUsd: null,
    error: { code: "quota_exhausted", message: "usage limit" },
    exhaustedUntil: RECOVERED_UNTIL,
    ...envelope,
  };
}

/** @param {string} directory @param {Record<string, unknown>} envelope @returns {string} */
function writeEnvelopeTranscript(directory, envelope) {
  const path = join(directory, "recovered-stdout.jsonl");
  writeFileSync(path, `${JSON.stringify(envelope)}\n`);
  return path;
}

/** @param {string} prefix @returns {import("../../src/contract/index.mjs").ValidatedContract} */
function recoveredContract(prefix) {
  const directory = mkdtempSync(join(tmpdir(), `${prefix}-contract-`));
  writeFileSync(join(directory, "README.md"), "read me\n");
  return validateContract(contractFixture({
    id: `${prefix}-contract`,
    cwd: directory,
    pollIntervalMs: 10,
    timeoutSec: 60,
    runtimeDefaults: { worker: "recovered", judge: "recovered" },
    runtimes: {
      recovered: {
        harness: "replay",
        model: "recovered",
        vendor: "recovered-vendor",
        executable: "/nonexistent/replay",
        pricing: { inputPerMTok: 1.0, cachedInputPerMTok: 0.1, outputPerMTok: 3.0 },
      },
    },
  }), join(directory, "contract.json"));
}

/**
 * @param {string} stdoutPath
 * @param {Record<string, unknown>} [overrides]
 * @returns {any}
 */
function judgeRecoveryState(stdoutPath, overrides = {}) {
  return {
    id: "build",
    status: "running",
    phase: "judge",
    invocations: [{
      id: "judge-invocation",
      pid: 999_999,
      processGroupId: null,
      processStartToken: null,
      phase: "judge",
      runtimeId: "recovered",
      stdoutPath,
      startedAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      exitCode: 1,
      signal: null,
      ...overrides,
    }],
  };
}

test("done-when 6: recover.mjs's live judge branch carries exhaustedUntil and provenance", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-recover-live-judge-"));
  const runDir = mkdtempSync(join(tmpdir(), "runner-recover-live-judge-run-"));
  const contract = recoveredContract("recover-live");
  const stdoutPath = writeEnvelopeTranscript(directory, exhaustedEnvelope());
  // A genuinely live process: invocationAlive is true at the branch entry, then
  // the child exits during the wait, which is what routes through the loop's
  // post-wait judge branch rather than the already-closed one below.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 40)"], { stdio: "ignore" });
  child.on("exit", () => {});
  const state = judgeRecoveryState(stdoutPath, { pid: child.pid });
  const recovery = await recoverOrphan(runDir, contract, contract.nodes[0], state, /** @type {any} */ (null));
  assert.equal(recovery?.kind, "exhausted");
  assert.equal(recovery?.phase, "judge");
  assert.equal(recovery?.exhaustedUntil, RECOVERED_UNTIL);
  assert.equal(recovery?.costProvenance, "priced");
});

test("done-when 6: recover.mjs's closed judge branch carries exhaustedUntil and provenance", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-recover-closed-judge-"));
  const runDir = mkdtempSync(join(tmpdir(), "runner-recover-closed-judge-run-"));
  const contract = recoveredContract("recover-closed");
  const stdoutPath = writeEnvelopeTranscript(directory, exhaustedEnvelope());
  const state = judgeRecoveryState(stdoutPath);
  const recovery = await recoverOrphan(runDir, contract, contract.nodes[0], state, /** @type {any} */ (null));
  assert.equal(recovery?.kind, "exhausted");
  assert.equal(recovery?.phase, "judge");
  assert.equal(recovery?.exhaustedUntil, RECOVERED_UNTIL);
  assert.equal(recovery?.costProvenance, "priced");
});

test("done-when 6: the recovered exhaustion envelope never guesses a missing deadline", () => {
  const recovered = recoveryExhaustionEnvelope(
    { kind: "exhausted", costProvenance: "priced", exhaustedUntil: RECOVERED_UNTIL, error: { code: "quota_exhausted", message: "usage limit" } },
    undefined,
  );
  assert.equal(recovered.exhaustedUntil, RECOVERED_UNTIL);
  assert.equal(recovered.costProvenance, "priced");
  const unknown = recoveryExhaustionEnvelope({ kind: "exhausted", error: { code: "provider_exhausted", message: "no deadline" } }, undefined);
  assert.equal(unknown.exhaustedUntil, null, "an absent deadline is recorded as null, never a synthesized instant");
  assert.equal(Object.hasOwn(unknown, "costProvenance"), false);
});

test("done-when 6: resume's worker-recovery site feeds the recovered deadline into the exhaustion record", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-recovery-worker-evidence-"));
  const evidence = mkdtempSync(join(tmpdir(), "runner-recovery-worker-evidence-stdout-"));
  const path = writeContract(directory, fixture({
    id: "recovery-worker-evidence-run",
    pollIntervalMs: 10,
    timeoutSec: 60,
    runtimeDefaults: { worker: "luna", judge: "sol" },
    runtimes: {
      luna: { harness: "codex", model: "gpt-5.6-luna" },
      sol: { harness: "codex", model: "gpt-5.6-sol", config: { model_provider: "deepseek" } },
      recovered: {
        harness: "replay",
        model: "recovered",
        vendor: "recovered-vendor",
        pricing: { inputPerMTok: 1.0, cachedInputPerMTok: 0.1, outputPerMTok: 3.0 },
      },
    },
    nodes: [{ id: "build", type: "backend", taskPacket: packet(), gate: false }],
  }));
  const finished = await withFakeCodex(directory, "pass", () => runContract(path));
  const nodePath = join(finished.runDir, "nodes", "build.json");
  const state = JSON.parse(readFileSync(nodePath, "utf8"));
  // The recovered transcript lives outside the run's source cwd so the resume's
  // source-identity assertion sees an unchanged workspace.
  const stdoutPath = writeEnvelopeTranscript(evidence, exhaustedEnvelope());
  const invocation = state.invocations.at(-1);
  invocation.runtimeId = "recovered";
  invocation.phase = "worker";
  invocation.stdoutPath = stdoutPath;
  invocation.pid = 999_999;
  invocation.processGroupId = null;
  invocation.processStartToken = null;
  invocation.closedAt = new Date(Date.now() - 1_000).toISOString();
  state.status = "running";
  state.phase = "worker";
  state.error = null;
  state.gate = null;
  state.result = null;
  writeFileSync(nodePath, JSON.stringify(state, null, 2));

  const resumed = await withFakeCodex(directory, "pass", () => resumeRun(finished.runDir));
  const after = nodeState(resumed);
  assert.equal(after.status, "exhausted", after.error?.message);
  assert.equal(after.error?.exhaustedUntil, RECOVERED_UNTIL, "the recovered envelope's deadline reached the exhaustion record");
});
