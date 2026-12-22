/**
 * Correcting a stopped node inside its own run (`resume --amend`).
 *
 * A frozen contract is what makes a run resumable, and it also froze its
 * author's mistakes: a wrong command, a file missing from the scope or a worker
 * out of quota could only be corrected by a new run. Measured 2026-12-21 on a
 * downstream campaign: 8 of 22 stops were the contract, the environment or the
 * operator, and 3 a spent quota. The operator names what changes in a file, the
 * whole contract is validated again with it, and what it was before stays in
 * `amendments.jsonl`.
 *
 * An amendment that leaves the worker's task alone keeps its work: the node is
 * verified again where it stands, and no worker is paid to redo it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertObject, rejectUnknown } from "../contract/assert.mjs";
import { validateContractForLaunch } from "../campaign/chain.mjs";
import { attemptWorkspace, runRefName } from "../repo/worktree.mjs";
import { replacePacketInContract } from "../repo/scope-closure.mjs";
import { appendJsonl, writeJsonAtomic } from "../run/store.mjs";
import { errorMessage } from "../util.mjs";
import { isUnknownEffectStop } from "./retry.mjs";

/** @typedef {import("../contract/index.mjs").NodeSnapshot} NodeSnapshot */
/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */

/** What of the packet an amendment may replace, each field whole. */
const PACKET_FIELDS = ["verification", "readFiles", "writeFiles", "writeRoots", "instructions"];
/** The verification sets every node shares, so changing one changes it for every node still to run. */
const CONTRACT_FIELDS = ["sharedVerification", "finalVerification"];
const NODE_FIELDS = ["timeoutSec", "maxTurns"];
/** The runtime a role runs on, by a name the contract or this file's `runtimes` declares. */
const ROLES = /** @type {const} */ (["worker", "judge"]);
const FIELDS = new Set([...PACKET_FIELDS, ...CONTRACT_FIELDS, ...NODE_FIELDS, ...ROLES, "runtimes"]);
/** Fields that say how the work is proved, not what it is. */
const PROOF_FIELDS = new Set(["verification", ...CONTRACT_FIELDS]);
/** Fields whose change calls for a new worker attempt. */
const WORK_FIELDS = new Set(["readFiles", "writeFiles", "writeRoots", "instructions", "maxTurns", "worker"]);

/**
 * Apply one amendment file to a stopped node, or throw with nothing written.
 *
 * @param {{contract: ValidatedContract, contractPath: string, runDir: string, nodeId: string, state: NodeSnapshot|undefined, path: string}} options
 * @returns {{contract: ValidatedContract, action: "retry"|"rejudge"|null}} the
 *   validated contract, and what the resume does with the node: `rejudge` keeps
 *   the worker's result, null leaves a node that never started to its turn
 */
export function amendStoppedNode({ contract, contractPath, runDir, nodeId, state, path }) {
  const node = contract.nodes.find((item) => item.id === nodeId);
  if (!node || !state) throw new Error(`unknown node id: ${nodeId}`);
  if (["running", "done", "no-op"].includes(state.status)) throw new Error(`node ${nodeId} is ${state.status}, so it cannot be amended`);
  if (isUnknownEffectStop(state)) throw new Error(`node ${nodeId} has an unknown workspace effect; acknowledge it with --reconcile first`);
  const patch = readPatch(path);
  const raw = JSON.parse(readFileSync(contractPath, "utf8"));
  const frozen = raw.nodes.find((/** @type {{id: string}} */ item) => item.id === nodeId);
  const pick = (/** @type {readonly string[]} */ fields) => Object.fromEntries(fields.filter((field) => patch[field] !== undefined).map((field) => [field, patch[field]]));
  const candidate = /** @type {any} */ (replacePacketInContract(raw, nodeId, { ...frozen.taskPacket, ...pick(PACKET_FIELDS) }));
  const record = candidate.nodes.find((/** @type {{id: string}} */ item) => item.id === nodeId);
  Object.assign(candidate, pick(CONTRACT_FIELDS));
  Object.assign(record, pick(NODE_FIELDS));
  for (const [id, runtime] of Object.entries(/** @type {Record<string, unknown>} */ (patch.runtimes ?? {}))) {
    if (candidate.runtimes[id]) throw new Error(`amendment ${path}: runtimes.${id} is already declared; other nodes run on it, so add a new id`);
    candidate.runtimes[id] = runtime;
  }
  if (patch.worker !== undefined) record.runtime = patch.worker;
  if (patch.judge !== undefined) record.gate = { ...record.gate, runtime: patch.judge };
  // Against the run's own head: a scope may name files an earlier node of this
  // run created, which the operator's checkout does not have.
  const amended = validateContractForLaunch(candidate, contractPath, { repo: contract.cwd, baseRef: runRefName(contract.id) });
  const replacement = /** @type {import("../contract/index.mjs").ValidatedNode} */ (amended.nodes.find((item) => item.id === nodeId));
  record.packetHash = replacement.packetHash;

  const fields = Object.keys(patch);
  appendJsonl(join(runDir, "amendments.jsonl"), {
    schemaVersion: 1,
    at: new Date().toISOString(),
    node: nodeId,
    attempt: state.attempt,
    stoppedBy: state.error?.code ?? null,
    fields,
    before: Object.fromEntries(fields.filter((field) => field !== "runtimes").map((field) => [field, valueBefore(raw, frozen, field)])),
    after: patch,
  });
  writeJsonAtomic(contractPath, candidate);

  state.packetHash = replacement.packetHash;
  state.sourceIdentity = replacement.sourceIdentity;
  if (fields.some((field) => PROOF_FIELDS.has(field))) state.verification = null;
  for (const role of ROLES) if (patch[role] !== undefined) routeTo(state, role, /** @type {string} */ (patch[role]));
  if (state.status === "pending") return { contract: amended, action: null };
  const kept = /** @type {{status?: string}|null} */ (state.result)?.status === "done" && existsSync(attemptWorkspace(state) ?? "") && !fields.some((field) => WORK_FIELDS.has(field));
  return { contract: amended, action: kept ? "rejudge" : "retry" };
}

/** @param {string} path @returns {Record<string, unknown>} */
function readPatch(path) {
  let patch;
  try {
    patch = JSON.parse(readFileSync(resolve(path), "utf8"));
  } catch (error) {
    throw new Error(`cannot read amendment ${path}: ${errorMessage(error)}`);
  }
  assertObject(patch, `amendment ${path}`);
  rejectUnknown(patch, FIELDS, `amendment ${path}`);
  if (!Object.keys(patch).length) throw new Error(`amendment ${path} changes nothing`);
  return patch;
}

/** @param {any} raw @param {any} frozen @param {string} field @returns {unknown} */
function valueBefore(raw, frozen, field) {
  if (PACKET_FIELDS.includes(field)) return frozen.taskPacket[field] ?? null;
  if (CONTRACT_FIELDS.includes(field)) return raw[field] ?? null;
  if (field === "worker") return frozen.runtime ?? raw.runtimeDefaults?.worker ?? null;
  if (field === "judge") return frozen.gate?.runtime ?? raw.runtimeDefaults?.judge ?? null;
  return frozen[field] ?? null;
}

/**
 * Send the node's next turn of a role to a named runtime. An override, because
 * a node otherwise prefers the runtime its previous attempt ran on; what the
 * routing knew of the runtimes it exhausted goes with them.
 *
 * @param {NodeSnapshot} state
 * @param {"worker"|"judge"} role
 * @param {string} runtime
 */
function routeTo(state, role, runtime) {
  const { tierExhaustion, judgeList, ...routing } = /** @type {Record<string, any>} */ (state.routing ?? { history: [] });
  state.routing = /** @type {NodeSnapshot["routing"]} */ ({
    ...routing,
    ...(role === "worker" && judgeList ? { judgeList } : {}),
    currentOverride: { at: new Date().toISOString(), role, runtime, reason: "resume --amend" },
    ...(routing.assignments ? { assignments: { ...routing.assignments, [role]: runtime } } : {}),
  });
}
