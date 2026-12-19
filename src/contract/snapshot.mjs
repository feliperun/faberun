/**
 * Everything the controller persists and reads back: run metadata, a node
 * snapshot, a transition event, and the nested records inside them (invocations,
 * gate results, routing, worktree, scope, usage).
 *
 * Validated on the way in *and* on the way out. A snapshot written by an earlier
 * controller version, or hand-edited between runs, is refused by name rather
 * than half-understood -- the whole point of a resumable run is that what is on
 * disk is trustworthy or loudly not.
 */
import { Buffer } from "node:buffer";
import { MAX_SCOPE_FINDING_PATHS } from "./scope-findings.mjs";
import { JUDGE_LIMITS } from "./judge-envelope.mjs";
import { REVIEW_MODES } from "./review-modes.mjs";
import { SAME_VENDOR_REVIEW_MODE } from "./judge-independence.mjs";
import { assertObject, boundedString, nonNegativeInteger, nonNegativeNumber, positiveInteger, positiveNumber, rejectUnknown, requireId, requireInteger, requirePacketHash, requireString, requireTimestamp } from "./assert.mjs";
import { stableJson } from "../util.mjs";
import { isAbsolute } from "node:path";
import { validateCompleteSourceIdentity, validateSourceIdentity } from "../repo/source-identity.mjs";
import { validateMetadata } from "./schema-version.mjs";
import { validateSnapshotRuntime } from "./runtime.mjs";
import { validateVerificationSnapshot } from "./final-verification.mjs";
import { validateWorkerResult } from "./worker-result.mjs";

/** @typedef {import("./index.mjs").EventRecord} EventRecord */
/** @typedef {import("../notify/index.mjs").JsonObject} JsonObject */
/** @typedef {import("./index.mjs").NodeSnapshot} NodeSnapshot */
/** @typedef {import("./index.mjs").RunMetadata} RunMetadata */
/** @typedef {import("./index.mjs").ValidatedNode} ValidatedNode */

/** Hard byte ceiling for an operator's answer text, enforced where it is accepted. */
export const OPERATOR_ANSWER_MAX_BYTES = 8 * 1024;

/** Hard ceiling for the failure evidence of a `Previous attempt` section, in bytes. */
export const PREVIOUS_ATTEMPT_EVIDENCE_MAX_BYTES = 8 * 1024;

/**
 * The whole persisted `Previous attempt` section: the bounded evidence, then
 * the operator's answer carried whole under its heading (engine/retry.mjs).
 */
const PREVIOUS_ATTEMPT_MAX_BYTES = PREVIOUS_ATTEMPT_EVIDENCE_MAX_BYTES + OPERATOR_ANSWER_MAX_BYTES + 64;

const GATE_VERDICTS = new Set(["pass", "fail", "invalid_judge_output"]);
const NODE_STATUSES = new Set(["pending", "running", "done", "no-op", "blocked", "failed", "exhausted", "stalled", "canceled"]);
const NODE_PHASES = new Set(["waiting", "worker", "judge", "complete", "dependency", "canceled"]);
const GATE_RESULT_FIELDS = new Set(["verdict", "maxSeverity", "summary", "findings"]);
const FINDING_FIELDS = new Set(["severity", "item", "description", "evidence"]);
const ERROR_FIELDS = new Set(["code", "message", "exhaustedUntil"]);
const USAGE_FIELDS = new Set(["inputTokens", "outputTokens", "cacheReadInputTokens"]);
const MAX_ROUTING_HISTORY = 64;
/**
 * @param {JsonObject} value
 * @param {{requireSourceIdentity?: boolean}} options
 * @returns {RunMetadata}
 */
export function validateRunMetadata(value, options = {}) {
  assertObject(value, "run metadata");
  rejectUnknown(value, new Set([
    "schemaVersion", "contractVersion", "pid", "processStartToken", "startedAt", "sourceIdentity",
    "controllerIdentity", "identityWarnings", "integrationRef", "relaunchCount", "lastRelaunchProgressAt", "attention",
    "contractDigest", "scopeDecision", "autoRetries",
  ]), "run metadata");
  validateMetadata(value, "run metadata");
  requireInteger(value.pid, "run metadata.pid");
  if (value.processStartToken !== undefined && value.processStartToken !== null) requireString(value.processStartToken, "run metadata.processStartToken");
  requireString(value.startedAt, "run metadata.startedAt");
  if (value.integrationRef !== undefined) requireString(value.integrationRef, "run metadata.integrationRef");
  // The controller snapshot a run was launched from: a path plus the sha of
  // its executable bytes, verified before the next chain node launches N+1.
  if (value.controllerIdentity !== undefined) {
    assertObject(value.controllerIdentity, "run metadata.controllerIdentity");
    rejectUnknown(/** @type {JsonObject} */ (value.controllerIdentity), new Set(["path", "sha"]), "run metadata.controllerIdentity");
    const controllerIdentity = /** @type {JsonObject} */ (value.controllerIdentity);
    requireString(controllerIdentity.path, "run metadata.controllerIdentity.path");
    requirePacketHash(controllerIdentity.sha, "run metadata.controllerIdentity.sha");
  }
  // The supervisor's no-progress relaunch guard is durable in run.json: an
  // in-memory counter resets whenever the supervisor restarts, which is an
  // endless dispatch storm rather than a guard.
  if (value.relaunchCount !== undefined) nonNegativeInteger(value.relaunchCount, "run metadata.relaunchCount");
  if (value.lastRelaunchProgressAt !== undefined && value.lastRelaunchProgressAt !== null) requireTimestamp(value.lastRelaunchProgressAt, "run metadata.lastRelaunchProgressAt");
  if (value.attention !== undefined && value.attention !== null) {
    assertObject(value.attention, "run metadata.attention");
    rejectUnknown(/** @type {JsonObject} */ (value.attention), new Set(["code", "message", "at"]), "run metadata.attention");
    const attention = /** @type {JsonObject} */ (value.attention);
    requireString(attention.code, "run metadata.attention.code");
    requireString(attention.message, "run metadata.attention.message");
    requireTimestamp(attention.at, "run metadata.attention.at");
  }
  validateSourceIdentity(value.sourceIdentity, "run metadata.sourceIdentity", { kind: "run" });
  if (value.identityWarnings !== undefined) {
    if (!Array.isArray(value.identityWarnings) || value.identityWarnings.length > 8) {
      throw new TypeError("run metadata.identityWarnings must be an array of at most 8 strings");
    }
    for (const [index, warning] of value.identityWarnings.entries()) {
      if (typeof warning !== "string" || !warning.trim() || Buffer.byteLength(warning, "utf8") > 1024) {
        throw new TypeError(`run metadata.identityWarnings[${index}] must be a string of at most 1024 bytes`);
      }
    }
  }
  // The contract the run was launched with, frozen as a digest, and the scope
  // decision that authoring made against the then-current tree. A persisted
  // load compares its recomputed digest against the first; both survive every
  // metadata rewrite because they live on the fixed field list.
  if (value.contractDigest !== undefined) requirePacketHash(value.contractDigest, "run metadata.contractDigest");
  if (value.scopeDecision !== undefined) {
    assertObject(value.scopeDecision, "run metadata.scopeDecision");
    rejectUnknown(/** @type {JsonObject} */ (value.scopeDecision), new Set(["at", "base", "dirtyTreeFingerprint"]), "run metadata.scopeDecision");
    const scopeDecision = /** @type {JsonObject} */ (value.scopeDecision);
    requireTimestamp(scopeDecision.at, "run metadata.scopeDecision.at");
    if (scopeDecision.base !== null) requireString(scopeDecision.base, "run metadata.scopeDecision.base");
    if (scopeDecision.dirtyTreeFingerprint !== null) requireString(scopeDecision.dirtyTreeFingerprint, "run metadata.scopeDecision.dirtyTreeFingerprint");
  }
  // The one-shot automatic-retry ledger: node id to the code it retried and
  // when. It lives in run.json so a controller restart cannot grant a second.
  if (value.autoRetries !== undefined) {
    assertObject(value.autoRetries, "run metadata.autoRetries");
    for (const [nodeId, entry] of Object.entries(/** @type {JsonObject} */ (value.autoRetries))) {
      requireId(nodeId, "run metadata.autoRetries node id");
      assertObject(entry, `run metadata.autoRetries.${nodeId}`);
      rejectUnknown(/** @type {JsonObject} */ (entry), new Set(["code", "at"]), `run metadata.autoRetries.${nodeId}`);
      requireString(/** @type {JsonObject} */ (entry).code, `run metadata.autoRetries.${nodeId}.code`);
      requireTimestamp(/** @type {JsonObject} */ (entry).at, `run metadata.autoRetries.${nodeId}.at`);
    }
  }
  if (options.requireSourceIdentity) validateCompleteSourceIdentity(/** @type {JsonObject} */ (value.sourceIdentity));
  return /** @type {RunMetadata} */ (value);
}
/**
 * @param {JsonObject} value
 * @param {ValidatedNode|null} expectedNode
 * @returns {NodeSnapshot}
 */
export function validateNodeSnapshot(value, expectedNode = null) {
  assertObject(value, "node snapshot");
  rejectUnknown(value, new Set([
    "schemaVersion", "contractVersion", "id", "type", "sourceIdentity", "packetHash", "status", "phase",
    "attempt", "revisions", "judgeFailures", "requirementIds", "runtime", "blockedBy", "startedAt", "updatedAt", "result", "gate", "error", "usage",
    "costUsd", "routing", "progress", "worktree", "invocations", "executionOverrides", "verification", "scope",
    "scopeFindings", "verificationArtifacts", "revertedPaths", "review", "previousAttempt", "sessionPolicy", "integratedHead", "declaredReadBytes",
    "sameProviderReview",
  ]), "node snapshot");
  validateMetadata(value, "node snapshot");
  requireId(value.id, "node snapshot.id");
  requireString(value.type, "node snapshot.type");
  if (!NODE_STATUSES.has(/** @type {string} */ (value.status))) throw new TypeError("node snapshot.status is invalid");
  if (!NODE_PHASES.has(/** @type {string} */ (value.phase))) throw new TypeError("node snapshot.phase is invalid");
  nonNegativeInteger(value.attempt, "node snapshot.attempt");
  nonNegativeInteger(value.revisions, "node snapshot.revisions");
  if (value.judgeFailures !== undefined) nonNegativeInteger(value.judgeFailures, "node snapshot.judgeFailures");
  // The phase requirement ids the engine stamped onto the node when its result
  // was accepted; optional on read so snapshots written before the stamp load
  // unchanged.
  if (value.requirementIds !== undefined) validateRequirementIdList(value.requirementIds, "node snapshot.requirementIds");
  // The review mode that governed the attempt's gate, recorded so a status
  // surface can tell an advisory finding from a below-threshold blocking one.
  if (value.review !== undefined && !REVIEW_MODES.has(/** @type {string} */ (value.review))) {
    throw new TypeError("node snapshot.review is invalid");
  }
  // R20: whether this attempt's judge was admitted under same-vendor mode,
  // stamped by `startJudge` from the contract's own `sameProviderReview`.
  if (value.sameProviderReview !== undefined && typeof value.sameProviderReview !== "boolean") {
    throw new TypeError("node snapshot.sameProviderReview must be a boolean");
  }
  requirePacketHash(value.packetHash, "node snapshot.packetHash");
  validateSourceIdentity(value.sourceIdentity, "node snapshot.sourceIdentity", { kind: "node" });
  if (value.integratedHead !== undefined && value.integratedHead !== null) boundedString(value.integratedHead, "node snapshot.integratedHead", 256);
  const sourceIdentity = /** @type {JsonObject} */ (value.sourceIdentity);
  requireId(sourceIdentity.contractId, "node snapshot.sourceIdentity.contractId");
  requireId(sourceIdentity.nodeId, "node snapshot.sourceIdentity.nodeId");
  validateSnapshotRuntime(value.runtime, "node snapshot.runtime");
  if (!Array.isArray(value.blockedBy) || (/** @type {unknown[]} */ (value.blockedBy)).some((id) => {
    requireId(id, "node snapshot.blockedBy item");
    return false;
  })) {
    throw new TypeError("node snapshot.blockedBy must be an array of ids");
  }
  if (value.startedAt !== null) requireTimestamp(value.startedAt, "node snapshot.startedAt");
  requireTimestamp(value.updatedAt, "node snapshot.updatedAt");
  if (value.result !== null) {
    validateWorkerResult(/** @type {Record<string, unknown>} */ (value.result));
  }
  validateGateResult(value.gate, "node snapshot.gate");
  validateSnapshotError(value.error, "node snapshot.error");
  if (value.usage !== undefined) validateUsage(value.usage, "node snapshot.usage");
  if (value.costUsd !== undefined) nonNegativeNumber(value.costUsd, "node snapshot.costUsd");
  // The summed byte size of the node's declared readFiles in the attempt
  // worktree at dispatch time -- the one quantity the controller can measure
  // about a packet's reference load, since the worker reads the files itself.
  if (value.declaredReadBytes !== undefined && value.declaredReadBytes !== null) {
    nonNegativeInteger(value.declaredReadBytes, "node snapshot.declaredReadBytes");
  }
  if (value.routing !== undefined && value.routing !== null) validateRoutingState(value.routing, "node snapshot.routing");
  if (value.progress !== undefined && value.progress !== null) validateProgressState(value.progress, "node snapshot.progress");
  if (value.worktree !== undefined && value.worktree !== null) validateWorktreeState(value.worktree, "node snapshot.worktree");
  if (value.invocations !== undefined) validateInvocations(value.invocations, "node snapshot.invocations");
  if (value.executionOverrides !== undefined) validateExecutionOverrides(value.executionOverrides, "node snapshot.executionOverrides");
  if (value.verification !== undefined && value.verification !== null) validateVerificationSnapshot(value.verification);
  if (value.scope !== undefined && value.scope !== null) validateScopeSnapshot(value.scope);
  if (value.scopeFindings !== undefined && value.scopeFindings !== null) validateScopeFindings(value.scopeFindings);
  if (value.verificationArtifacts !== undefined) validatePathList(value.verificationArtifacts, "node snapshot.verificationArtifacts");
  if (value.revertedPaths !== undefined) validatePathList(value.revertedPaths, "node snapshot.revertedPaths");
  // The session policy a rejection decision leaves for the dispatch that will
  // run the retry. It is persisted because the decision can hand the node back
  // to the scheduler, whose own `startWorker` call carries no argument; without
  // it `phaseInvocationPlan` would rediscover the prior compatible continuation
  // from the ledger and re-read the failed transcript (phase 6).
  if (value.sessionPolicy !== undefined && value.sessionPolicy !== null) validateSessionPolicy(value.sessionPolicy, "node snapshot.sessionPolicy");
  // The bounded `Previous attempt` section a retry in place attaches to the
  // re-dispatched attempt's worker and judge prompts (retry.mjs renders it).
  if (value.previousAttempt !== undefined) {
    if (typeof value.previousAttempt !== "string" || !value.previousAttempt.trim()) {
      throw new TypeError("node snapshot.previousAttempt must be a non-empty string");
    }
    if (Buffer.byteLength(value.previousAttempt, "utf8") > PREVIOUS_ATTEMPT_MAX_BYTES) throw new TypeError(`node snapshot.previousAttempt exceeds ${PREVIOUS_ATTEMPT_MAX_BYTES} bytes`);
  }
  if (expectedNode) validateSnapshotBinding(value, expectedNode);
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > 128 * 1024) throw new TypeError("node snapshot exceeds 131072 bytes");
  return /** @type {NodeSnapshot} */ (value);
}
/**
 * @param {JsonObject} value
 * @returns {EventRecord}
 */
export function validateEvent(value) {
  assertObject(value, "event");
  rejectUnknown(value, new Set([
    "schemaVersion", "contractVersion", "at", "node", "from", "to", "type", "phase", "attempt", "runtime",
    "role", "status", "currentRuntime", "errorCode", "error", "verdict", "summary", "revisions", "requirementIds", "sourceIdentity", "packetHash", "override", "recovery", "invocationId", "unexpectedPaths", "unexpectedPathCount",
  ]), "event");
  validateMetadata(value, "event");
  requireString(value.at, "event.at");
  requireId(value.node, "event.node");
  requireString(value.to, "event.to");
  if (value.type !== undefined) boundedString(value.type, "event.type", 128);
  if (value.role !== undefined && value.role !== "worker" && value.role !== "judge") throw new TypeError("event.role is invalid");
  if (value.status !== undefined && !NODE_STATUSES.has(/** @type {string} */ (value.status))) throw new TypeError("event.status is invalid");
  if (value.runtime !== undefined) requireId(value.runtime, "event.runtime");
  if (value.currentRuntime !== undefined) requireId(value.currentRuntime, "event.currentRuntime");
  if (value.errorCode !== undefined) boundedString(value.errorCode, "event.errorCode", 256);
  requireString(value.packetHash, "event.packetHash");
  validateSourceIdentity(value.sourceIdentity, "event.sourceIdentity");
  if (value.summary !== undefined && Buffer.byteLength(/** @type {string} */ (value.summary), "utf8") > 4 * 1024) {
    throw new TypeError("event.summary exceeds 4096 bytes");
  }
  if (value.unexpectedPaths !== undefined) {
    const unexpectedPaths = /** @type {unknown[]} */ (value.unexpectedPaths);
    if (!Array.isArray(value.unexpectedPaths) || unexpectedPaths.length > 64 || unexpectedPaths.some((path) => typeof path !== "string")) {
      throw new TypeError("event unexpected paths are invalid");
    }
  }
  if (value.unexpectedPathCount !== undefined) nonNegativeInteger(value.unexpectedPathCount, "event.unexpectedPathCount");
  if (value.requirementIds !== undefined) validateRequirementIdList(value.requirementIds, "event.requirementIds");
  return /** @type {EventRecord} */ (value);
}
/**
 * The requirement ids a node inherited from its phase, stamped by the engine
 * and carried beside the result on both the snapshot and the transition event.
 * Bounded like every persisted list: at most 64 ids of at most 128 bytes.
 *
 * @param {unknown} value
 * @param {string} label
 */
function validateRequirementIdList(value, label) {
  if (!Array.isArray(value) || value.length > 64) {
    throw new TypeError(`${label} must be an array of at most 64 requirement ids`);
  }
  for (const [index, id] of value.entries()) boundedString(id, `${label}[${index}]`, 128);
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateInvocations(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  const invocations = /** @type {JsonObject[]} */ (value);
  for (const [index, invocation] of invocations.entries()) {
    assertObject(invocation, `${label}[${index}]`);
    const allowed = new Set([
      "id", "pid", "processGroupId", "processStartToken", "harness", "runtimeId", "phase",
      "promptPath", "stdoutPath", "stderrPath", "startedAt", "updatedAt", "closedAt", "deadlineAt",
      "exitCode", "signal", "status", "executable", "usage", "usageEstimated", "costUsd", "costProvenance", "priorSessionCostUsd", "snapshotPath", "revision", "cycle",
      "runId", "campaignId", "planPhase", "role", "runtimeFingerprint", "model", "reasoning", "sandbox", "continuationId", "continuationMode",
      "nodeId", "attempt", "workspace", "worktreeBranch", "worktreeBaseSha", "session",
    ]);
    rejectUnknown(invocation, allowed, `${label}[${index}]`);
    requireString(invocation.id, `${label}[${index}].id`);
    requireInteger(invocation.pid, `${label}[${index}].pid`);
    if (invocation.processGroupId !== null) requireInteger(invocation.processGroupId, `${label}[${index}].processGroupId`);
    if (invocation.processStartToken !== null) requireString(invocation.processStartToken, `${label}[${index}].processStartToken`);
    requireString(invocation.harness, `${label}[${index}].harness`);
    requireString(invocation.phase, `${label}[${index}].phase`);
    requireId(invocation.runId, `${label}[${index}].runId`);
    requireId(invocation.campaignId, `${label}[${index}].campaignId`);
    if (invocation.nodeId !== undefined) requireId(invocation.nodeId, `${label}[${index}].nodeId`);
    if (invocation.attempt !== undefined) nonNegativeInteger(invocation.attempt, `${label}[${index}].attempt`);
    if (invocation.workspace !== undefined) boundedString(invocation.workspace, `${label}[${index}].workspace`, 4096);
    if (invocation.worktreeBranch !== undefined && invocation.worktreeBranch !== null) boundedString(invocation.worktreeBranch, `${label}[${index}].worktreeBranch`, 512);
    if (invocation.worktreeBaseSha !== undefined && invocation.worktreeBaseSha !== null) boundedString(invocation.worktreeBaseSha, `${label}[${index}].worktreeBaseSha`, 256);
    boundedString(invocation.planPhase, `${label}[${index}].planPhase`, 128);
    if (invocation.role !== "worker" && invocation.role !== "judge") throw new TypeError(`${label}[${index}].role is invalid`);
    boundedString(invocation.runtimeFingerprint, `${label}[${index}].runtimeFingerprint`, 128);
    requireString(invocation.model, `${label}[${index}].model`);
    if (invocation.reasoning !== null) requireString(invocation.reasoning, `${label}[${index}].reasoning`);
    if (invocation.sandbox !== null) requireString(invocation.sandbox, `${label}[${index}].sandbox`);
    if (invocation.continuationId !== null) boundedString(invocation.continuationId, `${label}[${index}].continuationId`, 512);
    if (!['fresh', 'reuse', 'rotate'].includes(/** @type {string} */ (invocation.continuationMode))) {
      throw new TypeError(`${label}[${index}].continuationMode is invalid`);
    }
    if (invocation.session !== undefined && invocation.session !== null) validateSessionLedger(invocation.session, `${label}[${index}].session`);
    if (invocation.revision !== undefined) nonNegativeInteger(invocation.revision, `${label}[${index}].revision`);
    if (invocation.cycle !== undefined) nonNegativeInteger(invocation.cycle, `${label}[${index}].cycle`);
    for (const key of ["promptPath", "stdoutPath", "stderrPath", "executable"]) {
      if (invocation[key] !== null) requireString(invocation[key], `${label}[${index}].${key}`);
    }
    if (invocation.snapshotPath !== undefined) requireString(invocation.snapshotPath, `${label}[${index}].snapshotPath`);
    for (const key of ["startedAt", "updatedAt", "deadlineAt"]) requireTimestamp(invocation[key], `${label}[${index}].${key}`);
    if (invocation.closedAt !== null) requireTimestamp(invocation.closedAt, `${label}[${index}].closedAt`);
    if (!Number.isInteger(invocation.exitCode) && invocation.exitCode !== null) throw new TypeError(`${label}[${index}].exitCode must be an integer or null`);
    if (invocation.signal !== null) requireString(invocation.signal, `${label}[${index}].signal`);
    if (! ["active", "closed", "terminated"].includes(/** @type {string} */ (invocation.status))) throw new TypeError(`${label}[${index}].status is invalid`);
    if (invocation.usage !== undefined) validateInvocationUsage(invocation.usage, `${label}[${index}].usage`);
    if (invocation.usageEstimated !== undefined && typeof invocation.usageEstimated !== "boolean") {
      throw new TypeError(`${label}[${index}].usageEstimated must be a boolean`);
    }
    if (invocation.costUsd !== undefined && invocation.costUsd !== null) nonNegativeNumber(invocation.costUsd, `${label}[${index}].costUsd`);
    if (invocation.priorSessionCostUsd !== undefined) nonNegativeNumber(invocation.priorSessionCostUsd, `${label}[${index}].priorSessionCostUsd`);
    // Provenance is only ever explicit when it is `priced`; a number costUsd
    // with no field is a harness-reported `provider`, and no costUsd is
    // `unknown`. Encoding either of those in the field would let a persisted
    // record claim a provenance it never earned.
    if (invocation.costProvenance !== undefined && invocation.costProvenance !== "priced") {
      throw new TypeError(`${label}[${index}].costProvenance must be "priced" when present`);
    }
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateInvocationUsage(value, label) {
  assertObject(value, label);
  rejectUnknown(value, USAGE_FIELDS, label);
  for (const key of USAGE_FIELDS) {
    if (value[key] !== null) nonNegativeInteger(value[key], `${label}.${key}`);
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateExecutionOverrides(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  const overrides = /** @type {JsonObject[]} */ (value);
  for (const [index, override] of overrides.entries()) {
    assertObject(override, `${label}[${index}]`);
    rejectUnknown(override, new Set(["kind", "at", "reason", "timeoutSec", "decision", "invocationId", "phase", "result", "usage", "costUsd", "text"]), `${label}[${index}]`);
    requireString(override.kind, `${label}[${index}].kind`);
    requireTimestamp(override.at, `${label}[${index}].at`);
    requireString(override.reason, `${label}[${index}].reason`);
    if (override.timeoutSec !== undefined) positiveNumber(override.timeoutSec, `${label}[${index}].timeoutSec`);
    if (override.decision !== undefined) requireString(override.decision, `${label}[${index}].decision`);
    if (override.invocationId !== undefined) requireString(override.invocationId, `${label}[${index}].invocationId`);
    if (override.phase !== undefined) requireString(override.phase, `${label}[${index}].phase`);
    if (override.result !== undefined && override.result !== null) requireString(override.result, `${label}[${index}].result`);
    if (override.usage !== undefined) validateInvocationUsage(override.usage, `${label}[${index}].usage`);
    if (override.costUsd !== undefined && override.costUsd !== null) nonNegativeNumber(override.costUsd, `${label}[${index}].costUsd`);
    if (override.text !== undefined) boundedString(override.text, `${label}[${index}].text`, OPERATOR_ANSWER_MAX_BYTES);
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateGateResult(value, label) {
  if (value === null) return;
  assertObject(value, label);
  rejectUnknown(value, GATE_RESULT_FIELDS, label);
  const verdict = value.verdict;
  const maxSeverity = value.maxSeverity;
  if (!GATE_VERDICTS.has(/** @type {string} */ (verdict))) throw new TypeError(`${label}.verdict is invalid`);
  if (!["none", "minor", "major", "critical"].includes(/** @type {string} */ (maxSeverity))) {
    throw new TypeError(`${label}.maxSeverity is invalid`);
  }
  // An invalid verdict is the record that the judge produced nothing usable:
  // it carries no finding the node could be rejected with.
  if (verdict === "invalid_judge_output" && (maxSeverity !== "none" || /** @type {unknown[]} */ (value.findings).length > 0)) {
    throw new TypeError(`${label} with verdict invalid_judge_output records no findings`);
  }
  if (typeof value.summary !== "string") throw new TypeError(`${label}.summary must be a string`);
  if (Buffer.byteLength(value.summary, "utf8") > 4 * 1024) throw new TypeError(`${label}.summary exceeds 4096 bytes`);
  if (!Array.isArray(value.findings)) throw new TypeError(`${label}.findings must be an array`);
  if (value.findings.length > 32) throw new TypeError(`${label}.findings must have at most 32 items`);
  const rank = { none: 0, minor: 1, major: 2, critical: 3 };
  let actualMax = "none";
  const findings = /** @type {JsonObject[]} */ (value.findings);
  for (const [index, finding] of findings.entries()) {
    assertObject(finding, `${label}.findings[${index}]`);
    rejectUnknown(finding, FINDING_FIELDS, `${label}.findings[${index}]`);
    const severity = finding.severity;
    if (typeof severity !== "string" || !["minor", "major", "critical"].includes(severity)) {
      throw new TypeError(`${label}.findings[${index}].severity is invalid`);
    }
    if (finding.item !== undefined) boundedString(finding.item, `${label}.findings[${index}].item`, JUDGE_LIMITS.itemBytes);
    if (typeof finding.description !== "string") {
      throw new TypeError(`${label}.findings[${index}].description must be a string`);
    }
    if (typeof finding.evidence !== "string") {
      throw new TypeError(`${label}.findings[${index}].evidence must be a string`);
    }
    if (Buffer.byteLength(finding.description, "utf8") > 2 * 1024 || Buffer.byteLength(finding.evidence, "utf8") > 4 * 1024) {
      throw new TypeError(`${label}.findings[${index}] exceeds evidence limits`);
    }
    const severityKey = /** @type {"minor"|"major"|"critical"} */ (severity);
    if (rank[severityKey] > rank[/** @type {keyof typeof rank} */ (actualMax)]) actualMax = severityKey;
  }
  if (actualMax !== maxSeverity) throw new TypeError(`${label}.maxSeverity does not match findings`);
  // An invalid verdict is not a pass, yet it records no severity either: only a
  // real fail is held to naming what it failed on. A pass may carry findings
  // below its gate's threshold; `parseJudge` holds that line at the boundary.
  if (verdict === "fail" && maxSeverity === "none") {
    throw new TypeError(`${label}.verdict and maxSeverity are inconsistent`);
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateSnapshotError(value, label) {
  if (value === null) return;
  assertObject(value, label);
  rejectUnknown(value, ERROR_FIELDS, label);
  requireString(value.code, `${label}.code`);
  requireString(value.message, `${label}.message`);
  if (value.exhaustedUntil !== undefined && value.exhaustedUntil !== null) requireTimestamp(value.exhaustedUntil, `${label}.exhaustedUntil`);
}
/**
 * The one persisted session policy: `forceFresh` starts the next dispatch in a
 * provider session of its own instead of a rediscovered continuation. Only
 * `true` is meaningful; a false or absent flag is the ordinary reuse path.
 *
 * @param {unknown} value
 * @param {string} label
 */
function validateSessionPolicy(value, label) {
  assertObject(value, label);
  rejectUnknown(value, new Set(["forceFresh"]), label);
  if (value.forceFresh !== undefined && typeof value.forceFresh !== "boolean") {
    throw new TypeError(`${label}.forceFresh must be a boolean`);
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateUsage(value, label) {
  assertObject(value, label);
  rejectUnknown(value, USAGE_FIELDS, label);
  for (const key of USAGE_FIELDS) nonNegativeInteger(value[key], `${label}.${key}`);
}
/**
 * The durable evidence of one tier-exhaustion generation: which role it
 * belongs to and which candidates were tried, each with the reset instant the
 * provider announced (null when it announced none).
 *
 * @param {unknown} value
 * @param {string} label
 */
function validateTierExhaustion(value, label) {
  assertObject(value, label);
  rejectUnknown(value, new Set(["role", "candidates"]), label);
  if (value.role !== "worker" && value.role !== "judge") throw new TypeError(`${label}.role is invalid`);
  if (!Array.isArray(value.candidates)) throw new TypeError(`${label}.candidates must be an array`);
  for (const [index, candidate] of value.candidates.entries()) {
    assertObject(candidate, `${label}.candidates[${index}]`);
    rejectUnknown(candidate, new Set(["runtimeId", "exhaustedUntil"]), `${label}.candidates[${index}]`);
    requireId(candidate.runtimeId, `${label}.candidates[${index}].runtimeId`);
    if (candidate.exhaustedUntil !== null) requireTimestamp(candidate.exhaustedUntil, `${label}.candidates[${index}].exhaustedUntil`);
  }
}
/**
 * The durable evidence of one node's ordered judge-list selection (R18): the
 * list it read, the entry it chose (null once every entry is skipped), and
 * why each earlier one was -- appended to, never replaced, across a run's
 * hop-by-hop fallback, so an entry already skipped for cause stays skipped.
 *
 * @param {unknown} value
 * @param {string} label
 */
function validateJudgeListState(value, label) {
  assertObject(value, label);
  rejectUnknown(value, new Set(["list", "chosen", "skipped"]), label);
  if (!Array.isArray(value.list) || value.list.length === 0) throw new TypeError(`${label}.list must be a non-empty array`);
  value.list.forEach((id, index) => requireId(id, `${label}.list[${index}]`));
  if (value.chosen !== null) requireId(value.chosen, `${label}.chosen`);
  if (!Array.isArray(value.skipped)) throw new TypeError(`${label}.skipped must be an array`);
  for (const [index, entry] of value.skipped.entries()) {
    assertObject(entry, `${label}.skipped[${index}]`);
    rejectUnknown(entry, new Set(["id", "reason"]), `${label}.skipped[${index}]`);
    requireId(entry.id, `${label}.skipped[${index}].id`);
    boundedString(entry.reason, `${label}.skipped[${index}].reason`, 512);
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateRoutingState(value, label) {
  assertObject(value, label);
  rejectUnknown(value, new Set(["history", "currentOverride", "assignments", "availability", "tierExhaustion", "tierExhaustionCycle", "judgeList"]), label);
  if (!Array.isArray(value.history) || value.history.length > MAX_ROUTING_HISTORY) {
    throw new TypeError(`${label}.history must be an array with at most ${MAX_ROUTING_HISTORY} items`);
  }
  for (const [index, entry] of value.history.entries()) {
    validateRoutingEntry(entry, `${label}.history[${index}]`, false);
  }
  if (value.currentOverride !== null) validateRoutingEntry(value.currentOverride, `${label}.currentOverride`, true);
  if (value.tierExhaustion !== undefined) validateTierExhaustion(value.tierExhaustion, `${label}.tierExhaustion`);
  if (value.tierExhaustionCycle !== undefined) nonNegativeInteger(value.tierExhaustionCycle, `${label}.tierExhaustionCycle`);
  if (value.judgeList !== undefined) validateJudgeListState(value.judgeList, `${label}.judgeList`);
  if (value.assignments !== undefined) {
    assertObject(value.assignments, `${label}.assignments`);
    rejectUnknown(value.assignments, new Set(["worker", "judge", "composedWorker", "composedJudge", "judgeIndependence"]), `${label}.assignments`);
    requireId(value.assignments.worker, `${label}.assignments.worker`);
    requireId(value.assignments.judge, `${label}.assignments.judge`);
    for (const key of ["composedWorker", "composedJudge"]) {
      if (value.assignments[key] !== undefined && typeof value.assignments[key] !== "boolean") throw new TypeError(`${label}.assignments.${key} must be boolean`);
    }
    // R36: the effective judge-independence mode the launch composed under,
    // recorded so a resume, brief or report reads the decision back. Only the
    // one accepted mode may be persisted; its absence is the cross-vendor
    // default.
    if (value.assignments.judgeIndependence !== undefined && value.assignments.judgeIndependence !== SAME_VENDOR_REVIEW_MODE) {
      throw new TypeError(`${label}.assignments.judgeIndependence must be "${SAME_VENDOR_REVIEW_MODE}"`);
    }
  }
  if (value.availability !== undefined) {
    assertObject(value.availability, `${label}.availability`);
    for (const [id, availability] of Object.entries(value.availability)) {
      requireId(id, `${label}.availability runtime`);
      assertObject(availability, `${label}.availability.${id}`);
      rejectUnknown(availability, new Set(["available", "exhaustedUntil", "reason"]), `${label}.availability.${id}`);
      if (typeof availability.available !== "boolean") throw new TypeError(`${label}.availability.${id}.available must be boolean`);
      if (availability.exhaustedUntil !== undefined && availability.exhaustedUntil !== null) requireTimestamp(availability.exhaustedUntil, `${label}.availability.${id}.exhaustedUntil`);
      requireString(availability.reason, `${label}.availability.${id}.reason`);
    }
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 * @param {boolean} override
 */
function validateRoutingEntry(value, label, override) {
  assertObject(value, label);
  const fields = override
    ? new Set(["at", "role", "runtime", "nextRuntime", "rule", "ruleIndex", "revision", "hop", "reason", "backoffSec", "backoffUntil", "usage", "costUsd", "costProvenance"])
    : new Set(["at", "role", "runtime", "nextRuntime", "rule", "ruleIndex", "revision", "hop", "status", "errorCode", "backoffSec", "backoffUntil", "usage", "costUsd", "costProvenance"]);
  rejectUnknown(value, fields, label);
  requireTimestamp(value.at, `${label}.at`);
  if (value.role !== "worker" && value.role !== "judge") throw new TypeError(`${label}.role is invalid`);
  requireId(value.runtime, `${label}.runtime`);
  if (value.nextRuntime !== undefined) requireId(value.nextRuntime, `${label}.nextRuntime`);
  if (value.rule !== undefined) nonNegativeInteger(value.rule, `${label}.rule`);
  if (value.ruleIndex !== undefined) nonNegativeInteger(value.ruleIndex, `${label}.ruleIndex`);
  if (value.revision !== undefined) nonNegativeInteger(value.revision, `${label}.revision`);
  if (value.hop !== undefined) nonNegativeInteger(value.hop, `${label}.hop`);
  if (override) {
    boundedString(value.reason, `${label}.reason`, 2 * 1024);
  } else {
    if (value.status !== undefined && !NODE_STATUSES.has(/** @type {string} */ (value.status))) {
      throw new TypeError(`${label}.status is invalid`);
    }
    if (value.errorCode !== undefined) boundedString(value.errorCode, `${label}.errorCode`, 256);
  }
  if (value.backoffSec !== undefined) nonNegativeNumber(value.backoffSec, `${label}.backoffSec`);
  if (value.backoffUntil !== undefined) requireTimestamp(value.backoffUntil, `${label}.backoffUntil`);
  if (value.usage !== undefined) validateInvocationUsage(value.usage, `${label}.usage`);
  if (value.costUsd !== undefined && value.costUsd !== null) nonNegativeNumber(value.costUsd, `${label}.costUsd`);
  // Provenance is explicit only when it is `priced`; a provider-reported
  // number leaves the field absent in a routing entry, exactly as it does on
  // an invocation.
  if (value.costProvenance !== undefined && value.costProvenance !== "priced") {
    throw new TypeError(`${label}.costProvenance must be "priced" when present`);
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateProgressState(value, label) {
  assertObject(value, label);
  rejectUnknown(value, new Set(["revision", "heartbeatCount", "dryHeartbeatCount", "progressSignature", "lastHeartbeatAt", "lastProgressAt", "nextCheckAt"]), label);
  if (value.revision !== undefined) nonNegativeInteger(value.revision, `${label}.revision`);
  const heartbeatCount = nonNegativeInteger(value.heartbeatCount, `${label}.heartbeatCount`);
  const dryHeartbeatCount = nonNegativeInteger(value.dryHeartbeatCount, `${label}.dryHeartbeatCount`);
  if (dryHeartbeatCount > heartbeatCount) throw new TypeError(`${label}.dryHeartbeatCount cannot exceed heartbeatCount`);
  if (heartbeatCount > 1_000_000 || dryHeartbeatCount > 1_000_000) throw new TypeError(`${label} heartbeat counts are out of bounds`);
  if (value.lastHeartbeatAt !== null) requireTimestamp(value.lastHeartbeatAt, `${label}.lastHeartbeatAt`);
  if (value.lastProgressAt !== null) requireTimestamp(value.lastProgressAt, `${label}.lastProgressAt`);
  if (value.progressSignature !== undefined && value.progressSignature !== null) boundedString(value.progressSignature, `${label}.progressSignature`, 256);
  if (value.nextCheckAt !== undefined && value.nextCheckAt !== null) requireTimestamp(value.nextCheckAt, `${label}.nextCheckAt`);
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateWorktreeState(value, label) {
  assertObject(value, label);
  rejectUnknown(value, new Set(["status", "path", "branch", "commit", "baseSha", "sealedSha", "sealError", "previousAttempt"]), label);
  if (!["unassigned", "provisioning", "ready", "failed", "removed"].includes(/** @type {string} */ (value.status))) {
    throw new TypeError(`${label}.status is invalid`);
  }
  for (const [key, maxBytes] of /** @type {[string, number][]} */ ([['path', 4096], ['branch', 512], ['commit', 256], ['baseSha', 256], ['sealedSha', 256], ['sealError', 1024]])) {
    if (value[key] !== undefined && value[key] !== null) boundedString(value[key], `${label}.${key}`, maxBytes);
  }
  if (value.previousAttempt !== undefined && value.previousAttempt !== null) positiveInteger(value.previousAttempt, `${label}.previousAttempt`);
}
/**
 * @param {JsonObject} value
 * @param {ValidatedNode} node
 */
function validateSnapshotBinding(value, node) {
  if (value.id !== node.id) throw new TypeError(`node snapshot.id does not match contract node ${node.id}`);
  if (value.type !== node.type) throw new TypeError(`node snapshot.type does not match contract node ${node.id}`);
  if (value.packetHash !== node.packetHash) throw new TypeError(`node snapshot.packetHash does not match contract node ${node.id}`);
  if (stableJson(value.sourceIdentity) !== stableJson(node.sourceIdentity)) {
    throw new TypeError(`node snapshot.sourceIdentity does not match contract node ${node.id}`);
  }
}
/**
 * @param {unknown} value
 */
function validateScopeSnapshot(value) {
  assertObject(value, "node snapshot.scope");
  rejectUnknown(value, new Set([
    "changedPaths", "unexpectedPaths", "changedPathCount", "unexpectedPathCount", "truncated", "boundary",
  ]), "node snapshot.scope");
  for (const key of ["changedPaths", "unexpectedPaths"]) {
    const paths = /** @type {unknown[]} */ (value[key]);
    if (!Array.isArray(value[key]) || paths.length > 64 || paths.some((path) => typeof path !== "string")) {
      throw new TypeError(`node snapshot.scope.${key} is invalid`);
    }
    if (paths.some((path) => Buffer.byteLength(/** @type {string} */ (path), "utf8") > 1024)) {
      throw new TypeError(`node snapshot.scope.${key} contains an oversized path`);
    }
  }
  for (const key of ["changedPathCount", "unexpectedPathCount"]) {
    if (value[key] !== undefined) nonNegativeInteger(value[key], `node snapshot.scope.${key}`);
  }
  if (value.truncated !== undefined && typeof value.truncated !== "boolean") throw new TypeError("node snapshot.scope.truncated is invalid");
  if (value.boundary !== undefined && value.boundary !== null) validateScopeBoundarySnapshot(value.boundary, "node snapshot.scope.boundary");
}
/**
 * An advisory finding recorded when a completed attempt's controller
 * verification passed despite unexpected workspace writes (TECH-SPEC lean,
 * rule 1). Never a terminal state.
 *
 * @param {unknown} value
 */
function validateScopeFindings(value) {
  assertObject(value, "node snapshot.scopeFindings");
  rejectUnknown(value, new Set(["unexpectedPaths"]), "node snapshot.scopeFindings");
  validatePathList(value.unexpectedPaths, "node snapshot.scopeFindings.unexpectedPaths");
}
/**
 * A bounded list of workspace paths: the shape of a scope finding and of the
 * paths a verification left behind (`verificationArtifacts`).
 *
 * @param {unknown} value
 * @param {string} label
 */
function validatePathList(value, label) {
  const paths = /** @type {unknown[]} */ (value);
  if (!Array.isArray(value) || paths.length > MAX_SCOPE_FINDING_PATHS || paths.some((path) => typeof path !== "string")) {
    throw new TypeError(`${label} is invalid`);
  }
  if (paths.some((path) => Buffer.byteLength(/** @type {string} */ (path), "utf8") > 1024)) {
    throw new TypeError(`${label} contains an oversized path`);
  }
}
/**
 * @param {unknown} value
 * @param {string} label
 */
function validateScopeBoundarySnapshot(value, label) {
  assertObject(value, label);
  rejectUnknown(value, new Set(["schemaVersion", "files", "roots", "fileRoots", "fileOrigins", "rootOrigins"]), label);
  if (value.schemaVersion !== 1 || !Array.isArray(value.files) || !Array.isArray(value.roots) || !Array.isArray(value.fileOrigins) || !Array.isArray(value.rootOrigins)) {
    throw new TypeError(`${label} is malformed`);
  }
  // Declared roots that named a regular file at capture time: they authorize
  // exactly that path, never the paths beneath it.
  const fileRoots = value.fileRoots ?? [];
  if (!Array.isArray(fileRoots)) throw new TypeError(`${label}.fileRoots is invalid`);
  const total = value.files.length + value.roots.length + fileRoots.length + value.fileOrigins.length + value.rootOrigins.length;
  if (total > 4096) throw new TypeError(`${label} is too large`);
  /** @param {unknown} path @param {string} pathLabel */
  const validPath = (path, pathLabel) => {
    if (typeof path !== "string" || path.length === 0 || isAbsolute(path) || /^[A-Za-z]:[\\/]/u.test(path) || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path)) {
      throw new TypeError(`${pathLabel} contains an invalid path`);
    }
    if (path === "." || /[\\/]$/u.test(path) || Buffer.byteLength(path, "utf8") > 1024) {
      throw new TypeError(`${pathLabel} contains an invalid path`);
    }
  };
  for (const [kind, paths] of [["files", value.files], ["roots", value.roots], ["fileRoots", fileRoots]]) {
    for (const path of /** @type {unknown[]} */ (paths)) validPath(path, `${label}.${kind}`);
  }
  for (const path of /** @type {unknown[]} */ (fileRoots)) {
    if (!/** @type {unknown[]} */ (value.roots).includes(path)) throw new TypeError(`${label}.fileRoots must be declared roots`);
  }
  for (const [kind, origins] of [["fileOrigins", value.fileOrigins], ["rootOrigins", value.rootOrigins]]) {
    for (const [index, origin] of /** @type {unknown[]} */ (origins).entries()) {
      assertObject(origin, `${label}.${kind}[${index}]`);
      rejectUnknown(origin, new Set(["literal", "paths"]), `${label}.${kind}[${index}]`);
      validPath(origin.literal, `${label}.${kind}[${index}].literal`);
      if (!Array.isArray(origin.paths) || origin.paths.length === 0 || origin.paths.length > 4096) {
        throw new TypeError(`${label}.${kind}[${index}].paths is invalid`);
      }
      for (const path of /** @type {unknown[]} */ (origin.paths)) validPath(path, `${label}.${kind}[${index}].paths`);
      if (!origin.paths.includes(origin.literal)) throw new TypeError(`${label}.${kind}[${index}] must include its literal path`);
    }
  }
}

const SESSION_LEDGER_FIELDS = new Set(["turns", "toolCalls", "requests", "contextFirst", "contextMax", "contextLast", "contextSum", "completed"]);

/**
 * The per-request ledger an invocation carries (`session-metrics.mjs`'s
 * SessionLedger): turns and tool calls are non-negative integers; requests
 * and the context fields are non-negative integers, or null when the stream
 * carried no usage per request (codex reports per turn, zcode emits one
 * document), which is unknown, not zero.
 *
 * @param {unknown} value
 * @param {string} label
 */
function validateSessionLedger(value, label) {
  assertObject(value, label);
  const record = /** @type {Record<string, unknown>} */ (value);
  rejectUnknown(record, SESSION_LEDGER_FIELDS, label);
  for (const key of ["turns", "toolCalls"]) nonNegativeInteger(record[key], `${label}.${key}`);
  for (const key of ["requests", "contextFirst", "contextMax", "contextLast", "contextSum"]) {
    if (record[key] !== null) nonNegativeInteger(record[key], `${label}.${key}`);
  }
  if (typeof record.completed !== "boolean") throw new TypeError(`${label}.completed must be a boolean`);
}
