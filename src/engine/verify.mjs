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
import { closesPhase, finalVerificationCommands, phaseTerminalNode, sharedVerificationCommands } from "../contract/final-verification.mjs";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { listNodeSnapshots, readNodeSnapshot } from "../run/node-store.mjs";
import { SETTLED } from "./prompts.mjs";
import { terminateInvocation } from "./process.mjs";
import { writeNode } from "./state.mjs";
import { headTreeId, runVerification } from "./run-command.mjs";
import { parkDuringProof } from "./settlement-overlap.mjs";

/** @typedef {import("../repo/integrate.mjs").CandidateEvidence} CandidateEvidence */
/** @typedef {import("../cli.mjs").LockHandle} LockHandle */
/** @typedef {import("../contract/index.mjs").NodeSnapshot} NodeSnapshot */
/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */
/** @typedef {import("../contract/index.mjs").ValidatedNode} ValidatedNode */
/** @typedef {import("../contract/verification.mjs").VerificationAttempt} VerificationAttempt */
/** @typedef {import("../contract/verification.mjs").VerificationAttemptResult} VerificationAttemptResult */
/** @typedef {import("../contract/verification.mjs").VerificationCommand} VerificationCommand */
/** @typedef {import("../contract/index.mjs").VerificationState} VerificationState */
/** @typedef {{index: number, total: number, argv: string}} VerificationProgress */

/**
 * The proof gate: the verification layer's own admission for concurrent
 * passes. R7 (phase 5) allows proofs in independent worktrees to advance
 * together, bounded by the contract's `maxParallel` — the ceiling the planner
 * already sized from this machine, and nothing higher (phase-5 restriction:
 * the host is measured before concurrency is raised). Passes that share a
 * tree can interfere, so they never overlap no matter what the budget allows:
 * the base checkout (`contract.cwd`, where a node without an attempt worktree
 * runs) and the run's one candidate worktree are each serialized under their
 * own key. The settlement overlap (`engine/settlement-overlap.mjs`) is the
 * caller that puts the budget to work: it parks a settlement for the length
 * of each pass, so two nodes' independent worktree proofs overlap through a
 * real run while this gate holds the bound, shared-tree passes, and the
 * candidate worktree's pass serialized.
 *
 * @typedef {{limit: number, active: number, held: Set<string>, waiters: {key: string, satisfy: () => void}[]}} ProofGate
 */

/** @type {WeakMap<ValidatedContract, ProofGate>} */
const proofGates = new WeakMap();

/**
 * @param {ValidatedContract} contract
 * @returns {ProofGate}
 */
function proofGateFor(contract) {
  let gate = proofGates.get(contract);
  if (!gate) {
    gate = { limit: Math.max(1, contract.maxParallel ?? 1), active: 0, held: new Set(), waiters: [] };
    proofGates.set(contract, gate);
  }
  return gate;
}

/**
 * The tree a pass runs in. `realpath` because a worktree path reached through
 * a symlinked parent (/var vs /private/var on darwin) must read as the same
 * key on every call.
 *
 * @param {string} workspace
 * @returns {string}
 */
function proofWorkspaceKey(workspace) {
  try {
    return realpathSync(workspace);
  } catch {
    // An absent workspace has no realpath; nothing can run in it anyway, so
    // the lexical resolution is as good a key as any.
    return resolve(workspace);
  }
}

/** @param {ProofGate} gate @returns {void} */
function drainProofWaiters(gate) {
  for (let index = 0; index < gate.waiters.length && gate.active < gate.limit;) {
    const waiter = /** @type {{key: string, satisfy: () => void}} */ (gate.waiters[index]);
    if (gate.held.has(waiter.key)) {
      index += 1;
      continue;
    }
    gate.waiters.splice(index, 1);
    waiter.satisfy();
  }
}

/**
 * @param {ProofGate} gate
 * @param {string} key
 * @returns {Promise<() => void>}
 */
function acquireProofSlot(gate, key) {
  return new Promise((resolveSlot) => {
    /** @returns {void} */
    const satisfy = () => {
      gate.active += 1;
      gate.held.add(key);
      let released = false;
      resolveSlot(() => {
        if (released) return;
        released = true;
        gate.active -= 1;
        gate.held.delete(key);
        drainProofWaiters(gate);
      });
    };
    if (gate.active < gate.limit && !gate.held.has(key)) {
      satisfy();
      return;
    }
    gate.waiters.push({ key, satisfy });
  });
}

/**
 * Run one verification pass holding its proof slot: the pass overlaps other
 * passes only in worktrees independent of its own, and only while the run's
 * budget has room.
 *
 * @template T
 * @param {ValidatedContract} contract
 * @param {string} workspace
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
async function withProofSlot(contract, workspace, run) {
  const release = await acquireProofSlot(proofGateFor(contract), proofWorkspaceKey(workspace));
  try {
    return await run();
  } finally {
    release();
  }
}

/**
 * The sibling phase-terminal node ids already settled, read straight off
 * disk: every node snapshot is persisted from the run's first tick (see
 * `runContract`), so a node still `pending` reads back honestly, not as
 * missing. `finalVerificationCommands` uses this to decide, at the moment a
 * phase-terminal node's own verification runs, whether it is the one that
 * closes the phase -- recomputed fresh on every call, so a retried node sees
 * its siblings' current status each time, not a decision frozen from an
 * earlier attempt.
 *
 * @param {string} runDir
 * @param {ValidatedContract} contract
 * @param {ValidatedNode} node
 * @returns {Set<string>}
 */
function settledSiblingIds(runDir, contract, node) {
  const ids = new Set();
  for (const name of listNodeSnapshots(runDir)) {
    const id = name.slice(0, -".json".length);
    if (id === node.id) continue;
    const sibling = contract.nodes.find((candidate) => candidate.id === id);
    if (!sibling || !phaseTerminalNode(contract, sibling)) continue;
    const snapshot = /** @type {{status?: string}} */ (readNodeSnapshot(runDir, id));
    if (SETTLED.has(/** @type {string} */ (snapshot.status))) ids.add(id);
  }
  return ids;
}

/**
 * The bounded `k/n · argv` shape a running node's status surfaces while a
 * verification command is in flight: the command's 1-based position among
 * every command this pass runs, and its argv joined and bounded so a long
 * command line can never threaten the node snapshot's byte ceiling.
 *
 * @param {number} index 1-based position of the command now running
 * @param {number} total command count in this verification pass
 * @param {string[]|undefined} argv
 * @returns {VerificationProgress}
 */
export function verificationProgress(index, total, argv) {
  return { index, total, argv: boundedUtf8((argv ?? []).join(" "), 120) };
}
/**
 * @param {VerificationAttemptResult|null|undefined} result
 * @returns {VerificationAttemptResult}
 */
function boundedVerificationAttemptResult(result) {
  return {
    passed: Boolean(result?.passed),
    stdout: boundedUtf8(result?.stdout ?? "", 2 * 1024),
    stderr: boundedUtf8(result?.stderr ?? "", 2 * 1024),
    error: result?.error ? boundedUtf8(result.error, 2 * 1024) : null,
    exitCode: Number.isInteger(result?.exitCode) ? result?.exitCode ?? null : null,
    signal: result?.signal ?? null,
    timedOut: Boolean(result?.timedOut),
    durationMs: Number.isFinite(result?.durationMs) ? result?.durationMs ?? null : null,
  };
}
/**
 * @param {NodeSnapshot} state
 * @returns {import("../contract/index.mjs").VerificationAttempt[]}
 */
function verificationAttemptRecords(state) {
  if (!state.verification || !Array.isArray(state.verification.attempts)) {
    state.verification = { passed: false, commands: [], completed: false, attempts: [] };
  }
  return state.verification.attempts ?? [];
}
/**
 * @param {string} runDir
 * @param {NodeSnapshot} state
 * @param {LockHandle} lock
 * @param {VerificationAttempt} attempt
 * @param {VerificationProgress} [progress] the running command's `k/n · argv`
 *   shape; omitted on completion, since a following `onAttemptStart` replaces
 *   it or the pass's final rewrite of `state.verification` drops it
 */
function persistVerificationAttempt(runDir, state, lock, attempt, progress) {
  const attempts = verificationAttemptRecords(state);
  const index = attempts.findIndex((item) => item.invocationId === attempt.invocationId);
  if (index >= 0) attempts[index] = { ...attempts[index], ...attempt };
  else attempts.push({ ...attempt, completedAt: attempt.completedAt ?? null, result: attempt.result ?? null });
  state.verification ??= { passed: false, commands: [], completed: false, attempts: [] };
  state.verification.attempts = attempts.slice(-16);
  if (progress) {
    /** @type {VerificationState & {progress?: VerificationProgress}} */
    (state.verification).progress = progress;
  }
  writeNode(runDir, state, lock);
}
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
  state.verification = {
    passed: false,
    commands: [],
    completed: false,
    attempts: [...(state.verification?.attempts ?? [])],
  };
  writeNode(runDir, state, lock);
  const attempt = attemptWorkspace(state);
  const workspace = attempt ?? contract.cwd;
  // The mark between "worker finished" and "verification ran": what was
  // already untracked is the worker's, what appears after is the suite's.
  const untrackedBefore = attempt ? new Set(untrackedPaths(attempt)) : null;
  // Taken before the pass, because this is the content the pass proves: a
  // judge edit or a leftover the suite wrote makes the sealed tree another one.
  const tree = attempt ? worktreeTree(attempt) : null;
  const commands = [...node.taskPacket.verification, ...sharedVerificationCommands(contract), ...finalVerificationCommands(contract, node, settledSiblingIds(runDir, contract, node))];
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
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function argvEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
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
  if (!proof?.completed || !proof.passed || !proof.tree || closesPhase(contract, node, settledIds)) return false;
  const proven = proof.commands ?? [];
  return proven.length === commands.length
    && commands.every((command, index) => argvEqual(command.argv, proven[index].argv))
    && headTreeId(workspace) === proof.tree;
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
  const settledIds = settledSiblingIds(runDir, contract, node);
  const commands = [...node.taskPacket.verification, ...sharedVerificationCommands(contract), ...finalVerificationCommands(contract, node, settledIds)];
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
