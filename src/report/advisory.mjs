/**
 * Judge findings on a node the gate accepted: how many, and the line that
 * names them. Its own module because STATUS (`render.mjs`) and the closing
 * report (`final.mjs`) must agree on which nodes have advisories and say it in
 * the same words.
 */
import { SUCCESS } from "../engine/prompts.mjs";

/** @typedef {import("../contract/index.mjs").NodeSnapshot} NodeSnapshot */

/**
 * How many judge findings a node carries that did not stop it. Zero for a node
 * the gate rejected — there the findings are the rejection, not an aside.
 *
 * @param {NodeSnapshot} node
 * @returns {number}
 */
export function advisoryFindingCount(node) {
  // Only an accepted node has advisories. Measured 2026-12-19: a node retrying
  // after a red verification printed "running with 1 judge finding below the
  // gate's threshold (critical)" -- the finding was the failure being retried.
  if (!SUCCESS.has(node.status)) return 0;
  return node.gate?.findings?.length ?? 0;
}

/**
 * The "Needs you" line for an accepted node that carries judge findings. The
 * severity is the highest finding's, not the gate's threshold: the gate let the
 * node through, so whatever the severity, it was not one the gate blocks on.
 *
 * @param {string} id @param {string} status @param {number} count @param {string|undefined} maxSeverity
 * @returns {string}
 */
export function advisoryLine(id, status, count, maxSeverity) {
  return `- [~] ${id}: accepted (${status}) with ${count} judge ${count === 1 ? "finding" : "findings"} the gate did not block on (highest severity: ${maxSeverity ?? "unknown"}). Read them with \`faberun findings\`.`;
}
