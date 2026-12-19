import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeCampaign, registerRun, resolveCampaign } from "../../src/campaign/index.mjs";
import { readJournal } from "../../src/campaign/journal.mjs";
import { assertNoOverlappingRun, overlappingRuns } from "../../src/campaign/overlap.mjs";
import { runsRoot } from "../../src/run/paths.mjs";

/**
 * @param {string} runsDir @param {string} runId @param {Record<string, string>} statuses
 */
function writeRun(runsDir, runId, statuses) {
  mkdirSync(join(runsDir, runId, "nodes"), { recursive: true });
  for (const [id, status] of Object.entries(statuses)) {
    writeFileSync(join(runsDir, runId, "nodes", `${id}.json`), JSON.stringify({ id, status }));
  }
}

function setup() {
  const runsDir = runsRoot(mkdtempSync(join(tmpdir(), "faberun-overlap-")));
  const created = initializeCampaign(runsDir, { campaignId: "port", goal: "Port the store" });
  writeRun(runsDir, "first", { migrations: "done", store: "exhausted", cli: "blocked" });
  registerRun(created.path, "first");
  return { runsDir, campaign: () => resolveCampaign(runsDir, "port") };
}

test("a run whose unfinished nodes share ids with the new contract is an overlap; finished nodes are not", () => {
  const { runsDir, campaign } = setup();
  assert.deepEqual(overlappingRuns(runsDir, campaign(), "second", ["migrations", "store", "cli", "docs"]), [{ runId: "first", nodes: ["cli", "store"] }]);
  assert.deepEqual(overlappingRuns(runsDir, campaign(), "second", ["migrations", "docs"]), [], "a done node is landed work, not a competing claim");
});

test("a launch over an unfinished run is refused until the operator supersedes it, and the supersede is recorded once", () => {
  const { runsDir, campaign } = setup();
  assert.throws(
    () => assertNoOverlappingRun(runsDir, campaign(), "second", ["store"], []),
    /already has an unfinished run working the same nodes: first \(store\)\. Resume or cancel it, or pass --supersede <run-id>/u,
  );
  assert.throws(() => assertNoOverlappingRun(runsDir, campaign(), "second", ["store"], ["nope"]), /does not have: nope/u);
  assertNoOverlappingRun(runsDir, campaign(), "second", ["store"], ["first"]);
  const superseded = readJournal(campaign().path).filter((entry) => entry.type === "run.superseded");
  assert.deepEqual(superseded.map((entry) => [entry.runId, entry.by]), [["first", "second"]]);
  assert.doesNotThrow(() => assertNoOverlappingRun(runsDir, campaign(), "third", ["store"], []), "a superseded run no longer blocks anyone");
});

test("a canceled run does not block a relaunch of its nodes", () => {
  const { runsDir, campaign } = setup();
  writeFileSync(join(runsDir, "first", "cancel.request.json"), "{}\n");
  assert.doesNotThrow(() => assertNoOverlappingRun(runsDir, campaign(), "second", ["store"], []));
});
