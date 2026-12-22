/**
 * What every verification pass over a node shares, whoever asks for it: the
 * command list, the proof slot, and the record of each running command.
 *
 * It is separate from `verify.mjs` because a pass now has two owners. The
 * settlement runs one after the worker reports, and `worker-check.mjs` runs
 * one while the worker is still working; the settlement also reads what a
 * check already proved, so the shared part cannot live in either.
 */
import { boundedUtf8 } from "../util.mjs";
import { finalVerificationCommands, phaseTerminalNode, sharedVerificationCommands } from "../contract/final-verification.mjs";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { listNodeSnapshots, readNodeSnapshot } from "../run/node-store.mjs";
import { SETTLED } from "./prompts.mjs";
import { writeNode } from "./state.mjs";

/** @typedef {import("../cli.mjs").LockHandle} LockHandle */
/** @typedef {import("../contract/index.mjs").NodeSnapshot} NodeSnapshot */
/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */
/** @typedef {import("../contract/index.mjs").ValidatedNode} ValidatedNode */
/** @typedef {import("../contract/index.mjs").VerificationState} VerificationState */
/** @typedef {import("../contract/verification.mjs").VerificationAttempt} VerificationAttempt */
/** @typedef {import("../contract/verification.mjs").VerificationAttemptResult} VerificationAttemptResult */
/** @typedef {import("../contract/verification.mjs").VerificationCommand} VerificationCommand */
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
export async function withProofSlot(contract, workspace, run) {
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
 * The commands a node is verified with right now, in the order they run, and
 * the siblings that decided whether the final set is among them.
 *
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {ValidatedNode} node
 * @returns {{commands: VerificationCommand[], settledIds: Set<string>}}
 */
export function nodeVerificationCommands(contract, runDir, node) {
  const settledIds = settledSiblingIds(runDir, contract, node);
  return {
    commands: [...node.taskPacket.verification, ...sharedVerificationCommands(contract), ...finalVerificationCommands(contract, node, settledIds)],
    settledIds,
  };
}

/**
 * Whether recorded results are a green proof of exactly these commands. A
 * mutation entry never is: its proof is about the tree it breaks and restores,
 * so it is run again every time, as a resumed pass also does.
 *
 * @param {VerificationCommand[]} commands
 * @param {{passed?: boolean, commands?: {argv: string[], passed: boolean}[]}} proof
 * @returns {boolean}
 */
export function provesCommands(commands, proof) {
  const proven = proof.commands ?? [];
  return proof.passed === true && proven.length === commands.length
    && commands.every((command, index) => !command.mutation && proven[index].passed && argvEqual(command.argv, proven[index].argv));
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
export function boundedVerificationAttemptResult(result) {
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
export function verificationAttemptRecords(state) {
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
export function persistVerificationAttempt(runDir, state, lock, attempt, progress) {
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
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function argvEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}
