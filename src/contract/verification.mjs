import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { boundedUtf8, fail, isContained, tailText } from "../util.mjs";
import { requireId } from "./assert.mjs";
import { commandFailureExcerpt, FAILURE_EXCERPT_BYTES } from "./failure-excerpt.mjs";

export const VERIFICATION_LIMITS = Object.freeze({
  stdoutBytes: 16 * 1024,
  stderrBytes: 16 * 1024,
  maxCommands: 32,
  maxRepeat: 8,
  // A verification command may declare up to half an hour. It was 600s, which
  // is below this repository's own suite: measured 2026-09-22, `npm test`
  // takes 434-473s at the default parallelism on the author's machine and 650s
  // on a Windows CI runner, and `node --test --test-concurrency=1 test/engine/`
  // -- the way a packet's verification actually runs it -- takes 1035-1058s.
  // So the one command that proves the engine could not be declared at all,
  // and a packet author's way out was `--test-name-pattern`, which exits 0
  // when it matches nothing (see AGENTS.md). A cap that pushes authors toward
  // a proof that certifies nothing is worse than a longer runaway. The node's
  // own wall clock (`contract.timeoutSec`, 2400s by default) still bounds the
  // attempt above this.
  maxTimeoutSec: 1_800,
  stateStdoutBytes: 2 * 1024,
  // The node's own ceiling (packet, shared and final commands together), so
  // every command a node runs is in its state. Measured 2026-12-17 on a
  // downstream campaign: at 16, a closing node's 25th command failed and the
  // retry read "verification controller failed to execute a command".
  stateCommands: 32,
  // After a failed command, a later one declared longer than this is skipped
  // in the attempt pass (`runVerification`'s `skipLongAfterFailure`): the
  // attempt is already red, and a full suite or an e2e run only delays the
  // retry. Measured 2026-12-17 on a downstream campaign: 62 of the 88 minutes
  // its red verification passes spent came after the first failure.
  skipAfterFailureAboveSec: 300,
  stateAttempts: 4,
  stateAttemptRecords: 16,
  stateArgvBytes: 8 * 1024,
  stateEnvBytes: 4 * 1024,
  maxArgvBytes: 32 * 1024,
  maxEnvBytes: 8 * 1024,
  snapshotEntries: 4096,
  snapshotPathBytes: 1024,
});

/**
 * The declared risk tiers and the fraction of sampled mutants a suite must kill
 * for a `mutation` verification entry to pass. The tier is what the entry
 * declares; the fraction is not re-picked per entry, so two nodes at the same
 * tier sit the same bar. The wall-clock budget that bounds how many mutants run
 * at all is a measurement, not policy, and lives with the runner that enforces
 * it (`MUTATION_TIME_BUDGET_MS`, `src/engine/mutation.mjs`).
 */
export const MUTATION_TIERS = Object.freeze({
  high: 1,
  medium: 0.75,
  low: 0.5,
});

/** @typedef {keyof typeof MUTATION_TIERS} MutationTier */

/** @typedef {"active"|"closed"|"failed"|"crashed"|"canceled"} VerificationAttemptStatus */

/**
 * One declared deterministic check: an argv command run by the controller.
 *
 * `requirementId` names the spec requirement this command is the proof of. It
 * changes nothing about how the command runs; it is what makes a duplicated
 * proof visible. Measured 2026-09-22: one broken command lived in a spec's R3,
 * in its R4 and in seven nodes' verification, and the repair reached one of
 * them — nothing could tell that the other copies had stopped agreeing,
 * because nothing recorded that they were copies of one claim.
 *
 * `redOnBase` is the author's reason why a shared command fails before any node
 * ran, which is what lets a launch past it (`engine/base-proof.mjs`).
 *
 * `exclusive` names what the command cannot share with another node's command
 * running at the same time, a port or a database (`engine/exclusive.mjs`).
 *
 * @typedef {{argv: string[], cwd?: string, timeoutSec?: number, repeat?: number, env?: string[], mutation?: {tier: MutationTier}, requirementId?: string, redOnBase?: string, exclusive?: string}} VerificationCommand
 */

/**
 * A single attempt of a verification command.
 *
 * @typedef {{attempt: number, invocationId: string, commandIndex: number, pid: number|null, processStartToken: string|null, processGroupId: number|null, startedAt: string, deadlineAt: string, status: VerificationAttemptStatus, completedAt?: string|null, result?: VerificationAttemptResult|null}} VerificationAttempt
 */

/**
 * Bounded evidence captured for one attempt.
 *
 * @typedef {{passed: boolean, stdout: string, stderr: string, error: string|null, exitCode: number|null, signal: string|null, timedOut: boolean, durationMs: number|null, signalDeath?: boolean}} VerificationAttemptResult
 */

/**
 * A command with its repeated attempts.
 *
 * @typedef {VerificationCommand & {passed: boolean, attempts: VerificationAttemptResult[], skipped?: boolean, failureExcerpt?: string}} VerificationCommandResult
 */

/**
 * Aggregated verification result.
 *
 * @typedef {{passed: boolean, commands: VerificationCommandResult[]}} VerificationResult
 */

/**
 * Callbacks and options for {@link runVerification}. `logDir` is both the
 * per-command evidence log and the checkpoint store a resumed pass serves
 * from; the serving is `engine/run-command.mjs`'s, the record's shape is
 * validated here.
 *
 * @typedef {{signal?: AbortSignal, logDir?: string, writeFiles?: string[], skipLongAfterFailure?: boolean, onAttemptStart?: (attempt: VerificationAttempt) => void, onAttemptSpawn?: (attempt: VerificationAttempt) => void, onAttemptComplete?: (attempt: VerificationAttempt) => void}} VerificationOptions
 */

/**
 * @param {unknown} cwd
 * @param {string} label
 */
function validateRelativeCwd(cwd, label) {
  if (typeof cwd !== "string" || isAbsolute(cwd) || /^[A-Za-z]:[\\/]/u.test(cwd) || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(cwd)) {
    throw fail("verification_cwd_invalid", `${label}.cwd must be a relative path without ..`);
  }
}

/**
 * @param {string} baseCwd
 * @param {string} commandCwd
 * @returns {string}
 */
export function resolveVerificationCwd(baseCwd, commandCwd = ".") {
  validateRelativeCwd(commandCwd, "verification command");
  const baseReal = realpathSync(baseCwd);
  const candidate = resolve(baseReal, commandCwd);
  const targetReal = realpathSync(candidate);
  if (!isContained(baseReal, targetReal)) {
    throw fail("verification_cwd_escape", `verification cwd escapes workspace: ${commandCwd}`);
  }
  if (!statSync(targetReal).isDirectory()) throw fail("verification_cwd_invalid", `verification cwd is not a directory: ${commandCwd}`);
  return targetReal;
}

/**
 * @param {unknown} commands
 * @param {string} label
 * @returns {VerificationCommand[]}
 */
export function validateVerificationCommands(commands, label = "verification") {
  if (!Array.isArray(commands) || commands.length > VERIFICATION_LIMITS.maxCommands) {
    throw new TypeError(`${label} must be an array of at most ${VERIFICATION_LIMITS.maxCommands} command objects`);
  }
  return commands.map((command, index) => validateVerificationCommand(command, `${label}[${index}]`));
}

/**
 * @param {unknown} command
 * @param {string} label
 * @returns {VerificationCommand}
 */
function validateVerificationCommand(command, label = "verification command") {
  if (!command || typeof command !== "object" || Array.isArray(command)) throw new TypeError(`${label} must be an argv command object`);
  const record = /** @type {Record<string, unknown>} */ (command);
  const allowed = new Set(["argv", "cwd", "timeoutSec", "repeat", "env", "mutation", "requirementId", "redOnBase", "exclusive"]);
  for (const key of Object.keys(record)) if (!allowed.has(key)) throw new TypeError(`${label} has unexpected field ${key}`);
  if (!Array.isArray(record.argv) || record.argv.length === 0 || record.argv.length > 64 || record.argv.some((item) => typeof item !== "string" || !item.trim() || Buffer.byteLength(item, "utf8") > 8 * 1024)) {
    throw new TypeError(`${label}.argv must be a non-empty array of strings`);
  }
  const argvBytes = record.argv.reduce((sum, item) => sum + Buffer.byteLength(/** @type {string} */ (item), "utf8"), 0);
  if (argvBytes > VERIFICATION_LIMITS.maxArgvBytes) throw new TypeError(`${label}.argv exceeds aggregate byte limit`);
  if (record.cwd !== undefined) validateRelativeCwd(record.cwd, label);
  const timeoutSec = record.timeoutSec === undefined ? 120 : record.timeoutSec;
  if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > VERIFICATION_LIMITS.maxTimeoutSec) throw new TypeError(`${label}.timeoutSec must be between 0 and ${VERIFICATION_LIMITS.maxTimeoutSec}`);
  // Default single attempt: the worker already ran these commands inside its
  // session and the controller run is the independent confirmation; repeating
  // by default doubled suite cost for no extra signal.
  const repeat = record.repeat === undefined ? 1 : record.repeat;
  if (typeof repeat !== "number" || !Number.isInteger(repeat) || repeat <= 0 || repeat > VERIFICATION_LIMITS.maxRepeat) throw new TypeError(`${label}.repeat must be between 1 and ${VERIFICATION_LIMITS.maxRepeat}`);
  const env = record.env ?? [];
  if (!Array.isArray(env) || env.some((name) => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))) throw new TypeError(`${label}.env must be an array of environment-variable names`);
  const envBytes = env.reduce((sum, name) => sum + Buffer.byteLength(/** @type {string} */ (name), "utf8"), 0);
  if (envBytes > VERIFICATION_LIMITS.maxEnvBytes) throw new TypeError(`${label}.env exceeds aggregate byte limit`);
  // Mutation testing is opt-in per entry: it re-runs the same argv against
  // deliberately broken copies of the node's written files. The entry declares
  // its risk tier; `MUTATION_TIERS` fixes the kill fraction each tier demands,
  // so the bar is a property of the tier, not of the author's caution.
  /** @type {{tier: MutationTier}|undefined} */
  let mutation;
  if (record.mutation !== undefined) {
    const rawMutation = record.mutation;
    if (!rawMutation || typeof rawMutation !== "object" || Array.isArray(rawMutation)) throw new TypeError(`${label}.mutation must be an object with a declared risk tier`);
    const mutationRecord = /** @type {Record<string, unknown>} */ (rawMutation);
    for (const key of Object.keys(mutationRecord)) if (key !== "tier") throw new TypeError(`${label}.mutation has unexpected field ${key}`);
    if (typeof mutationRecord.tier !== "string" || !Object.hasOwn(MUTATION_TIERS, mutationRecord.tier)) {
      throw new TypeError(`${label}.mutation.tier must be one of ${Object.keys(MUTATION_TIERS).join(", ")}`);
    }
    mutation = { tier: /** @type {MutationTier} */ (mutationRecord.tier) };
  }
  // Bounded exactly like the node-level `requirementIds` it must match against
  // (at most 128 bytes), so the two sides of the claim cannot accept different
  // ids.
  if (record.requirementId !== undefined
    && (typeof record.requirementId !== "string" || !record.requirementId.trim() || Buffer.byteLength(record.requirementId, "utf8") > 128)) {
    throw new TypeError(`${label}.requirementId must be a requirement id of at most 128 bytes`);
  }
  if (record.redOnBase !== undefined
    && (typeof record.redOnBase !== "string" || !record.redOnBase.trim() || Buffer.byteLength(record.redOnBase, "utf8") > 512)) {
    throw new TypeError(`${label}.redOnBase must be the reason the command fails on the base, at most 512 bytes`);
  }
  if (record.exclusive !== undefined) requireId(record.exclusive, `${label}.exclusive`);
  /** @type {VerificationCommand} */
  const normalized = { argv: [.../** @type {string[]} */ (record.argv)], timeoutSec, repeat, env: [.../** @type {string[]} */ (env)] };
  if (record.cwd !== undefined) normalized.cwd = /** @type {string} */ (record.cwd);
  if (mutation !== undefined) normalized.mutation = mutation;
  if (record.requirementId !== undefined) normalized.requirementId = /** @type {string} */ (record.requirementId);
  if (record.redOnBase !== undefined) normalized.redOnBase = /** @type {string} */ (record.redOnBase);
  if (record.exclusive !== undefined) normalized.exclusive = /** @type {string} */ (record.exclusive);
  return normalized;
}

/**
 * Bound a verification result for persisted node state.
 *
 * @param {VerificationResult|undefined} result
 * @returns {VerificationResult}
 */
export function compactVerification(result) {
  /** @type {VerificationCommandResult[]} */
  const commands = [];
  let argvBytes = 0;
  let envBytes = 0;
  for (const command of result?.commands ?? []) {
    if (commands.length >= VERIFICATION_LIMITS.stateCommands) break;
    const nextArgvBytes = argvBytes + command.argv.reduce((sum, item) => sum + Buffer.byteLength(String(item), "utf8"), 0);
    const nextEnvBytes = envBytes + (command.env ?? []).reduce((sum, item) => sum + Buffer.byteLength(String(item), "utf8"), 0);
    if (nextArgvBytes > VERIFICATION_LIMITS.stateArgvBytes || nextEnvBytes > VERIFICATION_LIMITS.stateEnvBytes) break;
    argvBytes = nextArgvBytes;
    envBytes = nextEnvBytes;
    commands.push({
      argv: command.argv,
      cwd: command.cwd,
      timeoutSec: command.timeoutSec,
      repeat: command.repeat,
      env: command.env,
      passed: Boolean(command.passed),
      ...(command.skipped ? { skipped: true } : {}),
      ...failureExcerptOf(command),
      attempts: (command.attempts ?? []).slice(0, VERIFICATION_LIMITS.stateAttempts).map((attempt) => ({
        ...attempt,
        stdout: tailText(attempt.stdout, command.passed ? PASSED_TAIL_BYTES : VERIFICATION_LIMITS.stateStdoutBytes),
        stderr: tailText(attempt.stderr, command.passed ? PASSED_TAIL_BYTES : VERIFICATION_LIMITS.stateStdoutBytes),
      })),
    });
  }
  return { passed: Boolean(result?.passed), commands: fitCommandState(commands) };
}

// A passing command's output is read by no retry and no verdict; its last
// lines stay for a person reading the state.
const PASSED_TAIL_BYTES = 256;
// The commands' share of a node snapshot, which `writeNode` refuses past
// 128 KiB next to the 16 process attempts and the rest of the node's state.
const COMMAND_STATE_BYTES = 48 * 1024;

/**
 * Keep the recorded commands inside their share of the snapshot, giving up
 * the least useful output first: passing tails, then failing tails (the
 * excerpt keeps the failure), then two thirds of each excerpt. What is left
 * is the argv, the exit codes and the head of each failure.
 *
 * @param {VerificationCommandResult[]} commands
 * @returns {VerificationCommandResult[]}
 */
function fitCommandState(commands) {
  const fits = () => Buffer.byteLength(JSON.stringify(commands), "utf8") <= COMMAND_STATE_BYTES;
  /** @param {(command: VerificationCommandResult) => boolean} which */
  const dropTails = (which) => {
    for (const command of commands) {
      if (which(command)) command.attempts = command.attempts.map((attempt) => ({ ...attempt, stdout: "", stderr: "" }));
    }
  };
  if (fits()) return commands;
  dropTails((command) => command.passed);
  if (fits()) return commands;
  dropTails(() => true);
  if (fits()) return commands;
  for (const command of commands) {
    if (command.failureExcerpt) command.failureExcerpt = boundedUtf8(command.failureExcerpt, FAILURE_EXCERPT_BYTES / 3);
  }
  return commands;
}

/**
 * A failed command's excerpt, taken while its whole output tail is still in
 * hand: the persisted tail is cut to `stateStdoutBytes`, and a long stack can
 * push the failing test's name out of it. A record compacted again (a served
 * checkpoint, a re-read state) keeps the excerpt it already carries.
 *
 * @param {VerificationCommandResult} command
 * @returns {{failureExcerpt?: string}}
 */
function failureExcerptOf(command) {
  if (typeof command.failureExcerpt === "string") return { failureExcerpt: boundedUtf8(command.failureExcerpt, FAILURE_EXCERPT_BYTES) };
  if (command.passed || command.skipped) return {};
  const excerpt = commandFailureExcerpt(command.attempts?.at(-1));
  return excerpt ? { failureExcerpt: excerpt } : {};
}

/**
 * A per-command checkpoint: the identity hash of everything the recorded proof
 * depends on, plus the recorded result bounded exactly like persisted state.
 * It lives beside the pass's evidence log (`checkpoint-<ordinal>.json`) and is
 * what a resumed verification pass serves instead of re-running a command.
 *
 * @typedef {{identity: string, result: VerificationCommandResult}} CommandCheckpoint
 */

/**
 * The identity of one command's proof: a hash over the workspace tree — the
 * dirty fingerprint *and* the HEAD tree id, because the fingerprint hashes
 * only the difference from HEAD and two clean trees at different commits share
 * one (review 2026-10-02: a stale passing result was served across a commit) —
 * plus the validated command, the exact child environment and the
 * dependency-inputs hash. The tree, the command, the environment and the
 * dependencies all participate — never the argv alone, which is the proof
 * cache phase 5 refuses. Key order is fixed by construction (`env` arrives in
 * `VERIFICATION_ENV_BASE_NAMES`-then-declared order and the canonical object
 * is one literal), so the hash is stable across the process restart a resume
 * is.
 *
 * @param {{treeFingerprint: string|null, headTree: string|null, command: VerificationCommand, env: Record<string, string>, dependencyHash: string}} parts
 * @returns {string}
 */
export function commandCheckpointIdentity({ treeFingerprint, headTree, command, env, dependencyHash }) {
  const canonical = { dependencyHash, command, env, headTree, treeFingerprint };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Read back a written checkpoint, failing closed: anything malformed throws
 * and the caller re-runs the command rather than serving or crashing. The
 * recorded result is re-compacted on read, so a hand-edited or oversized
 * record is either bounded to exactly what persisted state may carry or
 * rejected.
 *
 * @param {unknown} value
 * @param {string} [label]
 * @returns {CommandCheckpoint}
 */
export function parseCommandCheckpoint(value, label = "command checkpoint") {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const record = /** @type {Record<string, unknown>} */ (value);
  for (const key of Object.keys(record)) {
    if (key !== "identity" && key !== "result") throw new TypeError(`${label} has unexpected field ${key}`);
  }
  if (typeof record.identity !== "string" || !record.identity || Buffer.byteLength(record.identity, "utf8") > 128) {
    throw new TypeError(`${label}.identity must be a hash of at most 128 bytes`);
  }
  const result = /** @type {Record<string, unknown>} */ (record.result);
  if (!result || typeof result !== "object" || Array.isArray(result) || typeof result.passed !== "boolean") {
    throw new TypeError(`${label}.result must be a single-command verification result`);
  }
  if (!Array.isArray(result.commands) || result.commands.length !== 1) {
    throw new TypeError(`${label}.result must carry exactly one command`);
  }
  const compacted = compactVerification({ passed: result.passed, commands: /** @type {VerificationCommandResult[]} */ (result.commands) });
  if (compacted.commands.length !== 1) throw new TypeError(`${label}.result exceeds the persisted command bounds`);
  return { identity: record.identity, result: compacted.commands[0] };
}


/**
 * One proof, one source. A command that declares `requirementId` says it is
 * the proof of that requirement; this reports the two ways such a claim can
 * be false.
 *
 * A claim the node does not carry is a mislabel: the node's own
 * `requirementIds` are what the phase assigned it, and a command proving
 * something outside them is either the wrong id or the wrong node.
 *
 * Copies that stopped agreeing are the measured one. 2026-09-22: a broken
 * command lived in a spec's R3, its R4, and seven nodes' verification, and
 * the repair reached one copy. Nothing could see that the others had drifted,
 * because nothing recorded that they were copies of a single claim. Argv is
 * compared against argv, never a joined string against a shell command: a
 * joined argv loses argument boundaries, which is the same reason a
 * `verification` proof references an index instead of comparing text.
 *
 * @param {Array<{id: string, requirementIds?: string[], commands: VerificationCommand[]}>} owners
 * @returns {string[]}
 */
export function requirementProofWarnings(owners) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {Map<string, Array<{owner: string, position: number, argv: string[]}>>} */
  const claims = new Map();
  for (const owner of owners) {
    owner.commands.forEach((command, position) => {
      const requirementId = command.requirementId;
      if (requirementId === undefined) return;
      if (owner.requirementIds !== undefined && !owner.requirementIds.includes(requirementId)) {
        warnings.push(`${owner.id}: verification[${position}] declares requirementId "${requirementId}", which this node does not carry in requirementIds`);
      }
      const claimed = claims.get(requirementId) ?? [];
      claimed.push({ owner: owner.id, position, argv: command.argv });
      claims.set(requirementId, claimed);
    });
  }
  for (const [requirementId, claimed] of claims) {
    const distinct = new Map(claimed.map((claim) => [JSON.stringify(claim.argv), claim]));
    if (distinct.size < 2) continue;
    const listed = [...distinct.values()].map((claim) => `${claim.owner}: verification[${claim.position}] runs ${JSON.stringify(claim.argv)}`).join("; ");
    warnings.push(`requirementId "${requirementId}" is proven by commands that no longer agree: ${listed}`);
  }
  return warnings;
}
