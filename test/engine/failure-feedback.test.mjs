// The evidence a red attempt hands its retry, and what a red verification pass
// still spends after its first failure.
import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderPreviousAttemptSection } from "../../src/engine/retry.mjs";
import { compactVerification } from "../../src/contract/verification.mjs";
import { runVerification } from "../../src/engine/run-command.mjs";
import { verificationFailureVerdict } from "../../src/engine/judge-gate.mjs";

/** @param {string} text */
const red = (text) => `\u001b[31m${text}\u001b[39m`;
/** @param {string} text */
const dim = (text) => `\u001b[2m${text}\u001b[22m`;

/** @param {Partial<import("../../src/contract/verification.mjs").VerificationAttemptResult>} fields @returns {import("../../src/contract/verification.mjs").VerificationAttemptResult} */
const attemptResult = (fields) => ({ passed: false, stdout: "", stderr: "", error: null, exitCode: 1, signal: null, timedOut: false, durationMs: 1, ...fields });

/** A suite's output shaped like a real vitest failure: the passing lines come first, the failing test and its assertion sit near the end of stderr, under a long stack. */
function vitestFailure() {
  const passing = Array.from({ length: 40 }, (_, index) => ` ${"\u001b[32m✓\u001b[39m"} tests/module-${index}.test.ts ${dim("(3 tests)")} 120ms`).join("\n");
  const stack = Array.from({ length: 30 }, (_, index) => `    at frame${index} (/work/attempt.1/src/server/module-${index}.ts:${index + 10}:5)`).join("\n");
  return {
    stdout: `${passing}\n\n Test Files  ${red("1 failed")} | 13 passed (14)\n      Tests  ${red("1 failed")} | 166 passed (167)\n`,
    stderr: `${red("⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯")}\n\n ${red("FAIL")}  tests/session.test.ts > session guard > refuses a stale session\n${red("AssertionError: expected { state: 'open' } to match object { state: 'closed' }")}\n${stack}\n${dim("⎯⎯⎯⎯[1/1]⎯")}\n`,
  };
}

test("a retry sees the failing test and its assertion, without terminal colors", () => {
  const output = vitestFailure();
  const section = /** @type {string} */ (renderPreviousAttemptSection(/** @type {any} */ ({
    attempt: 1,
    verification: { passed: false, completed: true, commands: [{ argv: ["npx", "vitest", "run"], passed: false, attempts: [{ attempt: 1, exitCode: 1, ...output }] }] },
  })));
  assert.match(section, /FAIL {2}tests\/session\.test\.ts > session guard > refuses a stale session/u);
  assert.match(section, /AssertionError: expected \{ state: 'open' \} to match object \{ state: 'closed' \}/u);
  assert.match(section, /Tests {2}1 failed \| 166 passed/u, "the suite's own count survives");
  assert.doesNotMatch(section, /\u001b\[/u, "no escape sequence reaches the prompt");
  assert.doesNotMatch(section, /module-3\.test\.ts/u, "passing lines give way to the failure");
});

test("a failing command past the sixteenth is still recorded, so its retry is told which one failed", () => {
  // Measured 2026-12-17 on a downstream campaign: a closing node ran 29
  // commands, the 25th failed, and the next attempt read only "verification
  // controller failed to execute a command" because state kept 16.
  const commands = Array.from({ length: 29 }, (_, index) => ({
    argv: ["check", String(index)],
    passed: index !== 24,
    attempts: [attemptResult({ passed: index !== 24, exitCode: index === 24 ? 1 : 0, stderr: index === 24 ? "e2e: 1 failed" : "" })],
  }));
  const state = /** @type {any} */ ({ attempt: 1, verification: { ...compactVerification({ passed: false, commands }), completed: true } });
  assert.equal(state.verification.commands.length, 29);
  assert.match(/** @type {string} */ (renderPreviousAttemptSection(state)), /- check 24\n[\s\S]*e2e: 1 failed/u);
  assert.match(verificationFailureVerdict({}, state).findings[0].evidence, /check 24: exit=1/u);
});

test("after a failure, a long proof is skipped and a short one still runs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "verification-skip-long-"));
  /** @param {string} name */
  const marker = (name) => [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(join(directory, name))}, "ran")`];
  const commands = [
    { argv: [process.execPath, "-e", "process.exit(1)"], timeoutSec: 30 },
    { argv: marker("long"), timeoutSec: 900 },
    { argv: marker("short"), timeoutSec: 300 },
  ];
  const result = await runVerification(commands, directory, { skipLongAfterFailure: true });
  assert.equal(result.passed, false);
  assert.equal(existsSync(join(directory, "long")), false, "the 900s proof is not run after a failure");
  assert.equal(existsSync(join(directory, "short")), true, "a proof declared at 300s or less still runs");
  assert.equal(result.commands[1].skipped, true);
  assert.equal(result.commands[1].passed, false);
  assert.deepEqual(result.commands[1].attempts, []);
  assert.equal(compactVerification(result).commands[1].skipped, true, "the skip survives into node state");

  const full = mkdtempSync(join(tmpdir(), "verification-run-all-"));
  const all = await runVerification(commands.map((command, index) => index ? { ...command, argv: command.argv.map((part) => part.replace(directory, full)) } : command), full);
  assert.equal(existsSync(join(full, "long")), true, "without the option every proof runs, as the candidate pass needs");
  assert.equal(all.commands.some((command) => command.skipped), false);
});

test("a skipped proof is named as skipped, never as a failure", () => {
  const state = /** @type {any} */ ({
    attempt: 1,
    verification: {
      passed: false,
      completed: true,
      commands: [
        { argv: ["npx", "vitest", "run"], passed: false, attempts: [{ attempt: 1, exitCode: 1, stdout: "", stderr: "FAIL tests/a.test.ts > a" }] },
        { argv: ["npm", "run", "test:e2e"], passed: false, skipped: true, attempts: [] },
      ],
    },
  });
  const section = /** @type {string} */ (renderPreviousAttemptSection(state));
  assert.match(section, /Skipped after an earlier failure[^\n]*: npm run test:e2e/u);
  assert.doesNotMatch(section, /- npm run test:e2e/u, "a skipped proof is not listed among the failing ones");
  assert.doesNotMatch(verificationFailureVerdict({}, state).findings[0].evidence, /test:e2e/u);
});

test("thirty-two failing commands with long output still fit the node's state", () => {
  const noise = "x".repeat(200);
  const output = Array.from({ length: 200 }, (_, index) => `FAIL tests/case-${index}.test.ts ${noise}`).join("\n");
  const commands = Array.from({ length: 32 }, (_, index) => ({
    argv: ["check", String(index)],
    passed: false,
    attempts: Array.from({ length: 4 }, () => attemptResult({ stdout: output, stderr: output })),
  }));
  const compacted = compactVerification({ passed: false, commands });
  assert.equal(compacted.commands.length, 32);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), "utf8") <= 48 * 1024 + 64);
  assert.ok(compacted.commands.every((command) => command.failureExcerpt?.includes("FAIL tests/case-")), "every failure keeps the head of its excerpt");
});
