/**
 * Verification the controller runs itself, in the attempt workspace, after the
 * worker says it is done.
 *
 * The worker is also told to run these commands, and its word is not the proof:
 * the controller re-runs them and persists each attempt, because a worker that
 * claims a passing suite it never ran is exactly the failure this exists to
 * catch. `recoverVerificationAttempts` reads back what a crashed controller had
 * already proved, so a resume does not pay for the same suite twice.
 */
import { attemptWorkspace, untrackedPaths, worktreeTree } from "../repo/worktree.mjs";
import { boundedUtf8, errorMessage } from "../util.mjs";
import { compactVerification } from "../contract/verification.mjs";
import { MAX_SCOPE_FINDING_PATHS } from "../contract/scope-findings.mjs";
import { closesPhase } from "../contract/final-verification.mjs";
import { join } from "node:path";
import { terminateInvocation } from "./process.mjs";
import { writeNode } from "./state.mjs";
import { headTreeId, runVerification } from "./run-command.mjs";
import { argvEqual, boundedVerificationAttemptResult, nodeVerificationCommands, persistVerificationAttempt, provesCommands, verificationAttemptRecords, verificationProgress, withProofSlot } from "./verification-pass.mjs";
import { checkedProof } from "./worker-check.mjs";
import { parkDuringProof } from "./settlement-overlap.mjs";

/** @typedef {import("../repo/integrate.mjs").CandidateEvidence} CandidateEvidence */
/** @typedef {import("../cli.mjs").LockHandle} LockHandle */
/** @typedef {import("../contract/index.mjs").NodeSnapshot} NodeSnapshot */
/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */
/** @typedef {import("../contract/index.mjs").ValidatedNode} ValidatedNode */
/** @typedef {import("../contract/verification.mjs").VerificationAttempt} VerificationAttempt */
/** @typedef {import("../contract/verification.mjs").VerificationCommand} VerificationCommand */
/** @typedef {import("../contract/index.mjs").VerificationState} VerificationState */
/** @typedef {import("./verification-pass.mjs").VerificationProgress} VerificationProgress */

/**
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {ValidatedNode} node
 * @param {NodeSnapshot} state
 * @param {LockHandle} lock
 * @returns {Promise<import("../contract/index.mjs").VerificationState>}
 */
export async function executeControllerVerification(contract, runDir, node, state, lock) {
  if (state.verification?.completed === true) return /** @type {import("../contract/index.mjs").VerificationState} */ (state.verification);
  const attempt = attemptWorkspace(state);
  const { commands } = nodeVerificationCommands(contract, runDir, node);
  // Taken before the pass, because this is the content the pass proves: a
  // judge edit or a leftover the suite wrote makes the sealed tree another one.
  const tree = attempt ? worktreeTree(attempt) : null;
  // A check still running for this worker is waited for here, so it is parked
  // like the pass it may replace.
  const checked = await parkDuringProof(() => checkedProof(runDir, node.id, state.attempt, tree, commands));
  if (checked) {
    state.verification = { ...checked, completed: true, attempts: [], tree };
    writeNode(runDir, state, lock);
    return state.verification;
  }
  state.verification = {
    passed: false,
    commands: [],
    completed: false,
    attempts: [...(state.verification?.attempts ?? [])],
  };
  writeNode(runDir, state, lock);
  const workspace = attempt ?? contract.cwd;
  // The mark between "worker finished" and "verification ran": what was
  // already untracked is the worker's, what appears after is the suite's.
  const untrackedBefore = attempt ? new Set(untrackedPaths(attempt)) : null;
  /** @param {VerificationAttempt} attempt @returns {VerificationProgress} */
  const progressFor = (attempt) => verificationProgress(attempt.commandIndex + 1, commands.length, /** @type {VerificationCommand|undefined} */ (commands[attempt.commandIndex])?.argv);
  try {
    // Parked for the length of the pass: the settlement's section slot goes
    // back to the overlap while these child processes run, so a sibling's
    // settlement -- and its own proof -- advances. Everything after this
    // await (judge dispatch, gate verdicts, integration) runs in the
    // re-acquired section; the proof gate below is what bounds the overlap.
    // The candidate pass in `verifyCandidateWorkspace` is deliberately not
    // parked: it runs inside the integration transaction's candidate lock,
    // and parking it would wait to re-acquire a section a sibling holds
    // while that sibling waits on this same candidate lock.
    const result = await parkDuringProof(() => withProofSlot(contract, workspace, () => runVerification(commands, workspace, {
      logDir: join(runDir, "logs", `${node.id}.${state.attempt}.verification`),
      writeFiles: node.taskPacket.writeFiles ?? [],
      // The attempt pass only: a red attempt goes back to its worker, so the
      // long proofs after its first failure wait for the retry. The candidate
      // pass below runs every command, since it decides integration.
      skipLongAfterFailure: true,
      onAttemptStart: (attempt) => persistVerificationAttempt(runDir, state, lock, attempt, progressFor(attempt)),
      onAttemptSpawn: (attempt) => persistVerificationAttempt(runDir, state, lock, attempt, progressFor(attempt)),
      onAttemptComplete: (attempt) => persistVerificationAttempt(runDir, state, lock, {
        ...attempt,
        result: boundedVerificationAttemptResult(attempt.result),
      }),
    })));
    state.verification = {
      ...compactVerification(result),
      completed: true,
      attempts: verificationAttemptRecords(state),
      tree,
    };
  } catch (error) {
    // A rebuilt object, not a spread of the prior one: a thrown error can land
    // between an `onAttemptStart` and the matching `onAttemptComplete`, and the
    // stale `progress` that start wrote must not survive into the terminal record.
    state.verification = {
      passed: false,
      commands: state.verification?.commands ?? [],
      completed: true,
      error: boundedUtf8(errorMessage(error), 4 * 1024),
      attempts: verificationAttemptRecords(state),
    };
  }
  if (attempt && untrackedBefore) {
    const artifacts = verificationArtifacts(node, state, untrackedBefore, untrackedPaths(attempt));
    if (artifacts.length) state.verificationArtifacts = artifacts;
    else delete state.verificationArtifacts;
  }
  writeNode(runDir, state, lock);
  return state.verification;
}

/**
 * RM-052, measured on `rec-audit-remediation`: the target's suite wrote
 * `rec-wav-test-<pid>.*` into its working directory, and 14 of them crossed
 * the seal into the remediation branch. A path the verification leaves
 * untracked, outside the packet's declared writes, is recorded here and kept
 * out of the seal. An earlier pass's artifact stays recorded while it is
 * still on disk, since the next pass sees it as already there. Bounded like
 * scope findings; an artifact past the bound would still be sealed.
 *
 * @param {ValidatedNode} node
 * @param {NodeSnapshot} state
 * @param {Set<string>} before
 * @param {string[]} after
 * @returns {string[]}
 */
function verificationArtifacts(node, state, before, after) {
  const files = new Set(node.taskPacket.writeFiles ?? []);
  const roots = (node.taskPacket.writeRoots ?? []).map((root) => root.replace(/\/+$/u, ""));
  const previous = new Set(state.verificationArtifacts ?? []);
  return after
    .filter((path) => !before.has(path) || previous.has(path))
    .filter((path) => !files.has(path) && !roots.some((root) => path === root || path.startsWith(`${root}/`)))
    .slice(0, MAX_SCOPE_FINDING_PATHS);
}
/**
 * @param {string} runDir
 * @param {NodeSnapshot} state
 * @param {LockHandle} lock
 * @returns {Promise<void>}
 */
export async function recoverVerificationAttempts(runDir, state, lock) {
  const active = (state.verification?.attempts ?? []).filter((attempt) => attempt.status === "active");
  if (!active.length) return;
  for (const attempt of active) {
    if (attempt.pid) {
      try {
    await terminateInvocation({
      id: attempt.invocationId,
      pid: attempt.pid,
      processGroupId: attempt.processGroupId,
      processStartToken: attempt.processStartToken,
    }, { graceMs: 500, killGraceMs: 1_000, runDir });
      } catch (error) {
        throw new Error(`verification attempt ${attempt.invocationId} could not be terminated: ${errorMessage(error)}`);
      }
    }
    persistVerificationAttempt(runDir, state, lock, {
      ...attempt,
      status: "crashed",
      completedAt: new Date().toISOString(),
      result: { passed: false, stdout: "", stderr: "", error: "verification controller interrupted", exitCode: null, signal: null, timedOut: false, durationMs: null },
    });
  }
  state.verification = { ...state.verification, completed: false, passed: false };
  delete state.verification.error;
  writeNode(runDir, state, lock);
}
/**
 * Re-run, once, exactly the candidate commands that failed here but passed in
 * the attempt's own recorded verification, same argv and same position. A
 * candidate whose *every* failure disagrees with the attempt this way is
 * evidence about the two worktrees' environment rather than about the work --
 * `candidateOnlyFailures` (judge-gate.mjs) already names that disagreement in
 * the rejection it phrases, and this is what earns the candidate one
 * independent confirmation before the node pays for a defect that may not be
 * its own. A candidate with even one failure that also failed in the attempt
 * is not purely divergent, so nothing is retried and the failure stands.
 *
 * `run` is the one side-effecting seam, injected so this stays unit-testable
 * without a workspace or a git repository.
 *
 * @param {import("../contract/verification.mjs").VerificationResult} result the candidate's verification result
 * @param {{commands?: Array<{argv?: string[], passed?: boolean}>}|null|undefined} attemptEvidence the attempt's own recorded verification
 * @param {(indexes: number[]) => Promise<import("../contract/verification.mjs").VerificationCommandResult[]>} run re-runs exactly the commands at `indexes`, returning their results in that order
 * @returns {Promise<import("../contract/verification.mjs").VerificationResult & {retried?: number[]}>}
 */
export async function retryDivergentCandidateCommands(result, attemptEvidence, run) {
  const commands = result?.commands ?? [];
  const failedIndexes = commands.reduce((indexes, command, index) => {
    if (!command.passed) indexes.push(index);
    return indexes;
  }, /** @type {number[]} */ ([]));
  if (!failedIndexes.length) return result;
  const attemptCommands = attemptEvidence?.commands ?? [];
  const divergent = failedIndexes.every((index) => {
    const counterpart = attemptCommands[index];
    return counterpart?.passed === true && argvEqual(commands[index]?.argv, counterpart.argv);
  });
  if (!divergent) return result;
  const retried = await run(failedIndexes);
  const merged = [...commands];
  failedIndexes.forEach((index, position) => { merged[index] = retried[position]; });
  return { ...result, commands: merged, passed: merged.every((command) => command.passed), retried: failedIndexes };
}
/**
 * Marks whether the integration candidate's own verification pass is running
 * right now, nested inside the attempt's own already-completed verification
 * record rather than as a new node-snapshot field: that record's validator
 * (`validateVerificationSnapshot`) accepts extra keys, where the node
 * snapshot's own strict field list would reject one. Status surfaces read it
 * to tell "still verifying the sealed candidate" apart from "waiting on the
 * judge", which otherwise both read as whatever phase the attempt last
 * dispatched under.
 *
 * @param {string} runDir
 * @param {NodeSnapshot} state
 * @param {LockHandle|null} lock
 * @param {boolean} active
 */
function markCandidateVerification(runDir, state, lock, active) {
  state.verification = /** @type {VerificationState} */ ({ ...(state.verification ?? { passed: false, commands: [], completed: false }), candidate: active });
  writeNode(runDir, state, lock);
}
/**
 * Whether the attempt's own pass already proved this candidate: the same
 * commands, green, over the same git tree. Measured 2026-12-21 on a downstream
 * campaign: 117 of 128 candidates had the tree their attempt had just been
 * verified on, and re-running those cost 4.8 of the campaign's 67 hours; the
 * four that failed were flakes or environment, none a defect in the work.
 *
 * The node that closes the phase is never spared. A candidate worktree is
 * clean where an attempt's is not, so one full pass over the final tree is
 * what still catches a file the work needs and git ignores.
 *
 * @param {ValidatedContract} contract
 * @param {ValidatedNode} node
 * @param {NodeSnapshot} state
 * @param {string} workspace
 * @param {VerificationCommand[]} commands
 * @param {Set<string>} settledIds
 * @returns {boolean}
 */
function provenByAttempt(contract, node, state, workspace, commands, settledIds) {
  const proof = state.verification;
  if (!proof?.completed || !proof.tree || closesPhase(contract, node, settledIds)) return false;
  return provesCommands(commands, proof) && headTreeId(workspace) === proof.tree;
}
/**
 * @param {ValidatedContract} contract
 * @param {ValidatedNode} node
 * @param {NodeSnapshot} state
 * @param {string} runDir
 * @param {string} workspace
 * @param {LockHandle|null} [lock]
 * @returns {Promise<import("../repo/integrate.mjs").CandidateEvidence>}
 */
export async function verifyCandidateWorkspace(contract, node, state, runDir, workspace, lock = null) {
  const { commands, settledIds } = nodeVerificationCommands(contract, runDir, node);
  if (provenByAttempt(contract, node, state, workspace, commands, settledIds)) {
    return { passed: true, provenByAttempt: true, tree: state.verification?.tree };
  }
  markCandidateVerification(runDir, state, lock, true);
  try {
    const result = await withProofSlot(contract, workspace, () => runVerification(commands, workspace, {
      logDir: join(runDir, "logs", `${node.id}.${state.attempt}.candidate-verification`),
      writeFiles: node.taskPacket.writeFiles ?? [],
    }));
    /** @type {import("../contract/verification.mjs").VerificationResult & {retried?: number[]}} */
    let settled = result;
    if (!result.passed) {
      settled = await retryDivergentCandidateCommands(result, state.verification, async (indexes) => {
        const subset = indexes.map((index) => commands[index]);
        const rerun = await withProofSlot(contract, workspace, () => runVerification(subset, workspace, {
          logDir: join(runDir, "logs", `${node.id}.${state.attempt}.candidate-retry`),
          writeFiles: node.taskPacket.writeFiles ?? [],
        }));
        return rerun.commands;
      });
    }
    const compacted = compactVerification(settled);
    return settled.retried ? { ...compacted, retried: settled.retried } : compacted;
  } catch (error) {
    return { passed: false, error: boundedUtf8(errorMessage(error), 4 * 1024) };
  } finally {
    markCandidateVerification(runDir, state, lock, false);
  }
}
