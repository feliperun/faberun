/**
 * Picking a run back up: what the previous controller left, and what may be
 * trusted from it.
 *
 * Resume is the hard half of the loop. Nodes marked `running` may have a live
 * process, a dead one, or a finished turn nobody recorded; integration may be
 * half-applied; the source the run was pinned to may have moved. Nothing here
 * re-dispatches hopefully -- every node is adopted, re-judged, retried in place
 * or refused on evidence that is on disk.
 *
 * `runtimeAssignments` re-composes the worker/judge pair only for roles the
 * contract left open, and only from runtimes that are available now: a resume
 * after an exhausted provider is exactly when that matters.
 */
import { SETTLED, TERMINAL } from "./prompts.mjs";
import { Buffer } from "node:buffer";
import { amendStoppedNode } from "./amend.mjs";
import { acquire as acquireLock } from "../run/lock.mjs";
import { classifyFailureCause } from "./failure-cause.mjs";
import { applyInvalidWorkerResult, assertRunMutable, handleProviderExhaustion } from "./lifecycle.mjs";
import { applyJudgeResult } from "./review.mjs";
import { assertSourceUnchanged, captureRunIdentity, recordedBaseRef, statesFingerprint } from "./run-identity.mjs";
import { attemptWorkspace, gitHead, removeWorktree, runRefName } from "../repo/worktree.mjs";
import { replacePacketInContract, widenTaskPacket } from "../repo/scope-closure.mjs";
import { attemptWorktreePath } from "../run/paths.mjs";
import { canonicalWorkerResultText, isResultMaterializationInvocation, materializeAttemptResult, recoverWorkerResult } from "./result-file.mjs";
import { checkPersistedWorkerScope, persistedScopeBoundary, reconcileAmbiguousWorkerRestart, resolveUnknownEffect } from "./scope.mjs";
import { closePersistedInvocation, recoverOrphan, recoveryFromOverride } from "./recover.mjs";
import { driveRun } from "./scheduler.mjs";
import { readRunNodes } from "../run/node-store.mjs";
import { emptyUsage, invocationCost, invocationUsage, persistRecoveryUsage } from "../run/usage.mjs";
import { ensureTerminalEvent, hasDoneEvent, recordExecutionOverride, transition, writeNode } from "./state.mjs";
import { errorMessage, excerpt } from "../util.mjs";
import { executeControllerVerification, recoverVerificationAttempts, verifyCandidateWorkspace } from "./verify.mjs";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { extractJson } from "../harnesses/protocol.mjs";
import { hasOperationIntent, hasOperationSettlement, operationNeedsRecovery, providerReceipts, providerReceiptsFromInvocationTail, readOperationSettlement, settleInvocation } from "../run/operations.mjs";
import { isUnknownEffectStop, planResumeRetry, renderPreviousAttemptSection } from "./retry.mjs";
import { join, resolve } from "node:path";
import { parseDiscoveryResult, parseWorkerResult } from "../contract/worker-result.mjs";
import { readJson, writeJsonAtomic, appendJsonl } from "../run/store.mjs";
import { recoverIntegrations } from "../repo/integrate.mjs";
import { registerRun, resolveCampaign } from "../campaign/index.mjs";
import { syncAgentSignal } from "../repo/signal.mjs";
import { validateContract } from "../contract/index.mjs";
import { validateRunMetadata, OPERATOR_ANSWER_MAX_BYTES } from "../contract/snapshot.mjs";
import { verificationFailureVerdict } from "./judge-gate.mjs";
import { verificationFailureWithScope, reauthorProposalRecord, reauthorWriteConflicts, reauthorRiskTier, reauthorApproved } from "../contract/scope-findings.mjs";
import { applyRejection, applyVerificationFailure, raiseNodeAttention, settleDone } from "./settle.mjs";
import { isHumanStepPending } from "../contract/human-step.mjs";
import { runBoundedRounds } from "../plan/rounds.mjs";

/** @typedef {import("../repo/integrate.mjs").IntegrationResult} IntegrationResult */
/** @typedef {import("./lifecycle.mjs").Invocation} Invocation */
/** @typedef {import("../cli.mjs").LockHandle} LockHandle */
/** @typedef {import("../contract/index.mjs").NodeSnapshot} NodeSnapshot */
/** @typedef {import("./scheduler.mjs").RunOutcome} RunOutcome */
/** @typedef {import("./runtime-discovery.mjs").RuntimeAvailability} RuntimeAvailability */
/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */
/** @typedef {import("../contract/worker-result.mjs").WorkerResult} WorkerResult */
/** @typedef {import("../run/usage.mjs").RecoveryOutcome} RecoveryOutcome */
/** @typedef {import("../harnesses/index.mjs").ProviderEnvelope & {costProvenance?: "priced"}} RecoveryEnvelope */

/**
 * The exhaustion envelope a recovered invocation hands to
 * `handleProviderExhaustion`. It carries forward whatever deadline and
 * provenance the underlying recovered result actually recorded — from the
 * recovery outcome or the invocation's own fields — and records
 * `exhaustedUntil: null` when neither had one, never a synthesized instant.
 *
 * @param {RecoveryOutcome} recovery
 * @param {Invocation|undefined} invocation
 * @returns {RecoveryEnvelope}
 */
export function recoveryExhaustionEnvelope(recovery, invocation) {
  const costProvenance = recovery.costProvenance ?? invocation?.costProvenance;
  return {
    status: "exhausted",
    result: null,
    continuationId: null,
    usage: recovery.usage ?? invocation?.usage ?? emptyUsage(),
    costUsd: recovery.costUsd ?? invocation?.costUsd ?? null,
    ...(costProvenance ? { costProvenance } : {}),
    exhaustedUntil: recovery.exhaustedUntil ?? null,
    error: recovery.error ?? { code: "provider_exhausted", message: recovery.reason ?? "provider exhausted" },
  };
}

/**
 * @param {string} runDirPath
 * @param {{node?: string, reconcile?: string, answer?: {node: string, path: string}, amend?: {node: string, path: string}, detachedBootstrap?: boolean, reauthor?: {node: string, discover: (context: {round: number, node: import("../contract/index.mjs").ValidatedNode, state: NodeSnapshot, missingContext: string[], findings: string[]}) => (import("../contract/scope-findings.mjs").ReauthorAdditions|Promise<import("../contract/scope-findings.mjs").ReauthorAdditions>), rounds?: number, approve?: boolean, approveBelow?: string}}} [options]
 *   `node` limits the retry in place to one node and its dependants,
 *   `reconcile` acknowledges a node stopped as `unknown_effect_reconciled`,
 *   `answer` records an operator's answer for any non-terminal node and
 *   re-dispatches it,
 *   `reauthor` widens one `context_missing` node's packet from a bounded
 *   discovery pass and re-dispatches it once the widening validates and is
 *   approved,
 *   `amend` replaces part of a stopped node's contract from a file, and
 *   `detachedBootstrap` is set only by the CLI entry when this process is its
 *   own detached child
 * @returns {Promise<RunOutcome>}
 */
export async function resumeRun(runDirPath, options = {}) {
  // `--node` and `--answer` each name the retry closure; two different targets
  // would retry the answered node while narrowing to an unrelated one and
  // leave the answered node's dependants blocked, so it is refused outright.
  if (options.node && options.answer && options.node !== options.answer.node) {
    throw new Error(`--answer ${options.answer.node} conflicts with --node ${options.node}`);
  }
  if (options.reauthor && options.node && options.reauthor.node !== options.node) {
    throw new Error(`--reauthor ${options.reauthor.node} conflicts with --node ${options.node}`);
  }
  if (options.reauthor && options.answer) {
    throw new Error(`--reauthor ${options.reauthor.node} cannot be combined with --answer ${options.answer.node}`);
  }
  if (options.amend && (options.answer || options.reauthor || (options.node && options.node !== options.amend.node))) {
    throw new Error(`--amend ${options.amend.node} cannot be combined with --answer, --reauthor or another --node`);
  }
  const runDir = resolve(runDirPath);
  assertRunMutable(runDir);
  const contractPath = join(runDir, "contract.json");
  let contract = validateContract(JSON.parse(readFileSync(contractPath, "utf8")), contractPath, { persisted: true });
  const lock = acquireLock(runDir);
  try {
    const storedMetadata = validateRunMetadata(readJson(join(runDir, "run.json")), { requireSourceIdentity: true });
    if (!gitHead(contract.cwd, runRefName(contract.id))) throw new Error(`integration ref is unavailable for ${contract.id}`);
    const states = new Map(readRunNodes(runDir, contract).map((state) => [state.id, state]));
    for (const state of states.values()) {
      state.usage = invocationUsage(state);
      state.costUsd = invocationCost(state);
    }
    const scopeBoundaries = new Map(contract.nodes.map((node) => [
      node.id,
      persistedScopeBoundary(contract, node, states.get(node.id), attemptWorkspace(states.get(node.id)) ?? contract.cwd),
    ]));
    let sourceIdentity = await captureRunIdentity(contract, scopeBoundaries, recordedBaseRef(storedMetadata) ?? undefined);
    const identity = assertSourceUnchanged(storedMetadata.sourceIdentity, sourceIdentity);
    // A resume is an explicit instruction to continue the run: it consumes a
    // stale cancel request instead of letting it re-cancel the retried nodes.
    if (existsSync(join(runDir, "cancel.request.json"))) {
      unlinkSync(join(runDir, "cancel.request.json"));
      process.stdout.write(`[resume] ${contract.id} · consumed cancel request\n`);
    }
    const runsDir = join(runDir, "..");
    const campaign = resolveCampaign(runsDir, contract.campaignId);
    registerRun(campaign.path, contract.id);
    await recoverIntegrationTransactions(contract, runDir, states, lock, campaign.path);
    if (options.answer) {
      const answerNode = contract.nodes.find((node) => node.id === options.answer?.node);
      if (!answerNode) throw new Error(`unknown node id: ${options.answer.node}`);
      const answerState = states.get(options.answer.node);
      const answerText = readOperatorAnswer(options.answer.path);
      if (answerNode.humanStep) {
        if (!answerState || !isHumanStepPending(answerState)) {
          throw new Error(`node ${options.answer.node} is not a pending human step`);
        }
        recordExecutionOverride(runDir, answerState, /** @type {import("../contract/index.mjs").ExecutionOverride} */ (/** @type {unknown} */ ({
          kind: "operator-answer",
          reason: `operator confirmed the human step for node ${options.answer.node}`,
          text: answerText,
        })), lock);
        // A human step never dispatches to a provider and leaves no attempt
        // worktree for `settleDone` to seal and integrate -- the operator's
        // confirmation is the whole of its work, so it settles done directly,
        // here, before `planResumeRetry` (which knows nothing of `humanStep`)
        // ever classifies it.
        transition(runDir, answerState, "done", {
          phase: "complete",
          error: null,
          result: { status: "done", summary: boundedSummary(answerText.trim() || answerNode.humanStep.step), verification: [], artifacts: [], missingContext: [] },
        }, lock);
      } else {
        // Any non-terminal node accepts an operator answer, not only the
        // `context_missing` boundary. A node that already reached a terminal
        // status has no attempt left to receive the answer, so it is refused
        // here -- in the engine, where the resume decisions are made and the
        // engine test can reach the gate.
        if (!answerState || TERMINAL.has(answerState.status)) {
          throw new Error(`node ${options.answer.node} is not blocked on missing context and is terminal, so it cannot accept an operator answer`);
        }
        const answerOverride = /** @type {import("../contract/index.mjs").ExecutionOverride} */ (/** @type {unknown} */ ({
          kind: "operator-answer",
          reason: `operator answered node ${options.answer.node}`,
          text: answerText,
        }));
        recordExecutionOverride(runDir, answerState, answerOverride, lock);
        // Render the answer into the bounded `Previous attempt` section before
        // classification. The retry path below renders it too, but a parked
        // node the recover path re-dispatches would otherwise carry the
        // override without ever showing it to the worker.
        answerState.previousAttempt = renderPreviousAttemptSection(answerState) ?? answerState.previousAttempt;
      }
    }
    /** @type {string|null} */
    let reauthorAppliedNode = null;
    /** @type {ReturnType<typeof amendStoppedNode>["action"]} */
    let amendAction = null;
    if (options.amend) {
      const amended = amendStoppedNode({ contract, contractPath, runDir, nodeId: options.amend.node, state: states.get(options.amend.node), path: options.amend.path });
      contract = amended.contract;
      amendAction = amended.action;
      process.stdout.write(`[resume] ${contract.id} · amended ${options.amend.node} · ${amendAction === "rejudge" ? "its work is kept and verified again" : "a worker runs it"}\n`);
    }
    if (options.reauthor) {
      const targetNode = contract.nodes.find((node) => node.id === options.reauthor?.node);
      const targetState = states.get(options.reauthor.node);
      if (!targetNode) throw new Error(`unknown node id: ${options.reauthor.node}`);
      if (!targetState) throw new Error(`missing persisted node snapshot for ${options.reauthor.node}`);
      const reauthorBudget = options.reauthor.rounds ?? DEFAULT_REAUTHOR_ROUNDS;
      const outcome = await reauthorRefusedNode({
        contract, contractPath, runDir, node: targetNode, state: targetState,
        discover: options.reauthor.discover,
        rounds: reauthorBudget,
        approve: options.reauthor.approve === true,
        approveBelow: options.reauthor.approveBelow,
      });
      process.stdout.write(`[resume] ${contract.id} · reauthor ${targetNode.id} · ${outcome.outcome} (${outcome.roundsUsed}/${reauthorBudget} round${reauthorBudget === 1 ? "" : "s"})\n`);
      if (outcome.applied && outcome.contract && outcome.raw) {
        contract = outcome.contract;
        const replacement = contract.nodes.find((node) => node.id === targetNode.id);
        if (!replacement) throw new Error(`widened contract lost node ${targetNode.id}`);
        targetState.packetHash = replacement.packetHash;
        targetState.sourceIdentity = replacement.sourceIdentity;
        writeJsonAtomic(contractPath, outcome.raw);
        reauthorAppliedNode = targetNode.id;
      }
    }
    // The identity a later resume is compared with carries the packets as they
    // are now, not as they were when this resume read them.
    if (options.amend || reauthorAppliedNode) sourceIdentity = await captureRunIdentity(contract, scopeBoundaries, recordedBaseRef(storedMetadata) ?? undefined);
    const plan = planResumeRetry(contract, states, { node: options.node ?? options.amend?.node, reconcile: options.reconcile, answer: options.answer?.node ?? (amendAction ? options.amend?.node : undefined) });
    for (const item of plan.attention) {
      process.stdout.write(`[run] ${contract.id} attention · ${item.id} · ${item.reason}\n`);
    }
    const stateFingerprintBefore = statesFingerprint(states);
    /** @type {{identityWarnings?: string[], attention?: null}} */
    const resumeMetadata = {
      ...(identity.warnings.length ? { identityWarnings: identity.warnings } : {}),
    };
    for (const node of contract.nodes) {
      const state = states.get(node.id);
      if (!state) continue;
      if (state.status === "done") continue;
      if (isBlockedContextTerminal(state) && node.id !== options.answer?.node && node.id !== reauthorAppliedNode && !(amendAction && node.id === options.amend?.node)) continue;
      if (isHumanStepPending(state) && node.id !== options.answer?.node) continue;
      const action = node.id === reauthorAppliedNode ? "retry" : node.id === options.amend?.node && amendAction ? amendAction : plan.actions.get(node.id) ?? "recover";
      // Adoption before retry: an unresolved blocking review is re-judged from
      // the preserved worker result, never reset to a fresh worker attempt.
      if (action === "rejudge") {
        const routing = tierExhaustionRestart(state);
        transition(runDir, state, "pending", { phase: "judge", error: null, blockedBy: [], ...(routing ? { routing } : {}) }, lock);
        continue;
      }
      if (action === "hold") continue;
      if (action === "retry") {
        if (isUnknownEffectStop(state)) {
          recordExecutionOverride(runDir, state, {
            kind: "recovery",
            decision: "reconcile_acknowledged",
            reason: `unknown_effect_reconciled acknowledged by --reconcile; node ${node.id} is re-dispatched`,
          }, lock);
        }
        state.previousAttempt = renderPreviousAttemptSection(state) ?? state.previousAttempt;
        const routing = tierExhaustionRestart(state);
        transition(runDir, state, "pending", { phase: "worker", error: null, blockedBy: [], ...(routing ? { routing } : {}) }, lock);
        continue;
      }
      const lastInvocation = state.invocations?.at(-1);
      await recoverVerificationAttempts(runDir, state, lock);
      const pendingStart = state.status === "pending" && (state.phase === "worker" || state.phase === "judge") && lastInvocation?.status === "active";
      if (!pendingStart && state.status === "pending" && (state.phase === "worker" || state.phase === "judge")) continue;
      const lastInvocationId = lastInvocation?.id;
      const persistedRecovery = lastInvocationId
        ? [...(state.executionOverrides ?? [])].reverse().find((item) => {
          const record = /** @type {Record<string, unknown>} */ (item);
          return record.kind === "recovery" && record.invocationId === lastInvocationId;
        })
        : undefined;
      const recoveryState = pendingStart ? /** @type {NodeSnapshot} */ ({ ...state, status: "running" }) : state;
      const recovery = (state.status === "running" || pendingStart) && persistedRecovery
        ? recoveryFromOverride(persistedRecovery, lastInvocationId)
        : await recoverOrphan(runDir, contract, node, recoveryState, lock);
      await persistRecoveryUsage(runDir, state, recovery, lock);
      if (recovery?.kind === "reconciled") {
        transition(runDir, state, "blocked", {
          phase: recovery.phase ?? "worker",
          error: {
            code: "unknown_effect_reconciled",
            message: excerpt(recovery.reason ?? "unknown effect requires manual reconciliation"),
          },
        }, lock);
        continue;
      }
      if (recovery?.kind === "exhausted") {
        const invocation = state.invocations?.find((item) => item.id === recovery.invocationId);
        const hadUsage = Boolean(invocation?.usage);
        const hadCost = invocation ? Object.hasOwn(invocation, "costUsd") : false;
        state.invocations = closePersistedInvocation(
          state.invocations,
          recovery.invocationId,
          hadUsage ? undefined : recovery.usage,
          hadCost ? undefined : recovery.costUsd,
        );
        state.costUsd = invocationCost(state);
        writeNode(runDir, state, lock);
        settleInvocation(runDir, /** @type {string | Invocation} */ (invocation ?? recovery.invocationId), {
          status: "exhausted",
          usage: invocation?.usage ?? recovery.usage ?? null,
          costUsd: typeof invocation?.costUsd === "number" ? invocation.costUsd : recovery.costUsd ?? null,
          receipts: providerReceiptsFromInvocationTail(contract, invocation),
          error: recovery.error ?? null,
        });
        handleProviderExhaustion(
          contract,
          runDir,
          node,
          state,
          recovery.phase ?? (invocation?.phase === "judge" ? "judge" : "worker"),
          recoveryExhaustionEnvelope(recovery, invocation),
          invocation?.runtimeId ?? null,
          lock,
          states,
          campaign.path,
        );
        continue;
      }
      if (recovery?.kind === "stalled") {
        const invocation = state.invocations?.find((item) => item.id === recovery.invocationId);
        const hadUsage = Boolean(invocation?.usage);
        const hadCost = invocation ? Object.hasOwn(invocation, "costUsd") : false;
        state.invocations = closePersistedInvocation(
          state.invocations,
          recovery.invocationId,
          hadUsage ? undefined : recovery.usage,
          hadCost ? undefined : recovery.costUsd,
        );
        state.costUsd = invocationCost(state);
        settleInvocation(runDir, /** @type {string | Invocation} */ (invocation ?? recovery.invocationId), {
          status: "stalled",
          usage: invocation?.usage ?? recovery.usage ?? null,
          costUsd: typeof invocation?.costUsd === "number" ? invocation.costUsd : recovery.costUsd ?? null,
          receipts: providerReceiptsFromInvocationTail(contract, invocation),
          error: recovery.error ?? null,
        });
        transition(runDir, state, "stalled", {
          phase: recovery.phase ?? (invocation?.phase === "judge" ? "judge" : "worker"),
          // One condition, one code: the live stall detector emits the same
          // `stall_timeout`, so a recovery and a live kill park identically.
          error: recovery.error ?? { code: "stall_timeout", message: recovery.reason ?? "worker made no progress" },
          usage: state.usage,
        }, lock);
        continue;
      }
      if (recovery?.kind === "adopted" || recovery?.kind === "rejudge") {
        // The run-owned canonical file outranks every provider-derived source:
        // the message, the settlement, and the adopted stream result. A
        // present-but-invalid file surfaces as an invalid result on every
        // recovery path, never as a reason to adopt provider evidence.
        let workerResult;
        try {
          materializeAttemptResult(runDir, state, node);
          workerResult = recovery.phase === "judge"
            ? recoverWorkerResult(runDir, state, contract, node)
            : canonicalWorkerResultText(runDir, node.id) ?? recovery.result;
        } catch (error) {
          await applyInvalidWorkerResult(contract, node, state, runDir, null, lock, error, states, campaign.path);
          continue;
        }
        if (recovery.phase === "worker" && workerResult !== null && workerResult !== undefined) {
          const invocation = recovery.kind === "rejudge"
            ? [...(state.invocations ?? [])].reverse().find((item) => item.phase === "worker")
            : state.invocations?.find((item) => item.id === recovery.invocationId);
          // A recovered result-materialization turn keeps its live-path rule:
          // the turn had no workspace authority, so any change is a violation.
          if (!checkPersistedWorkerScope(contract, runDir, state, node, invocation, lock, {
            materialization: isResultMaterializationInvocation(invocation),
          })) continue;
          /** @type {WorkerResult|undefined} */
          let parsedWorkerResult;
          try {
            parsedWorkerResult = parseWorkerResult(String(extractJson(workerResult) ?? workerResult));
          } catch (error) {
            await applyInvalidWorkerResult(contract, node, state, runDir, null, lock, error, states, campaign.path);
            continue;
          }
          // Same discriminator as lifecycle.mjs: the artifact is owed only by
          // the repo-reading discovery packet (empty readFiles), never by one
          // closed to its listed read files, which delivers through `output`.
          if (node.taskPacket.mode === "discovery" && node.taskPacket.readFiles.length === 0 && parsedWorkerResult.status === "done") {
            try {
              parseDiscoveryResult(parsedWorkerResult, attemptWorkspace(state) ?? contract.cwd);
            } catch (error) {
              await applyInvalidWorkerResult(contract, node, state, runDir, null, lock, error, states, campaign.path);
              continue;
            }
          }
          state.result = parsedWorkerResult;
          if (parsedWorkerResult.status === "blocked_context") {
            transition(runDir, state, "blocked", {
              phase: "complete",
              result: parsedWorkerResult,
              error: { code: "context_missing", message: parsedWorkerResult.missingContext.join("; ") },
            }, lock);
            continue;
          }
          await executeControllerVerification(contract, runDir, node, state, lock);
          if (!state.verification?.passed) {
            applyVerificationFailure(contract, node, state, runDir, null, lock, states, campaign.path);
            continue;
          }
        } else {
          state.result = workerResult ?? state.result;
        }
        const recoveredInvocation = state.invocations?.find((invocation) => invocation.id === recovery.invocationId);
        const hadUsage = Boolean(recoveredInvocation?.usage);
        const hadCost = recoveredInvocation ? Object.hasOwn(recoveredInvocation, "costUsd") : false;
        state.invocations = closePersistedInvocation(
          state.invocations,
          recovery.invocationId,
          hadUsage ? undefined : recovery.usage,
          hadCost ? undefined : recovery.costUsd,
        );
        state.costUsd = invocationCost(state);
        settleInvocation(runDir, /** @type {string | Invocation} */ (recoveredInvocation ?? recovery.invocationId), {
          status: recovery.kind,
          usage: recoveredInvocation?.usage ?? recovery.usage ?? null,
          costUsd: typeof recoveredInvocation?.costUsd === "number" ? recoveredInvocation.costUsd : recovery.costUsd ?? null,
          structuredResult: recovery.result !== null && recovery.result !== undefined,
          result: recovery.result ?? null,
          receipts: providerReceipts(/** @type {{continuationId?: string|null}|null|undefined} */ (/** @type {unknown} */ (recovery))),
        });
        if (!persistedRecovery) recordExecutionOverride(runDir, state, {
          kind: "recovery",
          decision: recovery.kind === "rejudge" ? "rejudge" : "adopted",
          invocationId: recovery.invocationId,
          phase: recovery.phase,
          result: recovery.result,
          usage: recovery.usage,
          costUsd: recovery.costUsd,
          reason: recovery.kind === "rejudge"
            ? `judge invocation ${recovery.invocationId} was not adopted; completed worker stream was re-judged`
            : `${recovery.phase} invocation ${recovery.invocationId} completed after controller loss`,
        }, lock);
        if (recovery.phase === "worker" && node.gate.enabled) {
          transition(runDir, state, "pending", { phase: "judge", error: null, blockedBy: [] }, lock);
        } else if (recovery.phase === "judge") {
          await applyJudgeResult(contract, node, state, recovery.result, runDir, lock, null, states, campaign.path);
        } else {
          await settleDone(contract, node, state, runDir, lock, states, campaign.path, { phase: "complete", error: null, blockedBy: [] });
        }
        continue;
      }
      if (recovery?.kind === "restart") {
        const restartInvocation = state.invocations?.find((item) => item.id === recovery.invocationId)
          ?? [...(state.invocations ?? [])].reverse()[0];
        const unknownEffectId = recovery.invocationId ?? lastInvocationId;
        const recoveryPhase = recovery.phase ?? restartInvocation?.phase ?? "worker";
        // A restart of a result-materialization turn means the one permitted
        // result-only turn already ran and left no canonical result. It must
        // fail terminally instead of becoming fresh implementation work.
        if (restartInvocation?.phase === "worker" && isResultMaterializationInvocation(restartInvocation)) {
          if (recovery.invocationId) {
            state.invocations = closePersistedInvocation(state.invocations, recovery.invocationId, recovery.usage, recovery.costUsd);
            if (!hasOperationSettlement(runDir, recovery.invocationId)) {
              settleInvocation(runDir, restartInvocation, {
                status: "failed",
                error: { code: "missing_worker_result", message: "result-only materialization produced no canonical worker result" },
                reason: recovery.reason ?? undefined,
                nextState: "failed",
              });
            }
          }
          state.costUsd = invocationCost(state);
          transition(runDir, state, "failed", {
            phase: "worker",
            error: { code: "missing_worker_result", message: "result-only materialization produced no canonical worker result before the controller was interrupted" },
          }, lock);
          continue;
        }
        if (recoveryPhase === "worker" || recoveryPhase === "judge") {
          const unknownInvocation = restartInvocation?.id === unknownEffectId
            ? restartInvocation
            : state.invocations?.find((item) => item.id === unknownEffectId);
          const workerInvocation = unknownInvocation?.phase === "worker"
            ? unknownInvocation
            : [...(state.invocations ?? [])].reverse().find((item) => item.phase === "worker");
          const hasUnknownEffect = Boolean(
            unknownEffectId
            && hasOperationIntent(runDir, unknownEffectId)
            && operationNeedsRecovery(runDir, unknownEffectId),
          );
          if (hasUnknownEffect) {
            // The controller died inside the spawn→settlement window: this
            // attempt's workspace effects are unknown until proven otherwise.
            const resolution = await resolveUnknownEffect(contract, runDir, node, state, workerInvocation, lock);
            const targetInvocation = unknownInvocation ?? workerInvocation ?? unknownEffectId;
            const targetUsage = unknownInvocation?.usage ?? recovery.usage ?? null;
            const targetCost = typeof unknownInvocation?.costUsd === "number" ? unknownInvocation.costUsd : recovery.costUsd ?? null;
            settleInvocation(runDir, /** @type {string | Invocation} */ (targetInvocation ?? unknownEffectId), {
              status: resolution.action === "replay" ? "safe_replay" : "reconciled",
              usage: targetUsage,
              costUsd: targetCost,
              receipts: providerReceiptsFromInvocationTail(contract, unknownInvocation ?? workerInvocation),
              unknownEffect: true,
              classification: "unknown_effect",
              reason: resolution.action === "replay"
                ? "unknown_effect resolved as safe replay"
                : resolution.reason,
            });
            if (!persistedRecovery) recordExecutionOverride(runDir, state, {
              kind: "recovery",
              decision: resolution.action === "replay" ? "safe_replay" : "reconciled",
              invocationId: unknownEffectId,
              phase: recoveryPhase,
              reason: resolution.action === "replay"
                ? "unknown_effect resolved as safe replay; scope clean and deterministic verification passed"
                : resolution.reason,
            }, lock);
            if (resolution.action === "replay") {
              if (recoveryPhase === "judge") {
                // A judge has no workspace effect of its own. Replaying it
                // must keep the accepted worker result and schedule a fresh
                // judge invocation rather than rerunning the worker.
                transition(runDir, state, "pending", { phase: "judge", error: null, blockedBy: [] }, lock);
                continue;
              }
            }
            if (resolution.action === "reconcile") {
              transition(runDir, state, "blocked", {
                phase: recoveryPhase,
                error: { code: "unknown_effect_reconciled", message: excerpt(resolution.reason) },
              }, lock);
              continue;
            }
          }
        }
        if (recovery.phase === "worker" || restartInvocation?.phase === "worker") {
          const invocation = restartInvocation
            ?? [...(state.invocations ?? [])].reverse().find((item) => item.phase === "worker");
          if (reconcileAmbiguousWorkerRestart(contract, runDir, node, state, invocation, recovery, persistedRecovery, lock)) continue;
        }
        const recoveredInvocation = state.invocations?.find((invocation) => invocation.id === recovery.invocationId);
        const hadUsage = Boolean(recoveredInvocation?.usage);
        const hadCost = recoveredInvocation ? Object.hasOwn(recoveredInvocation, "costUsd") : false;
        if (recovery.invocationId) {
          state.invocations = closePersistedInvocation(
            state.invocations,
            recovery.invocationId,
            hadUsage ? undefined : recovery.usage,
            hadCost ? undefined : recovery.costUsd,
          );
          if (!hasOperationSettlement(runDir, recovery.invocationId)) {
            settleInvocation(runDir, recoveredInvocation ?? recovery.invocationId, {
              status: "restarted",
              usage: recoveredInvocation?.usage ?? recovery.usage ?? null,
              costUsd: typeof recoveredInvocation?.costUsd === "number" ? recoveredInvocation.costUsd : recovery.costUsd ?? null,
              receipts: providerReceiptsFromInvocationTail(contract, recoveredInvocation ?? restartInvocation),
              error: recovery.error ?? null,
              reason: recovery.reason,
            });
          }
        }
        const replayingJudge = recoveryPhase === "judge"
          && (persistedRecovery?.decision === "safe_replay"
            || readOperationSettlement(runDir, recovery.invocationId ?? "")?.status === "safe_replay");
        if (replayingJudge) {
          state.costUsd = invocationCost(state);
          transition(runDir, state, "pending", { phase: "judge", error: null, blockedBy: [] }, lock);
          continue;
        }
        state.costUsd = invocationCost(state);
        if (!persistedRecovery) recordExecutionOverride(runDir, state, {
          kind: "recovery",
          decision: "restart",
          invocationId: recovery.invocationId,
          phase: recovery.phase,
          result: recovery.result,
          usage: recovery.usage,
          costUsd: recovery.costUsd,
          reason: recovery.reason,
        }, lock);
      }
      transition(runDir, state, "pending", { phase: "waiting", error: null, blockedBy: [] }, lock);
    }
    // A resume that actually changed node state clears the durable attention
    // anchor, so a later park starts a fresh re-nag interval. A resume that
    // threw before changing anything never reaches this point and leaves the
    // anchor intact, which is what keeps the attention live.
    if (statesFingerprint(states) !== stateFingerprintBefore) resumeMetadata.attention = null;
    const outcome = await driveRun(contract, runDir, states, campaign, lock, sourceIdentity, resumeMetadata, options);
    syncAgentSignal(runsDir);
    return outcome;
  } catch (error) {
    lock.release();
    throw error;
  }
}
/**
 * @param {NodeSnapshot} state
 * @returns {boolean}
 */
export function isBlockedContextTerminal(state) {
  return state.status === "blocked" && state.error?.code === "context_missing";
}
/**
 * The default number of discovery rounds a `resume --reauthor` spends widening
 * one refused packet. The budget is hard: the round after this one never runs.
 */
export const DEFAULT_REAUTHOR_ROUNDS = 1;
/** One round of the reauthor budget: its proposal, candidate, verdict, findings. */
/** @typedef {{accepted: boolean, round: number, additions: import("../contract/scope-findings.mjs").ReauthorAdditions, packet: import("../contract/index.mjs").TaskPacket, candidate: Record<string, unknown>, widened: ValidatedContract|null, findings: string[]}} ReauthorRound */
/**
 * Run the bounded discovery pass for one `context_missing` node, validate the
 * widened packet against the whole contract (per-node closure, the cross-node
 * pair, and the write-overlap check no single packet can see), and return the
 * decision. The caller owns applying it: an accepted packet below the approval
 * threshold, or any packet the operator approved, is persisted and the node
 * re-dispatched; everything else leaves the node refused.
 *
 * @param {{contract: ValidatedContract, contractPath: string, runDir: string, node: import("../contract/index.mjs").ValidatedNode, state: NodeSnapshot, discover: (context: {round: number, node: import("../contract/index.mjs").ValidatedNode, state: NodeSnapshot, missingContext: string[], findings: string[]}) => (import("../contract/scope-findings.mjs").ReauthorAdditions|Promise<import("../contract/scope-findings.mjs").ReauthorAdditions>), rounds?: number, approve?: boolean, approveBelow?: string}} options
 * @returns {Promise<{accepted: boolean, roundsUsed: number, last: ReauthorRound|null, history: ReauthorRound[], applied: boolean, outcome: string, record: Record<string, unknown>, contract: ValidatedContract|null, raw: Record<string, unknown>|null}>}
 */
export async function reauthorRefusedNode(options) {
  const { contract, contractPath, runDir, node, state, discover, rounds = DEFAULT_REAUTHOR_ROUNDS, approve = false, approveBelow } = options;
  if (!isBlockedContextTerminal(state)) throw new Error(`node ${node.id} is not blocked on missing context, so it cannot be reauthored`);
  if (typeof discover !== "function") throw new TypeError("resume --reauthor requires a discovery runner");
  const raw = JSON.parse(readFileSync(contractPath, "utf8"));
  const refused = /** @type {{missingContext?: string[]}|null|undefined} */ (state.result);
  const missingContext = Array.isArray(refused?.missingContext) ? refused.missingContext : [];
  const failureCause = classifyFailureCause(node, state);
  const budget = await runBoundedRounds(rounds, async (round, history) => {
    const additions = (await discover({ round, node, state, missingContext, findings: history.flatMap((item) => item.findings) })) ?? {};
    const packet = widenTaskPacket(node.taskPacket, additions);
    const candidate = replacePacketInContract(raw, node.id, packet);
    const findings = reauthorWriteConflicts(contract.nodes, node.id, additions.writeFiles).map((conflict) => conflict.reason);
    /** @type {ValidatedContract|null} */
    let widened = null;
    try {
      widened = validateContract(candidate, contractPath);
    } catch (error) {
      findings.push(errorMessage(error));
    }
    const accepted = widened !== null && findings.length === 0;
    if (accepted && widened) {
      const replacement = widened.nodes.find((item) => item.id === node.id);
      if (replacement) /** @type {any} */ (candidate).nodes.find((/** @type {any} */ item) => item.id === node.id).packetHash = replacement.packetHash;
    }
    return { accepted, round, additions, packet, candidate, widened, findings };
  });
  const last = budget.last;
  const outcome = budget.accepted ? (reauthorApproved(node, { approve, approveBelow }) ? "applied" : "approval_required") : "rounds_exhausted";
  const record = reauthorProposalRecord({
    nodeId: node.id, outcome, riskTier: reauthorRiskTier(node), budget: rounds, roundsUsed: budget.roundsUsed,
    additions: last?.additions, packet: last?.packet, findings: last?.findings, history: budget.history, failureCause,
  });
  appendJsonl(join(runDir, "reauthor.jsonl"), record);
  return {
    ...budget,
    applied: outcome === "applied",
    outcome,
    record,
    contract: budget.accepted ? last?.widened ?? null : null,
    raw: budget.accepted ? last?.candidate ?? null : null,
  };
}
/**
 * The operator-answer result summary for a human-step node's `done`
 * transition, bounded to the worker-result protocol's own summary ceiling
 * (`contract/worker-result.mjs`'s `RESULT_LIMITS.summaryBytes`) since this
 * writes the same `result.summary` field a provider's own answer would.
 *
 * @param {string} text
 * @returns {string}
 */
function boundedSummary(text) {
  const maxBytes = 4 * 1024;
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return `${Buffer.from(text, "utf8").subarray(0, maxBytes - 1).toString("utf8")}…`;
}
/**
 * The routing write that opens the next tier-exhaustion generation, or null
 * when this re-dispatch is not one: the generation counter bumps by exactly
 * one and the evidence starts over empty, both in the same transition that
 * re-dispatches the node. The counter is never reset and the evidence is never
 * carried forward; any other retry or rejudge leaves routing untouched.
 *
 * @param {NodeSnapshot} state
 * @returns {Record<string, unknown>|null}
 */
function tierExhaustionRestart(state) {
  if (state.status !== "blocked" || state.error?.code !== "runtime_tier_exhausted") return null;
  const role = state.phase === "judge" ? "judge" : "worker";
  return {
    ...(state.routing ?? {}),
    tierExhaustionCycle: (state.routing?.tierExhaustionCycle ?? 0) + 1,
    tierExhaustion: { role, candidates: [] },
  };
}
/**
 * Read the operator's answer file relative to the current working directory —
 * the operator's own shell, never `contract.cwd` — enforcing the same hard
 * byte ceiling the other bounded prompt sections use.
 *
 * @param {string} path
 * @returns {string}
 */
function readOperatorAnswer(path) {
  let text;
  try {
    text = readFileSync(resolve(path), "utf8");
  } catch (error) {
    throw new Error(`cannot read answer file ${path}: ${errorMessage(error)}`);
  }
  if (Buffer.byteLength(text, "utf8") > OPERATOR_ANSWER_MAX_BYTES) {
    throw new Error(`answer file exceeds ${OPERATOR_ANSWER_MAX_BYTES} bytes`);
  }
  return text;
}
/**
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {Map<string, NodeSnapshot>} states
 * @param {LockHandle} lock
 * @param {string} campaignPath
 * @returns {Promise<import("../repo/integrate.mjs").IntegrationResult|null>}
 */
export async function recoverIntegrationTransactions(contract, runDir, states, lock, campaignPath) {
  return recoverIntegrations({
    repo: contract.cwd,
    runDir,
    runId: contract.id,
    verifyCandidate: async (workspace, transaction) => {
      const node = contract.nodes.find((candidate) => candidate.id === transaction.node);
      const state = states.get(transaction.node);
      if (!node || !state) return { passed: false, error: "journal references an unknown node" };
      return verifyCandidateWorkspace(contract, node, state, runDir, workspace);
    },
    onAccepted: async (transaction) => {
      const state = states.get(transaction.node);
      if (!state) return;
      // Once a `done` transition for this attempt was already durably
      // recorded, every effect this transaction owns (ref move, done-write,
      // cleanup, terminal event) was already fully applied — on some earlier
      // resume, or in the same process that accepted it. A later reset of
      // node status (recovery exercising a different concern for the same
      // attempt) is not evidence that the crash this callback recovers from
      // ever happened; forcing "done" again here would stomp that unrelated
      // recovery outcome.
      if (state.attempt === transaction.attempt && hasDoneEvent(runDir, state.id, state.attempt)) return;
      const path = state.attempt === transaction.attempt && state.worktree?.path
        ? state.worktree.path
        : attemptWorktreePath(runDir, contract.id, transaction.node, transaction.attempt);
      if (state.attempt === transaction.attempt && state.status !== "done") {
        transition(runDir, state, "done", {
          phase: "complete",
          integratedHead: transaction.candidateSha,
          worktree: { ...(state.worktree ?? {}), status: "removed", commit: transaction.attemptSha, baseSha: transaction.previousRunRefTip },
        }, lock);
      }
      if (state.attempt === transaction.attempt && state.status === "done") ensureTerminalEvent(runDir, state, lock);
      removeWorktree(contract.cwd, path);
    },
    onVerificationFailure: async (transaction) => {
      const node = contract.nodes.find((candidate) => candidate.id === transaction.node);
      const state = states.get(transaction.node);
      if (!node || !state || SETTLED.has(state.status)) return;
      const verdict = verificationFailureWithScope(verificationFailureVerdict(contract, state), state.scope);
      verdict.summary = "integrated candidate verification failed during recovery";
      applyRejection(contract, node, state, runDir, null, lock, states, campaignPath, verdict, {
        code: "verification_failed",
        label: "candidate-verification",
      });
    },
    onConflict: async (transaction) => {
      const state = states.get(transaction.node);
      if (!state || SETTLED.has(state.status)) return;
      const paths = transaction.conflictingPaths?.length ? transaction.conflictingPaths.join(", ") : "unknown paths";
      transition(runDir, state, "blocked", {
        phase: "complete",
        error: { code: "integration_conflict", message: `integration conflict in: ${paths}` },
      }, lock);
      await raiseNodeAttention(campaignPath, runDir, state, "integration_conflict");
    },
    onConcurrentMove: async (transaction) => {
      const state = states.get(transaction.node);
      if (!state || SETTLED.has(state.status)) return;
      transition(runDir, state, "blocked", {
        phase: "complete",
        error: { code: "integration_concurrent_move", message: `run ref moved from ${transaction.previousRunRefTip} to ${transaction.currentRunRefTip ?? "unknown"}` },
      }, lock);
      await raiseNodeAttention(campaignPath, runDir, state, "integration_concurrent_move");
    },
  });
}
