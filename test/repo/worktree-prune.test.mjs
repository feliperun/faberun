import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pruneIntegratedRunWorktrees } from "../../src/repo/worktree-prune.mjs";
import { runRefName } from "../../src/repo/worktree.mjs";
import { initializeGit } from "../helpers.mjs";
import { initializeCampaign, registerRun } from "../../src/campaign/index.mjs";
import { appendJournal } from "../../src/campaign/journal.mjs";

/** @param {string} repo @param {string[]} args @returns {string} */
function gitOut(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

/** @param {string} repo @param {string} ref @returns {boolean} */
function refExists(repo, ref) {
  try {
    execFileSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    // `--quiet` with no match is the answer, not a failure.
    return false;
  }
}

/**
 * One finished-or-not run under `runsDir` with one attempt worktree, its run
 * ref at `runRef` (or at the attempt's own commit when `runRef` is null).
 *
 * @param {string} repo
 * @param {string} runsDir
 * @param {string} runId
 * @param {{status: string, runRef: string|null}} options
 * @returns {string} the attempt worktree path
 */
function seedRun(repo, runsDir, runId, { status, runRef }) {
  const runDir = join(runsDir, runId);
  mkdirSync(join(runDir, "nodes"), { recursive: true });
  writeFileSync(join(runDir, "run.json"), JSON.stringify({ startedAt: new Date().toISOString() }));
  writeFileSync(join(runDir, "nodes", "build.json"), JSON.stringify({ id: "build", status }));
  const attempt = join(runsDir, "worktrees", runId, "build.1");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", `faberun/${runId}/build/1`, attempt]);
  if (runRef === null) {
    writeFileSync(join(attempt, "work.txt"), `${runId}\n`);
    execFileSync("git", ["-C", attempt, "add", "work.txt"]);
    execFileSync("git", ["-C", attempt, "-c", "user.email=runner@example.test", "-c", "user.name=runner", "-c", "commit.gpgSign=false", "commit", "-q", "-m", "chore(faberun): seal build attempt 1"]);
  }
  gitOut(repo, ["update-ref", runRefName(runId), runRef ?? gitOut(attempt, ["rev-parse", "HEAD"])]);
  return attempt;
}

test("prune releases the worktrees of a finished run a branch already holds, and a parked one only when asked", () => {
  const repo = mkdtempSync(join(tmpdir(), "worktree-prune-"));
  writeFileSync(join(repo, "README.md"), "base\n");
  initializeGit(repo);
  const runsDir = mkdtempSync(join(tmpdir(), "worktree-prune-runs-"));
  const head = gitOut(repo, ["rev-parse", "HEAD"]);

  const landed = seedRun(repo, runsDir, "landed", { status: "done", runRef: head });
  writeFileSync(join(landed, "README.md"), "delta nobody sealed\n");
  const unlanded = seedRun(repo, runsDir, "unlanded", { status: "done", runRef: null });
  const moving = seedRun(repo, runsDir, "moving", { status: "running", runRef: head });
  const parked = seedRun(repo, runsDir, "parked", { status: "exhausted", runRef: head });

  const pruned = pruneIntegratedRunWorktrees(repo, runsDir);

  assert.deepEqual(pruned.map((run) => [run.runId, run.removed]), [["landed", 1]]);
  assert.equal(existsSync(landed), false, "the landed run's attempt worktree is gone");
  assert.equal(gitOut(repo, ["show", "refs/faberun-archive/landed/build.1:README.md"]), "delta nobody sealed", "its uncommitted delta is archived first");
  assert.equal(existsSync(unlanded), true, "work only an attempt branch holds is not integrated");
  assert.equal(existsSync(moving), true, "a run with a node that can still move is left alone");
  assert.equal(existsSync(parked), true, "a parked run may still be resumed, so a plain prune keeps it");
  assert.deepEqual(pruneIntegratedRunWorktrees(repo, runsDir), [], "a second prune finds nothing");
  assert.deepEqual(pruneIntegratedRunWorktrees(repo, runsDir, { parked: true }).map((run) => run.runId), ["parked"], "--parked takes the landed parked run");
  assert.equal(existsSync(parked), false);
  assert.equal(existsSync(moving), true, "--parked still never touches a run that can move");
});

test("prune sweeps the attempt branches a released run left behind, and never one nothing holds", () => {
  const repo = mkdtempSync(join(tmpdir(), "worktree-prune-branches-"));
  writeFileSync(join(repo, "README.md"), "base\n");
  initializeGit(repo);
  const runsDir = mkdtempSync(join(tmpdir(), "worktree-prune-branches-runs-"));
  const head = gitOut(repo, ["rev-parse", "HEAD"]);
  seedRun(repo, runsDir, "landed", { status: "done", runRef: head });

  // An attempt whose worktree an earlier prune already released, its commit
  // held by the run ref and by `main`. Measured 2026-09-28 (AP21): 133 such
  // branches survived `prune --parked`, every one of them already reachable.
  gitOut(repo, ["branch", "faberun/landed/build/2", head]);
  // An attempt nothing holds: work only that branch carries.
  const loose = execFileSync(
    "git",
    ["-C", repo, "-c", "user.email=runner@example.test", "-c", "user.name=runner", "commit-tree", `${head}^{tree}`, "-p", head, "-m", "chore(faberun): an attempt nobody integrated"],
    { encoding: "utf8" },
  ).trim();
  gitOut(repo, ["branch", "faberun/landed/build/3", loose]);

  const pruned = pruneIntegratedRunWorktrees(repo, runsDir);

  assert.deepEqual(pruned.map((run) => [run.runId, run.removed, run.branches]), [["landed", 1, ["faberun/landed/build/2"]]]);
  assert.equal(refExists(repo, "refs/heads/faberun/landed/build/2"), false, "an attempt branch another ref holds goes with its worktree");
  assert.equal(refExists(repo, "refs/heads/faberun/landed/build/3"), true, "an attempt branch nothing else holds is the only copy of that work");
  assert.deepEqual(pruneIntegratedRunWorktrees(repo, runsDir), [], "a second prune finds nothing left to sweep");
});

test("prune releases a settled run that will never land in its own name: superseded, or redone by a later run", () => {
  const repo = mkdtempSync(join(tmpdir(), "worktree-prune-abandoned-"));
  writeFileSync(join(repo, "README.md"), "base\n");
  initializeGit(repo);
  const runsDir = mkdtempSync(join(tmpdir(), "worktree-prune-abandoned-runs-"));
  const created = initializeCampaign(runsDir, { campaignId: "port", goal: "Port the store" });
  /** @param {string} runId @param {string} status */
  const seed = (runId, status) => {
    const attempt = seedRun(repo, runsDir, runId, { status, runRef: null });
    writeFileSync(join(runsDir, runId, "contract.json"), JSON.stringify({ id: runId, campaignId: "port" }));
    registerRun(created.path, runId);
    return attempt;
  };
  const redone = seed("first", "exhausted");
  const replaced = seed("second", "blocked");
  const finisher = seed("third", "done");
  appendJournal(created.path, { type: "run.superseded", at: new Date().toISOString(), eventId: "s1", runId: "second", by: "third" });

  const pruned = pruneIntegratedRunWorktrees(repo, runsDir);

  assert.deepEqual(pruned.map((run) => [run.runId, run.reason]).sort(), [["first", "redone by a later run"], ["second", "superseded"]]);
  assert.equal(existsSync(redone), false);
  assert.equal(existsSync(replaced), false);
  assert.equal(existsSync(finisher), true, "a finished run whose work is on no branch is still the only copy, so it stays");
  assert.ok(refExists(repo, "refs/faberun-archive/first/build.1"), "a released attempt is archived before its worktree goes");
});
