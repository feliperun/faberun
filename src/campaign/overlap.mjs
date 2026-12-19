/**
 * Two runs of one campaign working the same nodes. Its own module because the
 * check reads other runs' node snapshots, which no launch path otherwise does,
 * and because `prune` reads the same superseded record to know which parked
 * runs it may reclaim.
 *
 * Measured 2026-12-19: while one run sat parked on an exhausted node, a second
 * session registered a contract with the same node ids on the same base and
 * launched it. Nothing warned; the campaign then carried two unfinished runs
 * claiming the same work, and only one of them could ever land. A launch now
 * refuses that unless the operator names the run it replaces.
 */
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendJournal, readJournal } from "./journal.mjs";
import { listNodeSnapshots, readNodeSnapshot } from "../run/node-store.mjs";
import { SUCCESS } from "../engine/prompts.mjs";

/**
 * Run ids the campaign journal records as replaced by a later run.
 *
 * @param {string} campaignPath
 * @returns {Set<string>}
 */
export function supersededRunIds(campaignPath) {
  return new Set(readJournal(campaignPath)
    .filter((entry) => entry.type === "run.superseded")
    .map((entry) => String(entry.runId)));
}

/**
 * The campaign's other runs that still have an unfinished node with one of
 * `nodeIds`. A canceled run and a run already superseded are finished with.
 *
 * @param {string} runsDir
 * @param {{path: string, campaign: {linkedRunIds: string[]}}} campaign
 * @param {string} runId the run about to launch
 * @param {string[]} nodeIds
 * @returns {Array<{runId: string, nodes: string[]}>}
 */
export function overlappingRuns(runsDir, campaign, runId, nodeIds) {
  const superseded = supersededRunIds(campaign.path);
  const wanted = new Set(nodeIds);
  /** @type {Array<{runId: string, nodes: string[]}>} */
  const overlaps = [];
  for (const other of campaign.campaign.linkedRunIds) {
    if (other === runId || superseded.has(other)) continue;
    const runDir = join(runsDir, other);
    if (!existsSync(runDir) || existsSync(join(runDir, "cancel.request.json"))) continue;
    const nodes = listNodeSnapshots(runDir)
      .map((name) => name.replace(/\.json$/u, ""))
      .filter((id) => wanted.has(id))
      .filter((id) => {
        try {
          return !SUCCESS.has(String(readNodeSnapshot(runDir, id)?.status));
        } catch {
          // A snapshot caught mid-write is a live run's node: unfinished.
          return true;
        }
      });
    if (nodes.length) overlaps.push({ runId: other, nodes });
  }
  return overlaps;
}

/**
 * Refuse a launch that would work the same nodes as an unfinished run of the
 * same campaign, unless each such run is named in `supersede`; record every
 * named run as superseded so neither this check nor `prune` counts it again.
 *
 * @param {string} runsDir
 * @param {{path: string, campaign: {id: string, linkedRunIds: string[]}}} campaign
 * @param {string} runId
 * @param {string[]} nodeIds
 * @param {string[]} supersede
 * @returns {void}
 */
export function assertNoOverlappingRun(runsDir, campaign, runId, nodeIds, supersede) {
  const unknown = supersede.filter((id) => !campaign.campaign.linkedRunIds.includes(id));
  if (unknown.length) throw new Error(`--supersede names a run campaign ${campaign.campaign.id} does not have: ${unknown.join(", ")}`);
  const blocking = overlappingRuns(runsDir, campaign, runId, nodeIds).filter((overlap) => !supersede.includes(overlap.runId));
  if (blocking.length) {
    const list = blocking.map((overlap) => `${overlap.runId} (${overlap.nodes.join(", ")})`).join("; ");
    throw new Error(`campaign ${campaign.campaign.id} already has an unfinished run working the same nodes: ${list}. Resume or cancel it, or pass --supersede <run-id> to replace it`);
  }
  for (const id of supersede) {
    appendJournal(campaign.path, { type: "run.superseded", at: new Date().toISOString(), eventId: randomUUID(), runId: id, by: runId });
  }
}
