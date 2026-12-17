import "../scoped-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, orphan, withFakeCodex, writeContract } from "../helpers.mjs";
import { resumeRun } from "../../src/engine/resume.mjs";
import { runContract } from "../../src/engine/scheduler.mjs";

/** @param {import("../../src/cli.mjs").RunOutcome} result @param {string} [id] @returns {import("../../src/contract/index.mjs").NodeSnapshot} */
function nodeState(result, id = "build") {
  const state = result.states.get(id);
  if (!state) throw new Error(`missing node state for ${id}`);
  return state;
}

/**
 * A fake codex whose --version fails the first `failures` probe calls and then
 * reports a stable version. Any non-version invocation exits silently; the
 * adoption path never needs to spawn a turn.
 *
 * @param {{failures: number, version?: string}} options
 * @returns {string}
 */
function fakeCodexProbe(options) {
  const counterPath = join(mkdtempSync(join(tmpdir(), "runner-probe-counter-")), "probe-count");
  writeFileSync(counterPath, "0");
  const path = join(mkdtempSync(join(tmpdir(), "runner-fake-codex-")), "fake-codex-probe.mjs");
  writeFileSync(path, `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const counterPath = ${JSON.stringify(counterPath)};
const failFirst = ${JSON.stringify(options.failures)};
const version = ${JSON.stringify(options.version ?? "fake-codex 1.0.0")};
if (process.argv.includes("--version")) {
  let count = 0;
  try { count = Number(readFileSync(counterPath, "utf8")) || 0; } catch {}
  count += 1;
  writeFileSync(counterPath, String(count));
  if (count <= failFirst) {
    console.error("transient probe failure");
    process.exitCode = 1;
  } else {
    console.log(version);
  }
}
`);
  chmodSync(path, 0o755);
  return path;
}

test("resume retries a transient harness probe failure instead of refusing as drift", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-probe-transient-"));
  const path = writeContract(directory, fixture({ id: "probe-transient-run", pollIntervalMs: 10 }));
  const runDir = await withFakeCodex(directory, "pass", async () => (await runContract(path)).runDir);
  orphan(runDir, "build");

  const flaky = fakeCodexProbe({ failures: 1 });
  const previous = process.env.FABERUN_CODEX_BIN;
  process.env.FABERUN_CODEX_BIN = flaky;
  try {
    const resumed = await resumeRun(runDir);
    assert.equal(resumed.ok, true);
    assert.equal(nodeState(resumed).status, "done");
    assert.equal(nodeState(resumed).attempt, 1);
  } finally {
    if (previous === undefined) delete process.env.FABERUN_CODEX_BIN;
    else process.env.FABERUN_CODEX_BIN = previous;
  }
});

test("resume refuses with probe unavailability when the harness version stays unknown", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-probe-unavailable-"));
  const path = writeContract(directory, fixture({ id: "probe-unavailable-run", pollIntervalMs: 10 }));
  const runDir = await withFakeCodex(directory, "pass", async () => (await runContract(path)).runDir);
  orphan(runDir, "build");

  await assert.rejects(
    () => withFakeCodex(directory, "version-fail", () => resumeRun(runDir)),
    /harness probe unavailable for luna; resume refused/u,
  );
});

test("resume continues on an upgraded harness and records the change", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-probe-upgrade-"));
  const path = writeContract(directory, fixture({ id: "probe-upgrade-run", pollIntervalMs: 10 }));
  const runDir = await withFakeCodex(directory, "pass", async () => (await runContract(path)).runDir);
  const recorded = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")).sourceIdentity.harnessVersions.luna;
  orphan(runDir, "build");

  const upgraded = fakeCodexProbe({ failures: 0, version: "fake-codex 9.9.9" });
  const previous = process.env.FABERUN_CODEX_BIN;
  process.env.FABERUN_CODEX_BIN = upgraded;
  try {
    const resumed = await resumeRun(runDir);
    assert.equal(resumed.ok, true);
  } finally {
    if (previous === undefined) delete process.env.FABERUN_CODEX_BIN;
    else process.env.FABERUN_CODEX_BIN = previous;
  }
  const metadata = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  assert.equal(metadata.sourceIdentity.harnessVersions.luna, "fake-codex 9.9.9");
  const warnings = metadata.identityWarnings.filter((/** @type {string} */ line) => line.startsWith("harness version changed"));
  assert.equal(warnings.length, 1, "runtimes sharing one harness produce one warning");
  assert.ok(warnings[0].includes(`${recorded} -> fake-codex 9.9.9`), warnings[0]);
});
