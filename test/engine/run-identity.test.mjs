import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { controllerSnapshotIdentity } from "../../src/engine/run-identity.mjs";
import { RUNS_DIR_NAME, runDirectory } from "../../src/run/paths.mjs";
import { runContract } from "../../src/engine/scheduler.mjs";
import { initializeCampaign } from "../../src/campaign/index.mjs";
import { runsRoot } from "../../src/run/paths.mjs";
import { fixture, withFakeCodex, writeContract } from "../helpers.mjs";

/**
 * The controller identity hashes the executable snapshot, never the runner's
 * own scratch state written into it while a run is in flight: the sha must
 * move because tracked source changed, and only because of that.
 */

test(`controllerSnapshotIdentity's hash is unchanged by writes under ${RUNS_DIR_NAME}, but changes when tracked source changes`, () => {
  const snapshotPath = mkdtempSync(join(tmpdir(), "controller-snapshot-"));
  writeFileSync(join(snapshotPath, "controller.mjs"), "export const version = 1;\n");
  const before = controllerSnapshotIdentity(snapshotPath).sha;

  mkdirSync(join(snapshotPath, RUNS_DIR_NAME, "results"), { recursive: true });
  writeFileSync(join(snapshotPath, RUNS_DIR_NAME, "results", "build.json"), "{}\n");
  const afterRunsWrite = controllerSnapshotIdentity(snapshotPath).sha;
  assert.equal(afterRunsWrite, before, "a write under the runs directory never moves the controller identity");

  writeFileSync(join(snapshotPath, "controller.mjs"), "export const version = 2;\n");
  const afterSourceChange = controllerSnapshotIdentity(snapshotPath).sha;
  assert.notEqual(afterSourceChange, afterRunsWrite, "a change to tracked source does move the controller identity");
});

test("a launch against an unknown campaign leaves the run id free", async () => {
  const directory = mkdtempSync(join(tmpdir(), "unknown-campaign-"));
  const path = writeContract(directory, fixture({ id: "unknown-campaign-run", pollIntervalMs: 10 }));
  writeFileSync(path, JSON.stringify(fixture({ id: "unknown-campaign-run", campaignId: "not-created", pollIntervalMs: 10 })));
  await withFakeCodex(directory, "pass", async () => {
    await assert.rejects(() => runContract(path), /campaign not found/u);
    assert.equal(existsSync(runDirectory(directory, "unknown-campaign-run")), false);
    initializeCampaign(runsRoot(directory), { campaignId: "not-created", goal: "created after the refusal" });
    assert.equal((await runContract(path)).ok, true);
  });
});
