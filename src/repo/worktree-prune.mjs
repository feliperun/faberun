/**
 * Releasing the attempt worktrees of runs whose work has already landed.
 * `campaign close` releases a campaign's worktrees, but a long campaign
 * integrates run after run long before it closes. Measured 2026-09-25 on
 * `planner-and-routing`: 19 registered worktrees from five finished runs, all
 * already merged into the campaign branch. Separate from `worktree.mjs`
 * because deciding which runs are finished and integrated reads run state
 * (`run/disk-gc.mjs`) and every branch of the repository, while `worktree.mjs`
 * only acts on one run it is handed.
 *
 * Measured 2026-12-19 on a downstream campaign: 60 worktrees from runs that
 * would never land in their own name (a squash-merged pull request carried
 * them, a later run redid their parked nodes) held 78 GB, each with its own
 * dependency tree and build output, until the disk filled and no command could
 * run. Landing by ancestry is not the only way a run is finished with, so a
 * settled run is also released when the operator superseded it, when its
 * campaign is closed, or when a later run of the same campaign finished every
 * node it left unfinished.
 */
import { basename, join } from "node:path";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { SETTLED, SUCCESS } from "../engine/prompts.mjs";
import { campaignDir } from "../campaign/layout.mjs";
import { readCampaign } from "../campaign/record.mjs";
import { supersededRunIds } from "../campaign/overlap.mjs";
import { describeRuns } from "../run/disk-gc.mjs";
import { worktreeRoot } from "../run/paths.mjs";
import { git, gitHead, releaseAttemptBranches, releaseRunWorktrees, runRefName } from "./worktree.mjs";

/** @typedef {{runId: string, removed: number, archived: string[], branches: string[], reason: string}} PrunedRun */

/**
 * Is the run's integrated head already on a branch of the operator's? An
 * attempt branch (`refs/heads/faberun/…`) holds the run's own commits and
 * does not count; a run with no run ref has nothing integrated to check.
 *
 * @param {string} repo
 * @param {string} runId
 * @returns {boolean}
 */
function runRefLanded(repo, runId) {
  const ref = runRefName(runId);
  if (!gitHead(repo, ref)) return false;
  // A remote-tracking branch counts too: a run merged upstream whose local
  // landing branch was deleted is still landed.
  return git(repo, ["for-each-ref", "--contains", ref, "--format=%(refname)", "refs/heads", "refs/remotes"])
    .split("\n")
    .some((name) => name && !name.startsWith("refs/heads/faberun/"));
}

/**
 * @param {string} runDir
 * @returns {Map<string, string>} node id to status
 */
function nodeStatuses(runDir) {
  /** @type {Map<string, string>} */
  const statuses = new Map();
  for (const name of readdirSync(join(runDir, "nodes")).filter((entry) => entry.endsWith(".json"))) {
    const snapshot = JSON.parse(readFileSync(join(runDir, "nodes", name), "utf8"));
    statuses.set(String(snapshot.id ?? name.replace(/\.json$/u, "")), String(snapshot.status));
  }
  return statuses;
}

/**
 * Why a settled run that never landed in its own name is finished with, or
 * null: the operator superseded it, its campaign is closed, or a run the
 * campaign registered after it finished every node it left unfinished.
 *
 * @param {string} runsDir
 * @param {string} runId
 * @returns {string|null}
 */
function abandonedReason(runsDir, runId) {
  let campaignId;
  try {
    campaignId = JSON.parse(readFileSync(join(runsDir, runId, "contract.json"), "utf8")).campaignId;
  } catch {
    // No readable contract: nothing names the campaign, so nothing proves the run was replaced.
    return null;
  }
  if (typeof campaignId !== "string" || !campaignId) return null;
  const campaignPath = campaignDir(runsDir, campaignId);
  if (!existsSync(campaignPath)) return null;
  const campaign = readCampaign(campaignPath);
  if (campaign.status === "closed") return "campaign closed";
  if (supersededRunIds(campaignPath).has(runId)) return "superseded";
  const unfinished = [...nodeStatuses(join(runsDir, runId))].filter(([, status]) => !SUCCESS.has(status)).map(([id]) => id);
  if (!unfinished.length) return null;
  const later = campaign.linkedRunIds.slice(campaign.linkedRunIds.indexOf(runId) + 1);
  const redone = new Set();
  for (const other of later) {
    if (!existsSync(join(runsDir, other, "nodes"))) continue;
    for (const [id, status] of nodeStatuses(join(runsDir, other))) if (SUCCESS.has(status)) redone.add(id);
  }
  return unfinished.every((id) => redone.has(id)) ? "redone by a later run" : null;
}

/**
 * @param {string} runDir
 * @returns {boolean}
 */
function allNodesSettled(runDir) {
  const names = readdirSync(join(runDir, "nodes")).filter((name) => name.endsWith(".json"));
  return names.length > 0 && names.every((name) => SETTLED.has(JSON.parse(readFileSync(join(runDir, "nodes", name), "utf8")).status));
}

/**
 * Release the attempt worktrees of every run that no controller holds, whose
 * nodes have all settled, and that is finished with: its run ref is on a
 * branch of the operator's (local or remote-tracking), or `abandonedReason`
 * names why it never will be.
 * `releaseRunWorktrees` keeps each attempt's HEAD and uncommitted delta under
 * `refs/faberun-archive/`, so a released attempt can still be recovered.
 * The attempt branches of the same run go with them (AP21): a released
 * worktree deletes only the branch it had checked out, so a run that tried
 * three times kept three. `parked` also takes a run with a blocked or exhausted node: only on the
 * operator's word, because a resume that re-judges an attempt reads its
 * worktree, and only the operator knows the run was superseded.
 *
 * @param {string} repo
 * @param {string} runsDir
 * @param {{parked?: boolean}} [options]
 * @returns {PrunedRun[]}
 */
export function pruneIntegratedRunWorktrees(repo, runsDir, options = {}) {
  /** @type {PrunedRun[]} */
  const pruned = [];
  for (const run of describeRuns(runsDir)) {
    if (run.hasActiveController) continue;
    const runId = basename(run.path);
    if (!existsSync(join(run.path, "nodes")) || !allNodesSettled(run.path)) continue;
    const landed = (run.allNodesTerminal || options.parked === true) && runRefLanded(repo, runId);
    const reason = landed ? "landed" : abandonedReason(runsDir, runId);
    if (reason === null) continue;
    // The branch sweep is not gated on the worktree root: the run whose
    // worktrees an earlier prune already released is exactly the run whose
    // attempt branches are still there (AP21).
    const runDir = join(runsDir, runId);
    const released = existsSync(worktreeRoot(runDir, runId)) ? releaseRunWorktrees(repo, runDir, runId) : { removed: 0, archived: [] };
    const branches = releaseAttemptBranches(repo, runId);
    if (released.removed === 0 && branches.length === 0) continue;
    pruned.push({ runId, ...released, branches, reason });
  }
  return pruned;
}
