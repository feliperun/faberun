/**
 * The proof a launch owes before it pays anyone: the commands every node runs
 * pass on the base the run is cut from.
 *
 * `sharedVerification` is appended to every node, so one of its commands that
 * is already red rejects correct work on the first node and on every one after
 * it, and the worker is told to fix something it did not break. Measured
 * 2026-12-21 on a downstream campaign: 8 of its 22 stops were the contract, the
 * environment or the operator rather than the work. The commands run as the
 * controller will run them, in a worktree of the base with the same narrow
 * environment, so a variable the command never declared is missing here too.
 *
 * A packet's own commands and `finalVerification` are not asked: being red
 * until some node turns them green is what they are for.
 */
import { sharedVerificationCommands } from "../contract/final-verification.mjs";
import { baseWorktreePath, runDirectory } from "../run/paths.mjs";
import { createBaseWorktree, removeWorktree } from "../repo/worktree.mjs";
import { fail } from "../util.mjs";
import { failedCommandLines } from "./retry.mjs";
import { runVerification } from "./run-command.mjs";

/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */

/**
 * Refuse a launch whose shared verification is red on its base. A command that
 * declares `redOnBase` said so in advance and is not asked; neither is a
 * mutation entry, whose proof is about files no node has written yet.
 *
 * @param {ValidatedContract} contract
 * @param {string|undefined} baseRef
 * @returns {Promise<void>}
 */
export async function assertBaseVerified(contract, baseRef) {
  const commands = sharedVerificationCommands(contract).filter((command) => !command.redOnBase && !command.mutation);
  if (!commands.length) return;
  const path = baseWorktreePath(runDirectory(contract.cwd, contract.id), contract.id);
  try {
    createBaseWorktree({ repo: contract.cwd, path, ref: baseRef ?? "HEAD", carryFiles: contract.carryFiles ?? [] });
    const result = await runVerification(commands, path);
    if (result.passed) return;
    throw fail("base_verification_red", [
      `refusing to launch: contract.sharedVerification is already red on ${baseRef ?? "HEAD"}, so every node would be rejected for it`,
      ...failedCommandLines(result.commands),
      "Fix the base, correct the command, or give it `redOnBase` with the reason when a node of this run is what turns it green.",
    ].join("\n"));
  } finally {
    removeWorktree(contract.cwd, path);
  }
}
