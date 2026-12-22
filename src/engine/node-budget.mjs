/**
 * How long a node may be silent before it counts as frozen.
 *
 * Separate from the loop because it is arithmetic over the contract alone: the
 * scheduler reports it on every heartbeat and the supervisor judges by it.
 */
import { finalVerificationCommands, gateProofTimeoutMs, sharedVerificationCommands } from "../contract/final-verification.mjs";

/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */
/** @typedef {import("../contract/index.mjs").ValidatedNode} ValidatedNode */

/**
 * The wall-clock milliseconds one verification-command set may legitimately
 * occupy: each command's own `timeoutSec` repeated `repeat` times. The schema
 * already normalizes `timeoutSec` to 120 and `repeat` to 1, but a caller may
 * hand an un-normalized command, so both are defaulted here too.
 *
 * @param {import("../contract/index.mjs").VerificationCommand[]|undefined} commands
 * @returns {number}
 */
export function verificationBudgetMs(commands) {
  return (commands ?? []).reduce((total, command) => {
    const timeoutSec = typeof command?.timeoutSec === "number" ? command.timeoutSec : 120;
    const repeat = Number.isInteger(command?.repeat) && /** @type {number} */ (command.repeat) > 0 ? /** @type {number} */ (command.repeat) : 1;
    return total + timeoutSec * repeat * 1_000;
  }, 0);
}

/**
 * The budget a node is judged against, in milliseconds. It is the sum of every
 * bounded phase the node can legitimately occupy without a state transition:
 * its worker invocation (`timeoutSec`), its packet verification plus the
 * contract's `sharedVerification` and, when it is phase-terminal, the
 * contract's `finalVerification`, an integration candidate run of that same
 * set, and the bounded command proofs of its gate. A frozen node is one that
 * has been silent longer than this, not merely longer than the worker timeout,
 * because a legitimate verification can be minutes long and must not be
 * mistaken for a freeze.
 *
 * @param {ValidatedContract} contract
 * @param {ValidatedNode} node
 * @returns {number}
 */
export function nodeBudgetBasisMs(contract, node) {
  const defaultTimeoutMs = (node.timeoutSec ?? contract.timeoutSec ?? 60) * 1_000;
  const sharedMs = verificationBudgetMs(sharedVerificationCommands(contract));
  const packetMs = verificationBudgetMs(node.taskPacket?.verification);
  const finalMs = verificationBudgetMs(finalVerificationCommands(contract, node));
  // The controller runs the packet set (with the contract-level shared set) once
  // after the worker and once against the integration candidate, and the
  // finalVerification set with each.
  const attemptMs = packetMs + sharedMs;
  const candidateMs = attemptMs + finalMs;
  const gateTimeoutMs = gateProofTimeoutMs(node, contract);
  const commandProofs = (node.definitionOfDone ?? []).filter((item) => item.proof?.kind === "command").length;
  return defaultTimeoutMs + attemptMs + candidateMs + commandProofs * gateTimeoutMs + finalMs;
}
