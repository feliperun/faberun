/**
 * The verification a worker asks for before it reports (`faberun check`).
 *
 * A worker's own sandbox often cannot run what the controller will judge it by:
 * it may not bind a port, signal a process or reach a database. Measured
 * 2026-12-21 on a downstream campaign, 27 of 64 first attempts of one runtime
 * and 36 of 40 of another were rejected, and every rejection starts a new
 * session. Here the controller runs the same commands with its own permissions
 * while the worker waits, so a red command is read inside the session that can
 * still fix it.
 *
 * The two sides meet in a mailbox in the attempt worktree's `.runs/`, the one
 * place a sandboxed worker can write and no snapshot reads. The pass runs on a
 * separate worktree holding the worker's files as they were when it asked:
 * nothing the suite leaves behind lands in the worker's scope, and an edit made
 * meanwhile cannot change what was proved. That is what lets the settlement
 * take a green check as the attempt's verification when the files are the same.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../util.mjs";
import { LockLostError } from "../run/lock.mjs";
import { RUNS_DIR_NAME } from "../run/paths.mjs";
import { readJson, writeJsonAtomic } from "../run/store.mjs";
import { compactVerification } from "../contract/verification.mjs";
import { sharedVerificationCommands } from "../contract/final-verification.mjs";
import { runsShellCommands, writesWorkspace } from "../harnesses/index.mjs";
import { attemptWorkspace, createCheckWorktree, removeWorktree, worktreeTree } from "../repo/worktree.mjs";
import { runVerification } from "./run-command.mjs";
import { failedCommandLines } from "./retry.mjs";
import { writeNode } from "./state.mjs";
import { boundedVerificationAttemptResult, nodeVerificationCommands, persistVerificationAttempt, provesCommands, verificationProgress, withProofSlot } from "./verification-pass.mjs";

/** @typedef {import("../cli.mjs").LockHandle} LockHandle */
/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */
/** @typedef {import("../contract/verification.mjs").VerificationCommand} VerificationCommand */
/** @typedef {import("../contract/verification.mjs").VerificationResult} VerificationResult */
/** @typedef {import("./process.mjs").Job} Job */
/** @typedef {{id: string, status: "passed"|"failed"|"unavailable", text: string, at: string}} CheckAnswer */
/** @typedef {{job: Job, tree: string|null, abort: AbortController, done: Promise<void>, creditedTicks: bigint}} ActiveCheck */

/**
 * Passes one attempt may ask for. Not measured: it is a stop for a worker that
 * loops, since the time a check takes is not charged to the node's timeout.
 */
const MAX_CHECKS_PER_ATTEMPT = 8;

/** Checks in flight, by run and node; a node has at most one. @type {Map<string, ActiveCheck>} */
const active = new Map();

/** @param {string} runDir @param {string} nodeId @returns {string} */
const checkKey = (runDir, nodeId) => `${runDir}\0${nodeId}`;

/** @param {string} workspace @returns {string} */
function checkMailbox(workspace) {
  return join(workspace, RUNS_DIR_NAME, "check");
}

/** @param {string} mailbox @returns {string} */
export const checkRequestPath = (mailbox) => join(mailbox, "request.json");

/** @param {string} mailbox @returns {string} */
export const checkAnswerPath = (mailbox) => join(mailbox, "answer.json");

/** @param {string} runDir @param {string} nodeId @param {number} attempt @returns {string} */
const proofPath = (runDir, nodeId, attempt) => join(runDir, "logs", `${nodeId}.${attempt}.check.json`);

/** @param {string} mailbox @returns {string|null} the id of the request waiting there */
function requestedId(mailbox) {
  try {
    const id = /** @type {{id?: unknown}} */ (JSON.parse(readFileSync(checkRequestPath(mailbox), "utf8"))).id;
    return typeof id === "string" && id ? id : null;
  } catch {
    // No request, or one the worker mangled: either way there is nothing to run.
    return null;
  }
}

/**
 * One pass of the scheduler's loop over the live workers: start the check each
 * one asked for, keep the clocks of a waiting worker from counting against it,
 * and stop a check nobody is waiting for any more.
 *
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {Map<string, Job>} running
 * @param {Map<string, unknown>} settling nodes whose worker closed and is being settled
 * @param {LockHandle} lock
 */
export function serveWorkerChecks(contract, runDir, running, settling, lock) {
  for (const [nodeId, job] of running) {
    if (job.phase !== "worker" || job.closed) continue;
    const current = active.get(checkKey(runDir, nodeId));
    if (current) {
      if (current.job === job) creditWait(current);
      else current.abort.abort();
      continue;
    }
    const workspace = attemptWorkspace(job.state);
    const id = workspace ? requestedId(checkMailbox(workspace)) : null;
    if (!workspace || !id || job.lastCheckId === id) continue;
    job.lastCheckId = id;
    startCheck(contract, runDir, job, workspace, id, lock);
  }
  for (const [key, check] of active) {
    const nodeId = check.job.node.id;
    if (key === checkKey(runDir, nodeId) && !running.has(nodeId) && !settling.has(nodeId)) check.abort.abort();
  }
}

/**
 * A worker waiting for its check produces no provider event, and it is the
 * controller that is busy: neither the stall clock nor the node's own timeout
 * advances meanwhile.
 *
 * @param {ActiveCheck} check
 */
function creditWait(check) {
  const now = process.hrtime.bigint();
  check.job.startedTicks += now - check.creditedTicks;
  check.job.progressTicks = now;
  check.job.lastOutputAt = Date.now();
  check.creditedTicks = now;
}

/**
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {Job} job
 * @param {string} workspace
 * @param {string} id
 * @param {LockHandle} lock
 */
function startCheck(contract, runDir, job, workspace, id, lock) {
  const { node, state } = job;
  const mailbox = checkMailbox(workspace);
  const key = checkKey(runDir, node.id);
  job.checkCount = (job.checkCount ?? 0) + 1;
  /** @param {CheckAnswer["status"]} status @param {string} text */
  const answer = (status, text) => {
    // The worktree goes when its node is integrated or released.
    if (existsSync(mailbox)) writeJsonAtomic(checkAnswerPath(mailbox), { id, status, text, at: new Date().toISOString() });
  };
  if (job.checkCount > MAX_CHECKS_PER_ATTEMPT) {
    answer("unavailable", `This attempt already used its ${MAX_CHECKS_PER_ATTEMPT} checks. Write the result; the controller verifies it after you report.`);
    return;
  }
  const startedAt = Date.now();
  /** @type {ActiveCheck} */
  const check = { job, tree: worktreeTree(workspace), abort: new AbortController(), done: Promise.resolve(), creditedTicks: process.hrtime.bigint() };
  active.set(key, check);
  check.done = runCheck(contract, runDir, check, workspace, lock)
    .then(({ result, commands }) => {
      const changed = worktreeTree(workspace) !== check.tree;
      if (result.passed && check.tree) writeJsonAtomic(proofPath(runDir, node.id, state.attempt), { tree: check.tree, result });
      answer(result.passed ? "passed" : "failed", checkText(result, commands, changed));
    })
    .catch((error) => {
      // An aborted check has no reader, and a lost lock is the loop's to raise.
      if (check.abort.signal.aborted || error instanceof LockLostError) return;
      answer("unavailable", `The controller could not run the check: ${errorMessage(error)}. Write the result; it verifies the work after you report.`);
    })
    .finally(() => {
      active.delete(key);
      extendDeadline(job, Date.now() - startedAt);
    });
}

/**
 * @param {ValidatedContract} contract
 * @param {string} runDir
 * @param {ActiveCheck} check
 * @param {string} workspace
 * @param {LockHandle} lock
 * @returns {Promise<{result: VerificationResult, commands: VerificationCommand[]}>}
 */
async function runCheck(contract, runDir, check, workspace, lock) {
  const { node, state } = check.job;
  if (!check.tree) throw new Error("git could not read the attempt worktree");
  const { commands } = nodeVerificationCommands(contract, runDir, node);
  const path = createCheckWorktree({ repo: contract.cwd, runDir, runId: contract.id, nodeId: node.id, workspace, tree: check.tree });
  // Recorded on the node like any other pass, so a resumed controller finds and
  // stops the commands a crashed one left running.
  /** @param {import("../contract/verification.mjs").VerificationAttempt} attempt */
  const record = (attempt) => persistVerificationAttempt(runDir, state, lock, attempt, verificationProgress(attempt.commandIndex + 1, commands.length, commands[attempt.commandIndex]?.argv));
  try {
    const result = await withProofSlot(contract, path, () => runVerification(commands, path, {
      logDir: join(runDir, "logs", `${node.id}.${state.attempt}.check-${check.job.checkCount}`),
      writeFiles: node.taskPacket.writeFiles ?? [],
      skipLongAfterFailure: true,
      signal: check.abort.signal,
      onAttemptStart: record,
      onAttemptSpawn: record,
      onAttemptComplete: (attempt) => record({ ...attempt, result: boundedVerificationAttemptResult(attempt.result) }),
    }));
    check.abort.signal.throwIfAborted();
    return { result: compactVerification(result), commands };
  } finally {
    removeWorktree(contract.cwd, path);
    if (state.verification?.completed !== true) {
      state.verification = null;
      writeNode(runDir, state, lock);
    }
  }
}

/**
 * The recorded deadline is what a recovery holds an orphaned worker to, so it
 * moves by what the check took.
 *
 * @param {Job} job
 * @param {number} elapsedMs
 */
function extendDeadline(job, elapsedMs) {
  if (job.closed || !job.invocation.deadlineAt) return;
  job.invocation = { ...job.invocation, deadlineAt: new Date(Date.parse(job.invocation.deadlineAt) + elapsedMs).toISOString() };
  job.onInvocationUpdate?.(job.invocation);
}

/**
 * @param {VerificationResult} result
 * @param {VerificationCommand[]} commands
 * @param {boolean} changed
 * @returns {string}
 */
function checkText(result, commands, changed) {
  const stale = changed ? "\nFiles changed after this check started, so it does not cover them; run it again before you report." : "";
  if (result.passed) return `Every verification command passed (${commands.length}).${stale || " Write the result without changing anything else, and this run counts as the verification."}`;
  return [...failedCommandLines(result.commands), ...(stale ? [stale.trim()] : [])].join("\n");
}

/**
 * What a check already proved about the files the worker reported, or null. A
 * check still running over those same files is waited for instead of being
 * thrown away and started over; one over other files is stopped.
 *
 * @param {string} runDir
 * @param {string} nodeId
 * @param {number} attempt
 * @param {string|null} tree
 * @param {VerificationCommand[]} commands
 * @returns {Promise<VerificationResult|null>}
 */
export async function checkedProof(runDir, nodeId, attempt, tree, commands) {
  const current = active.get(checkKey(runDir, nodeId));
  if (current) {
    if (current.tree !== tree) current.abort.abort();
    await current.done;
  }
  const path = proofPath(runDir, nodeId, attempt);
  if (!tree || !existsSync(path)) return null;
  const proof = /** @type {{tree: string, result: VerificationResult}} */ (/** @type {unknown} */ (readJson(path)));
  return proof.tree === tree && provesCommands(commands, proof.result) ? proof.result : null;
}

/**
 * Stop every check of a run and wait for its commands to be gone.
 *
 * @param {string} runDir
 * @returns {Promise<void>}
 */
export async function stopWorkerChecks(runDir) {
  const checks = [...active].filter(([key]) => key.startsWith(`${runDir}\0`)).map(([, check]) => check);
  for (const check of checks) check.abort.abort();
  await Promise.all(checks.map((check) => check.done));
}

/**
 * Make the mailbox a worker's `faberun check` writes to, or null when this
 * worker could not use one: nothing to verify, no shell, or a sandbox it
 * cannot write in.
 *
 * @param {ValidatedContract} contract
 * @param {import("../contract/index.mjs").ValidatedNode} node
 * @param {import("../harnesses/index.mjs").HarnessRuntime} runtime
 * @param {string} workspace
 * @returns {string|null}
 */
export function openCheckMailbox(contract, node, runtime, workspace) {
  if (!writesWorkspace(runtime) || !runsShellCommands(runtime)) return null;
  if (node.taskPacket.verification.length + sharedVerificationCommands(contract).length === 0) return null;
  const mailbox = checkMailbox(workspace);
  mkdirSync(mailbox, { recursive: true });
  return mailbox;
}
