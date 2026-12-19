/**
 * The control loop's view of one node: absorb what a closed invocation
 * produced, route it (settle, re-judge, retry, fail over), and decide what an
 * unusable worker result or a spent provider costs.
 *
 * Dispatch left for `engine/dispatch.mjs` and settlement for
 * `engine/settle.mjs`; what stays is the policy that chooses between them.
 * `finalizeClosedJobs` is the whole of it in one function -- every terminal
 * decision a node can reach passes through there.
 */
import {
  existsSync,
} from "node:fs";
import { join } from "node:path";
import {
  PARKED,
  SETTLED,
} from "./prompts.mjs";
import {
  applyJudgeResult,
  applyJudgeRound,
} from "./review.mjs";
import { routeRuntimeForState, routingBackoffActive, runtimeSnapshot } from "./failover.mjs";
import {
  NON_FAILOVER_CODES,
  buildRouting,
  classifyTransition,
  isRepairable,
  networkBackoffAttempts,
  networkTransition,
  nodeDeadlineAt,
  planRoute,
  upsertTierExhaustionCandidate,
} from "./backoff.mjs";
import { exhaustedUntilOf } from "./runtime-discovery.mjs";
import { getHarness, normalizeProviderAvailability } from "../harnesses/index.mjs";
import { availabilityKey, recordRefusal, refusalOfAvailability } from "../run/availability.mjs";
import { judgeFallbackVendorConflict, nextListJudge } from "./judge-list.mjs";

import { acquire as acquireLock } from "../run/lock.mjs";
import { invalidResultRepair, parseDiscoveryResult } from "../contract/worker-result.mjs";
import { boundedUtf8, errorCode, errorMessage, excerpt } from "../util.mjs";
import { readJson, writeJsonAtomic } from "../run/store.mjs";
import { invocationAlive } from "./process.mjs";
import { operationNextState, providerReceipts, settleInvocation } from "../run/operations.mjs";
import { appendTransitionEvent, transition, writeNode } from "./state.mjs";
import { appendUsageRecord, invocationCost, invocationUsage, recordInvocationUsage } from "../run/usage.mjs";
import { attemptWorkspace } from "../repo/worktree.mjs";
import { executeControllerVerification } from "./verify.mjs";
import {
  ExecutionOutputNotAllowedError,
  materializeAttemptResult,
  readWorkerResultFile,
  resolveWorkerResult,
  workerResultPath,
} from "./result-file.mjs";
import { canReuseResultEvidence, checkResultMaterializationScope, checkWorkerScope, recordScopeFinding, settleRedAttemptScope, sourceWorkerRuntime } from "./scope.mjs";
import { startMechanicalGate, startResultMaterialization } from "./dispatch.mjs";
import { auxJudgeRound } from "./aux-admission.mjs";
import { raiseNodeAttention, settleDone } from "./settle.mjs";
import { applyRejection, applyVerificationFailure } from "./settle.mjs";
import { emitNodeAdvisories } from "./notify-queue.mjs";
import { judgeWorkspaceWriteViolation, settleJudgeRound } from "./settle-judge.mjs";

/** @typedef {import("../repo/integrate.mjs").IntegrationResult} IntegrationResult */
/** @typedef {import("./backoff.mjs").Transition} Transition */

/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */
/** @typedef {import("../contract/index.mjs").ValidatedNode} ValidatedNode */
/** @typedef {import("../contract/index.mjs").NodeSnapshot} NodeSnapshot */
/** @typedef {import("../contract/index.mjs").RuntimeSnapshot} RuntimeSnapshot */
/** @typedef {import("../contract/index.mjs").RunMetadata} RunMetadata */
/** @typedef {import("../contract/index.mjs").SourceIdentity} SourceIdentity */
/** @typedef {import("../contract/index.mjs").EventRecord} EventRecord */
/** @typedef {import("../contract/index.mjs").Usage} Usage */
/** @typedef {import("../contract/index.mjs").GateResult} GateResult */
/** @typedef {import("../contract/index.mjs").SnapshotError} SnapshotError */
/** @typedef {import("../contract/index.mjs").BoundedScope} BoundedScope */
/** @typedef {import("../run/lock.mjs").LockRecord} LockRecord */
/** @typedef {ReturnType<typeof acquireLock>} LockHandle */
/** @typedef {import("../harnesses/index.mjs").HarnessRuntime} HarnessRuntime */
/** @typedef {import("../harnesses/index.mjs").ProbeResult} ProbeResult */
/** @typedef {import("../harnesses/index.mjs").ProviderEnvelope} ProviderEnvelope */
/** @typedef {ProviderEnvelope & {costProvenance?: "priced"}} PricedEnvelope */
/** @typedef {import("../contract/verification.mjs").VerificationAttempt} VerificationAttempt */
/** @typedef {import("../contract/verification.mjs").VerificationAttemptResult} VerificationAttemptResult */
/** @typedef {import("../contract/verification.mjs").VerificationResult} VerificationResult */
/** @typedef {import("../contract/worker-result.mjs").WorkerResult} WorkerResult */
/** @typedef {import("../campaign/index.mjs").Campaign} Campaign */
/** @typedef {{path: string, campaign: Campaign}} CampaignRef */
/** @typedef {import("./prompts.mjs").JudgeVerdict} JudgeVerdict */
/** @typedef {import("./process.mjs").PathSet} PathSet */
/** @typedef {import("./process.mjs").Invocation} Invocation */
/** @typedef {import("./process.mjs").InvocationProbe} InvocationProbe */
/** @typedef {import("./process.mjs").Job} Job */
/** @typedef {{kind: "adopted"|"rejudge"|"restart"|"reconciled"|"exhausted"|"stalled", phase?: "worker"|"judge", result?: unknown, usage?: Usage, costUsd?: number|null, costProvenance?: "priced", exhaustedUntil?: string|null, error?: {code: string, message: string}|null, invocationId?: string, reason?: string}} RecoveryOutcome */
/** @typedef {import("node:child_process").ChildProcess & {bootstrapNonce?: string, bootstrapProcessStartToken?: string|null}} DetachedChild */
/** @typedef {{status?: string, nonce?: string, pid?: number, processStartToken?: string|null, holderId?: string, generation?: number, error?: unknown, runDir?: string}} BootstrapRecord */

/** @typedef {import("node:child_process").ChildProcess} ChildProcess */

/** @param {string} runDir */
export function assertRunMutable(runDir) {
  if (!existsSync(join(runDir, "incident-freeze.json"))) return;
  const error = /** @type {Error & {code: string}} */ (new Error("incident_frozen: run is frozen as immutable incident evidence"));
  error.code = "incident_frozen";
  throw error;
}

/**
 * Derive the run-level liveness state from the node snapshots alone.
 * A run awaiting a provider backoff is persisted as a pending node whose
 * routing override carries a future backoffUntil, so that shape - and only
 * that shape - derives paused_quota. A snapshot where every node is already
 * terminal is never paused_quota: terminal exhaustion with no remaining
 * failover route reports failed instead.
 *
 * @param {Map<string, NodeSnapshot>} states
 * @returns {string}
 */
export function livenessState(states) {
  const all = [...states.values()];
  const running = all.filter((state) => state.status === "running");
  if (running.some((state) => state.phase !== "judge")) return "running";
  if (running.length > 0) return "waiting_gate";
  if (all.some((state) => state.status === "blocked")) return "blocked";
  if (all.length > 0 && all.every((state) => state.status === "done")) return "done";
  if (all.length > 0 && all.every((state) => SETTLED.has(state.status))) return "failed";
  if (all.some((state) => state.status === "pending" && routingBackoffActive(state, state.phase))) return "paused_quota";
  return "running";
}

/**
 * The projector error code of a terminal node event. A `blocked_context`
 * worker result is persisted by the runner as error code `context_missing`;
 * it is classified as the blocking question it is, so the notify template
 * carries the worker's own terminal status code.
 *
 * @param {NodeSnapshot} state
 * @returns {string|null}
 */
export function terminalErrorCode(state) {
  const result = state.result && typeof state.result === "object" ? /** @type {{status?: unknown}} */ (state.result) : {};
  if (result.status === "blocked_context") return "blocked_context";
  const error = state.error && typeof state.error === "object" ? /** @type {{code?: unknown}} */ (state.error) : {};
  return typeof error.code === "string" && error.code ? error.code : null;
}

/**
 * Error codes that earn exactly one automatic retry before parking.
 * `turn_limit` is here and not among the timeout codes below: a turn the CLI
 * stopped itself at `--max-turns` exits cleanly with no seal yet, and the
 * next dispatch seals its worktree as it does for any previous attempt.
 *
 * `incomplete_stream` is a stream that ended before its terminal envelope --
 * Claude with no `result`, codex with no `turn.completed`, dsh with neither
 * terminal record (`harnesses/protocol.mjs`). That is the provider's transport
 * dying mid-turn, not the run's own doing, so it is the same class as
 * `provider_error` and earns the same one retry. It was absent, and a worker
 * whose provider dropped its connection parked on the first attempt while a
 * worker whose provider returned an error envelope got a second one -- the
 * harsher treatment for the less informative failure. The judge role is
 * unaffected: `engine/settle-judge.mjs` routes this code to its own bounded
 * re-ask before anything parks.
 */
export const AUTO_RETRY_CODES = new Set(["judge_unavailable", "provider_error", "incomplete_stream", "stall_timeout", "wall_clock_timeout", "turn_limit"]);

/**
 * Timeout codes earn their automatic retry only when phase 5b sealed work
 * before the kill: the seal is what the next attempt is cut from, so an empty
 * one means there is nothing worth re-dispatching and the node parks.
 */
const AUTO_RETRY_TIMEOUT_CODES = new Set(["stall_timeout", "wall_clock_timeout"]);

/**
 * @param {string} runDir
 * @returns {Record<string, unknown>}
 */
function autoRetryLedgerMetadata(runDir) {
  /** @type {Record<string, unknown>} */
  let metadata;
  try {
    metadata = readJson(join(runDir, "run.json"));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    metadata = {};
  }
  return metadata;
}

/**
 * Whether this node already spent its one automatic retry. The record lives in
 * run.json, not in controller memory, so a restarted controller cannot grant a
 * fresh one.
 *
 * @param {string} runDir @param {string} nodeId @returns {boolean}
 */
export function autoRetryConsumed(runDir, nodeId) {
  const metadata = autoRetryLedgerMetadata(runDir);
  const autoRetries = metadata.autoRetries;
  return Boolean(autoRetries && typeof autoRetries === "object" && Object.hasOwn(autoRetries, nodeId));
}

/**
 * @param {string} runDir @param {string} nodeId @param {string} code
 */
function consumeAutoRetry(runDir, nodeId, code) {
  const metadata = autoRetryLedgerMetadata(runDir);
  const existing = metadata.autoRetries && typeof metadata.autoRetries === "object" ? metadata.autoRetries : {};
  const autoRetries = { ...existing, [nodeId]: { code, at: new Date().toISOString() } };
  writeJsonAtomic(join(runDir, "run.json"), { ...metadata, autoRetries });
}

/**
 * An error that announces a reset takes no automatic retry: waiting for the
 * named instant is cheaper than spending the one retry immediately.
 *
 * @param {NodeSnapshot} state @returns {boolean}
 */
function carriesQuotaReset(state) {
  if (state.error?.exhaustedUntil !== undefined && state.error.exhaustedUntil !== null) return true;
  const candidates = state.routing?.tierExhaustion?.candidates ?? [];
  return candidates.some((candidate) => candidate.exhaustedUntil !== null && candidate.exhaustedUntil !== undefined);
}

/**
 * A phase 5b attempt seal persisted on the worktree, or false while no seal
 * exists. `sealBeforeTerminate` writes `sealedSha` only for a non-empty seal,
 * so an attempt that timed out with nothing to preserve parks exactly as it
 * did before the hook existed.
 *
 * @param {NodeSnapshot} state @returns {boolean}
 */
function attemptSealIsNonEmpty(state) {
  const worktree = /** @type {Record<string, unknown>} */ (state.worktree ?? {});
  return typeof worktree.sealedSha === "string" && worktree.sealedSha.length > 0;
}

/**
 * Give a parked node its one automatic retry on the runtime it already ran on:
 * transition it back to pending in the same role, record the `auto_retry`
 * event, and consume the durable flag. It never touches the gate revision
 * counter or the failover hop counter, and it leaves routing untouched so the
 * next dispatch lands on the same runtime.
 *
 * @param {string} runDir @param {NodeSnapshot} state @param {string|undefined} code @param {LockHandle|null} lock
 * @returns {boolean} whether the node was re-opened
 */
export function autoRetryNode(runDir, state, code, lock) {
  const failureCode = code ?? state.error?.code;
  if (typeof failureCode !== "string" || !AUTO_RETRY_CODES.has(failureCode)) return false;
  if (autoRetryConsumed(runDir, state.id)) return false;
  if (carriesQuotaReset(state)) return false;
  if (AUTO_RETRY_TIMEOUT_CODES.has(failureCode) && !attemptSealIsNonEmpty(state)) return false;
  consumeAutoRetry(runDir, state.id, failureCode);
  const role = state.phase === "judge" ? "judge" : "worker";
  const from = state.status;
  transition(runDir, state, "pending", { phase: role, error: null, blockedBy: [] }, lock);
  appendTransitionEvent(runDir, state, from, "pending", { type: "auto_retry", errorCode: failureCode, role }, lock);
  return true;
}

/**
 * Re-open every node that just parked and still has its automatic retry. A
 * node already parked when this controller started is left for the operator's
 * resume to route — an explicit `--node` hold must not be overridden by an
 * automatic retry. This is also the path that reaches `judge_unavailable`,
 * which review settles directly rather than by a continuing failover decision.
 *
 * @param {ValidatedContract} contract @param {string} runDir @param {Map<string, NodeSnapshot>} states @param {LockHandle|null} lock @param {Set<string>} [previouslyParked]
 */
export function autoRetryParkedNodes(contract, runDir, states, lock, previouslyParked = new Set()) {
  for (const node of contract.nodes) {
    const state = states.get(node.id);
    if (!state || !PARKED.has(state.status) || previouslyParked.has(node.id)) continue;
    autoRetryNode(runDir, state, undefined, lock);
  }
}

/**
 * Remove this generation's tier-exhaustion evidence from a node that reached
 * an outcome the tier-routing feature does not drive. The generation counter
 * is deliberately untouched: it is append-only for the node's life, so a later
 * exhaustion can never silently fall back to an older generation's invocation
 * set. The field is removed entirely, never left as a tombstone; a later tier
 * hop rebuilds it through the same upsert rule.
 *
 * @param {NodeSnapshot} state
 */
export function clearTierExhaustion(state) {
  if (!state.routing || state.routing.tierExhaustion === undefined) return;
  const routing = { ...state.routing };
  delete routing.tierExhaustion;
  state.routing = /** @type {NodeSnapshot["routing"]} */ (routing);
}

/**
 * Settle what a closed invocation produced, and start whatever the outcome
 * earns next.
 *
 * The two maps are two different things, and conflating them is what let a run
 * exceed its own `maxParallel` (measured 2026-09-21, run
 * state-location-and-routing-economics-13): `closed` is the job this call owns
 * -- the scheduler hands one node's job at a time so two settlements never
 * interleave -- while `running` is the run's live dispatch authority, the very
 * map the scheduler's `maxParallel - running.size` counts. Anything started
 * here lands in `running` and is accounted from that instant; nothing started
 * here may be settled by this call.
 *
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {Map<string, NodeSnapshot>} states
 * @param {Map<string, Job>} closed
 * @param {LockHandle} lock
 * @param {string} campaignPath
 * @param {Map<string, Job>} running
 * @returns {Promise<void>}
 */
export async function finalizeClosedJobs(contract, runDir, states, closed, lock, campaignPath, running) {
  // Advisory spend lines are checked every tick, before outcome handling: a
  // crossing must be visible while the spend is happening, not only when the
  // run is already over. The check never stops or transitions a node.
  await emitNodeAdvisories(contract, runDir, states);
  for (const [nodeId, job] of closed) {
    if (!job.closed || invocationAlive(job.invocation)) continue;
    closed.delete(nodeId);
    const state = states.get(nodeId);
    if (!state) continue;
    // Usage is extracted and persisted BEFORE any outcome-specific handling:
    // a scope-gate failure, a killed process, or an invalid stream must never
    // lose the tokens its invocation already spent (the 2026-08 incident
    // persisted zero usage for 1.2M+ token workers on exactly this path).
    if (SETTLED.has(state.status)) {
      recordInvocationUsage(job, { accumulate: false });
      writeNode(runDir, state, lock);
      continue;
    }
    // The branch's onClose already persisted this invocation's usage and
    // recomputed state.usage; this call only extracts the provider envelope
    // (with transcript backfill) without accumulating a second time.
    let envelope = recordInvocationUsage(job, { accumulate: false });
    if (job.spawnError) {
      settleInvocation(runDir, job.invocation, {
        status: "failed",
        error: { code: "spawn_error", message: job.spawnError.message },
        reason: "provider did not start",
        nextState: operationNextState(state),
      });
      clearTierExhaustion(state);
      transition(runDir, state, "failed", { phase: job.phase, error: { code: "spawn_error", message: job.spawnError.message } }, lock);
      continue;
    }
    // The provider close evidence was already read by recordInvocationUsage
    // above; run the scope gate before any settlement so a scope failure
    // still persists the provider receipts and usage.
    // Whether this is a completed attempt is decided before the scope gate:
    // only a completed attempt may defer its scope verdict to after controller
    // verification (TECH-SPEC lean, rule 1). Completed is exactly what the
    // canonical result file says: a done envelope without that file, with a
    // non-done result in it, or with an unparseable file is not accepted work,
    // so it keeps the terminal unexpected_write it always had instead of
    // deferring a verdict nothing will settle. The envelope's own result is
    // materialized into the canonical file only after this gate.
    /** @type {import("../contract/worker-result.mjs").WorkerResult|null} */
    let adoptedWorkerResult = null;
    /** @type {Error|undefined} */
    let workerResultError;
    if (job.phase === "worker" && !job.resultMaterialization) {
      try {
        materializeAttemptResult(runDir, state, job.node);
        adoptedWorkerResult = readWorkerResultFile(runDir, job.node.id);
      } catch (error) {
        // A present-but-invalid canonical file is not completed work: the
        // invalid-result branch below decides, exactly as it did before the
        // advisory scope verdict existed.
        workerResultError = /** @type {Error} */ (error);
      }
    }
    const completedAttempt = job.phase === "worker" && !job.resultMaterialization
      && adoptedWorkerResult?.status === "done";
    if (job.phase === "worker") {
      const scopeOk = job.resultMaterialization
        ? checkResultMaterializationScope(contract, runDir, job, lock)
        : checkWorkerScope(contract, runDir, job, lock, { deferViolation: completedAttempt });
      if (!scopeOk) {
        settleInvocation(runDir, job.invocation, {
          status: "failed",
          usage: job.invocation.usage ?? null,
          costUsd: typeof job.invocation.costUsd === "number" ? job.invocation.costUsd : null,
          receipts: providerReceipts(envelope),
          error: state.error ?? { code: "scope_check_failed", message: "worker scope check failed" },
          nextState: operationNextState(state),
        });
        continue;
      }
    }
    state.invocations = (state.invocations ?? []).map((invocation) => invocation.id === job.invocation.id
      ? {
        ...invocation,
        continuationId: envelope.continuationId ?? invocation.continuationId ?? null,
        usage: envelope.usage,
        costUsd: envelope.costUsd,
        costProvenance: envelope.costProvenance,
      }
      : invocation);
    settleInvocation(runDir, job.invocation, {
      status: envelope.status,
      usage: envelope.usage ?? null,
      costUsd: typeof envelope.costUsd === "number" ? envelope.costUsd : null,
      structuredResult: Boolean(envelope.result),
      result: envelope.result ?? null,
      receipts: providerReceipts(envelope),
      error: envelope.error ?? null,
      nextState: operationNextState(state),
    });
    appendUsageRecord(runDir, state.invocations.find((invocation) => invocation.id === job.invocation.id), { runtime: job.runtime });
    state.usage = invocationUsage(state);
    state.costUsd = invocationCost(state);
    // Checked before any other branch can act on how this invocation closed --
    // a done verdict, a provider failure, a bounded re-dispatch, or exhaustion
    // -- so a judge that wrote into its own workspace is caught here rather
    // than laundered through a re-dispatch whose fresh baseline would already
    // contain the write (the whole point of TECH-SPEC's write check: blocked
    // outright, never re-asked). A comparison that cannot even be completed --
    // an edited ignore source, a symlink escaping the tree, too many entries --
    // is the same violation as an ordinary write, never silence: the worker
    // path (`engine/scope.mjs`'s `checkWorkerScope`) already fails closed on
    // exactly the same throw.
    if (job.phase === "judge") {
      const violation = judgeWorkspaceWriteViolation(job);
      if (violation) {
        clearTierExhaustion(state);
        transition(runDir, state, "blocked", { phase: "judge", result: state.result, usage: state.usage, error: { code: "judge_protocol", message: violation.message } }, lock);
        await raiseNodeAttention(campaignPath, runDir, state, "judge_protocol");
        continue;
      }
    }
    // A closed worker whose canonical result file is valid and whose scope
    // passed is completed work, no matter what the provider envelope or the
    // exit code said. The durable file was read above, before the scope gate,
    // so the gate knows whether this attempt may defer its verdict; the file
    // is adopted before the exhaustion and failure branches and enters the
    // normal verification/gate flow with
    // that result. A present-but-invalid file still fails exactly as the done
    // path fails it today.
    if (workerResultError) {
      if (envelope.status === "done") {
        await applyInvalidWorkerResult(contract, job.node, state, runDir, running, lock, workerResultError, states, campaignPath);
        continue;
      }
      adoptedWorkerResult = null;
    }
    if (adoptedWorkerResult) {
      settleInvocation(runDir, job.invocation, {
        status: "done",
        usage: envelope.usage ?? null,
        costUsd: typeof envelope.costUsd === "number" ? envelope.costUsd : null,
        structuredResult: true,
        result: adoptedWorkerResult,
        receipts: providerReceipts(envelope),
        error: null,
        nextState: operationNextState(state),
      });
    }
    if (!adoptedWorkerResult && envelope.status === "exhausted") {
      handleProviderExhaustion(contract, runDir, job.node, state, /** @type {"worker"|"judge"} */ (job.phase), envelope, job.runtime.id, lock, states, campaignPath);
      continue;
    }
    // A judge provider that failed outright (its turn died, its tool host was
    // gone) is a provider failure, never a verdict, and a verdict that arrived
    // but is not exactly one usable one (none at all, several of them, an
    // unparseable one, a stream cut off before its terminal envelope, or a
    // phase killed on its wall clock) is a protocol defect rather than a
    // pass. Both are settled by `settleJudgeRound`, moved out of this file
    // for the same reason `engine/settle.mjs` was: this file and
    // `test/engine/judge.test.mjs` both sit on the 800-line ceiling
    // `test/repo/source-shape.test.mjs` enforces. The write check above has
    // already run, so nothing here can adopt or launder a judge's own write.
    if (job.phase === "judge") {
      await settleJudgeRound(contract, job, state, runDir, running, lock, states, campaignPath, envelope, { clearTierExhaustion, handleProviderExhaustion });
      continue;
    }
    // An empty final message is a missing worker result, not a no-op worker:
    // when the canonical file exists it is authoritative (the message is
    // redundant), and a worker that completed without it gets exactly one
    // result-only continuation before the node fails.
    if (job.phase === "worker") materializeAttemptResult(runDir, state, job.node);
    const fileBackedNoOp = job.phase === "worker" && envelope.status === "no-op" && existsSync(workerResultPath(runDir, job.node.id));
    if (!adoptedWorkerResult && job.phase === "worker" && envelope.status === "no-op" && !fileBackedNoOp) {
      if (job.resultMaterialization) {
        clearTierExhaustion(state);
        transition(runDir, state, "failed", {
          phase: "worker",
          error: { code: "missing_worker_result", message: "result-only materialization produced no canonical worker result" },
        }, lock);
      } else {
        startResultMaterialization(
          contract,
          job.node,
          state,
          runDir,
          running,
          job.invocation,
          job.runtime,
          envelope.continuationId ?? job.invocation.continuationId ?? null,
          lock,
        );
      }
      continue;
    }
    if (!adoptedWorkerResult && envelope.status !== "done" && !fileBackedNoOp) {
      // Auto-retry comes before any failover decision, on the runtime the node
      // already ran on; only the second failure spends the failover edge.
      if (autoRetryNode(runDir, state, envelope.error?.code ?? state.error?.code, lock)) continue;
      // A dropped connection is not a failed task: let the node wait on the
      // runtime it already warmed before it spends a failover hop on it. When
      // the waits and the edges are both spent, the failure is reported here.
      const role = /** @type {"worker"|"judge"} */ (job.phase);
      const network = networkTransition(contract, job.node, state, role, envelope, job.exitCode);
      if (network && handleProviderExhaustion(contract, runDir, job.node, state, role, envelope, job.runtime.id, lock, states, campaignPath, network)) continue;
      clearTierExhaustion(state);
      transition(runDir, state, envelope.status, {
        phase: job.phase,
        result: state.result,
        error: envelope.error,
        usage: state.usage,
      }, lock);
      continue;
    }
    if (job.phase === "worker") {
      /** @type {WorkerResult} */
      let workerResult;
      try {
        workerResult = resolveWorkerResult(runDir, job.node, envelope.result);
      } catch (error) {
        // A definitive protocol violation, not a malformed result: an
        // execution node has no legitimate way to earn the repair path here.
        if (error instanceof ExecutionOutputNotAllowedError) {
          clearTierExhaustion(state);
          transition(runDir, state, "failed", {
            phase: "worker",
            error: { code: "execution_output_not_allowed", message: errorMessage(error) },
          }, lock);
          continue;
        }
        if (job.resultMaterialization) {
          clearTierExhaustion(state);
          transition(runDir, state, "failed", {
            phase: "worker",
            error: { code: "missing_worker_result", message: `result-only materialization did not produce a valid canonical worker result: ${errorMessage(error)}` },
          }, lock);
          continue;
        }
        await applyInvalidWorkerResult(contract, job.node, state, runDir, running, lock, error, states, campaignPath);
        continue;
      }
      // The artifact demand follows the documented discovery contract, not the
      // mode alone: only a packet with no read files -- the one exception to
      // closed scope, allowed to read the repository to produce an execution
      // packet -- owes that artifact. A discovery packet closed to its listed
      // read files delivers through `output` (a planning node's plan or
      // findings) and carries none.
      if (job.node.taskPacket.mode === "discovery" && job.node.taskPacket.readFiles.length === 0 && workerResult.status === "done") {
        try {
          parseDiscoveryResult(workerResult, attemptWorkspace(state) ?? contract.cwd);
        } catch (error) {
          await applyInvalidWorkerResult(contract, job.node, state, runDir, running, lock, error, states, campaignPath);
          continue;
        }
      }
      state.result = workerResult;
      if (workerResult.status === "blocked_context") {
        clearTierExhaustion(state);
        transition(runDir, state, "blocked", {
          phase: "complete",
          result: workerResult,
          error: { code: "context_missing", message: workerResult.missingContext.join("; ") },
        }, lock);
        continue;
      }
      if (job.resultMaterialization && canReuseResultEvidence(state, job.node)) {
        clearTierExhaustion(state);
        if (job.node.gate.enabled) await applyJudgeResult(contract, job.node, state, state.gate, runDir, lock, running, states, campaignPath);
        else await settleDone(contract, job.node, state, runDir, lock, states, campaignPath, { phase: "complete", result: workerResult, error: null });
        continue;
      }
      clearTierExhaustion(state);
      await executeControllerVerification(contract, runDir, job.node, state, lock);
      if (!state.verification?.passed) {
        if (!settleRedAttemptScope(runDir, job.node, job, lock)) applyVerificationFailure(contract, job.node, state, runDir, running, lock, states, campaignPath);
        continue;
      }
      if (job.scopeViolation) recordScopeFinding(runDir, state, lock);
      const round = job.node.gate.enabled
        ? await auxJudgeRound(contract, job.node, state, runDir, running, states, lock, campaignPath)
        : await startMechanicalGate(contract, job.node, state);
      await applyJudgeRound(round, contract, job.node, state, runDir, running, lock, states, campaignPath, workerResult);
      continue;
    }
  }
}

/**
 * Settle one unusable invocation onto the route it earned: a wait on the
 * runtime the node already warmed, or a hop to the next one.
 *
 * Exhaustion is the common caller and classifies the transition itself; a
 * caller that already knows why it is rerouting — a provider that could not
 * hold the result protocol, say — passes its own.
 *
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {ValidatedNode} node
 * @param {NodeSnapshot} state
 * @param {"worker"|"judge"} role
 * @param {PricedEnvelope} envelope
 * @param {string|null} currentRuntime
 * @param {LockHandle} lock
 * @param {Map<string, NodeSnapshot>} states
 * @param {string} campaignPath
 * @param {import("./backoff.mjs").Transition} [precomputed]
 * @returns {boolean} false when no edge remained and the node was left blocked by the caller
 */
export function handleProviderExhaustion(contract, runDir, node, state, role, envelope, currentRuntime, lock, states, campaignPath, precomputed) {
  const error = envelope.error ?? { code: "provider_exhausted", message: "provider exhausted" };
  if (NON_FAILOVER_CODES.has(error.code)) {
    clearTierExhaustion(state);
    transition(runDir, state, "exhausted", { phase: role, result: state.result, usage: state.usage, error }, lock);
    return true;
  }
  const current = currentRuntime ?? state.runtime?.id ?? routeRuntimeForState(contract, node, state, role).id;
  const now = Date.now();
  // A quota reset inside the node's remaining window is cheaper than any hop,
  // and so is one more wait on a dropped connection: neither spends a runtime,
  // so planRoute charges neither a hop.
  const schedule = precomputed ?? classifyTransition(envelope, {
    deadline: nodeDeadlineAt(contract, node, state),
    attempt: networkBackoffAttempts(state, role, state.revisions ?? 0),
    now,
  });
  const exhaustedUntil = exhaustedUntilOf(envelope);
  // Every other process on this machine learns the refusal now, not from its own failed call.
  const runtime = contract.runtimes?.[current];
  const refusal = runtime ? refusalOfAvailability(normalizeProviderAvailability(runtime, envelope)) : null;
  if (runtime && refusal) recordRefusal(availabilityKey({ harness: runtime.harness, model: runtime.model, executable: getHarness(runtime.harness).executable(runtime) }), refusal);
  // R18: a list-driven judge that is about to hop reads the durable refusal
  // and usage-window stores here -- the impure orchestration layer, not
  // `planRoute`'s pure decision -- so `current` joins the excluded set before
  // the next eligible entry is chosen. A reset (wait, no hop) leaves the list
  // untouched: it costs no runtime and must not spend a list entry either.
  const judgeListState = role === "judge" && schedule.kind === "failover" && state.routing?.judgeList
    ? nextListJudge(contract, state.routing.judgeList, sourceWorkerRuntime(state) ?? state.routing?.assignments?.worker ?? current, now)
    : undefined;
  const plan = planRoute(contract, node, state, role, error, current, schedule, now, exhaustedUntil, judgeListState ? { judgeListState } : {});
  const status = envelope.status === "failed" ? "failed" : "exhausted";
  if (plan.blocked) {
    // A caller that classified the failure itself also owns what happens when
    // there is nowhere left to route it: it has a better answer than another
    // silent exhaustion — attention, or the provider's own error.
    if (precomputed) return false;
    const attention = plan.blocked.code === "runtime_tier_exhausted";
    if (attention) {
      // The blocking transition does not call buildRouting, so the evidence is
      // written explicitly here, appending the final candidate before the
      // block — with the whole routing state spread so the cycle counter and
      // assignments survive.
      const tierExhaustion = upsertTierExhaustionCandidate(state.routing?.tierExhaustion, role, current, exhaustedUntil);
      transition(runDir, state, "blocked", {
        phase: role,
        result: state.result,
        usage: state.usage,
        routing: { ...(state.routing ?? {}), tierExhaustion, ...(judgeListState ? { judgeList: judgeListState } : {}) },
        error: { ...plan.blocked, ...(exhaustedUntil ? { exhaustedUntil } : {}) },
      }, lock);
      void raiseNodeAttention(campaignPath, runDir, state, plan.blocked.code).catch(() => {});
    } else {
      // `judge_list_exhausted` reaches this branch (it is not
      // `runtime_tier_exhausted`), and its evidence -- naming the judge that
      // was just refused and why every remaining entry was ineligible -- is
      // exactly this feature's evidence to keep; only `tierExhaustion` is not.
      clearTierExhaustion(state);
      transition(runDir, state, "exhausted", {
        phase: role,
        result: state.result,
        usage: state.usage,
        ...(judgeListState ? { routing: { ...(state.routing ?? {}), judgeList: judgeListState } } : {}),
        error: { ...plan.blocked, ...(exhaustedUntil ? { exhaustedUntil } : {}) },
      }, lock);
    }
    return true;
  }
  // A judge fallback that would land on the vendor of the worker it is
  // reviewing is not caught at validation time — reachability depends on
  // which worker runtime actually ran, which a static contract cannot know —
  // so it is refused here, and the node is parked for a human rather than
  // quietly arbitrated by the vendor it is supposed to check.
  if (role === "judge" && plan.nextRuntime !== current) {
    const conflict = judgeFallbackVendorConflict(contract, sourceWorkerRuntime(state), plan.nextRuntime);
    if (conflict) {
      if (precomputed) return false;
      clearTierExhaustion(state);
      transition(runDir, state, "blocked", { phase: role, result: state.result, usage: state.usage, error: conflict }, lock);
      return true;
    }
  }
  applyRoute(contract, runDir, state, lock, { role, error, current, plan, schedule: plan.schedule, envelope, status, now });
  return true;
}

/**
 * Persist one planned route: the history entry that records what happened, the
 * override that tells the scheduler where the phase goes next, and the pending
 * transition that makes it schedulable once the backoff window closes.
 *
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {NodeSnapshot} state
 * @param {LockHandle} lock
 * @param {{role: "worker"|"judge", error: {code: string, message: string}, current: string, plan: ReturnType<typeof planRoute>, schedule: import("./backoff.mjs").Transition, envelope: PricedEnvelope, status: string, now: number}} options
 */
function applyRoute(contract, runDir, state, lock, { role, error, current, plan, schedule, envelope, status, now }) {
  const { routing, override, errorCode } = buildRouting(state, {
    role, error, current, plan, schedule, status, now, usage: envelope.usage, costUsd: envelope.costUsd, costProvenance: envelope.costProvenance,
  });
  transition(runDir, state, "pending", {
    phase: role,
    runtime: runtimeSnapshot(contract, plan.nextRuntime),
    result: state.result,
    error: null,
    routing,
  }, lock);
  appendTransitionEvent(runDir, state, "pending", "pending", { role, status, currentRuntime: current, errorCode, override }, lock);
}

/**
 * A worker result that does not match the structured protocol gets one bounded
 * repair on the same provider, then stops asking it.
 *
 * The first unparseable result is worth re-asking for: the task packet is
 * intact and the model only has to re-emit its answer as the object it was
 * told to return. A second one is evidence about the provider rather than the
 * packet, so the node records a protocol_failure and takes its failover edge —
 * and when no edge remains, it blocks and raises attention rather than filing
 * a quiet exhaustion nobody reads. The repair names what was wrong
 * (invalidResultRepair), so a broken byte ceiling is not told about fences.
 *
 * @param {ValidatedContract} contract @param {ValidatedNode} node @param {NodeSnapshot} state @param {string} runDir @param {Map<string, Job>|null} running @param {LockHandle} lock @param {unknown} cause @param {Map<string, NodeSnapshot>} states @param {string} campaignPath
 */
export async function applyInvalidWorkerResult(contract, node, state, runDir, running, lock, cause, states, campaignPath) {
  clearTierExhaustion(state);
  const message = errorMessage(cause);
  const verdict = /** @type {JudgeVerdict} */ ({
    verdict: "fail",
    maxSeverity: "critical",
    summary: "worker result did not match the structured result protocol",
    findings: [{
      severity: "critical",
      description: invalidResultRepair(cause),
      evidence: boundedUtf8(message, 4 * 1024),
    }],
  });
  if (isRepairable(node, state)) {
    applyRejection(contract, node, state, runDir, running, lock, states, campaignPath, verdict, {
      code: "invalid_worker_result",
      label: "worker-result",
      message,
    });
    return;
  }
  const error = { code: "protocol_failure", message: excerpt(message) ?? "worker result did not match the structured result protocol" };
  /** @type {ProviderEnvelope} */
  const envelope = {
    status: "failed",
    result: null,
    continuationId: null,
    usage: { inputTokens: null, outputTokens: null, cacheReadInputTokens: null },
    costUsd: null,
    error,
  };
  // A failover hop is a fresh chance on a different provider, not a rejection
  // of the work to fix: `state.gate` must not carry this synthetic verdict
  // into the next dispatch, or the generic retry prompt would frame it as a
  // quality gate rejection instead of a plain new attempt.
  const routed = handleProviderExhaustion(contract, runDir, node, state, "worker", envelope, state.runtime?.id ?? null, lock, states, campaignPath, { kind: "failover", reason: "protocol_failure" });
  if (routed) {
    process.stdout.write(`[worker-result] ${node.id} protocol failure · failing over\n`);
    return;
  }
  transition(runDir, state, "blocked", { phase: "worker", gate: verdict, result: state.result, usage: state.usage, error }, lock);
  await raiseNodeAttention(campaignPath, runDir, state, "protocol_failure");
}

/**
 * Run-owned worker-result sidecar. It lives in its own directory because every
 * `.json` directly under `nodes/` is a validated node snapshot — status,
 * report, campaign summary, and signal readers reject or miscount anything
 * else there.
 *
 * @param {string} runDir @param {string} nodeId @returns {string} */
