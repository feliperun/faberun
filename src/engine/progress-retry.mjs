/**
 * The one extra attempt a node earns when its last attempt fixed what failed
 * before and then failed on something else. Its own module because the rule
 * reads two things nothing else in settlement reads together: the failing
 * test names inside a red command's output, and the previous attempt's
 * verdict that the current one is about to replace.
 *
 * Measured 2026-12-19 on a downstream campaign: attempt 1 failed one test,
 * attempt 2 fixed it and failed another, the node exhausted its revisions,
 * and attempt 3 -- launched by hand with `resume --node` -- fixed that one.
 * The operator's resume was the only thing between a converging node and a
 * dead one. The bonus is capped at one per node: the budget it extends
 * is exactly `maxRevisions + 1`, never more, so a node that keeps trading one
 * failure for another still stops.
 */

const FAILED_TEST_PATTERNS = [
  // cargo test: `test module::name ... FAILED`
  /^test (\S+) \.\.\. FAILED$/gmu,
  // node:test spec reporter: `✖ name (12.3ms)`; TAP: `not ok 3 - name`
  /^\s*✖ (.+?) \(\d[\d.]*m?s\)$/gmu,
  /^\s*not ok \d+ - (.+)$/gmu,
  // go test: `--- FAIL: TestName (0.00s)`
  /^\s*--- FAIL: (\S+)/gmu,
];
const MAX_NAMED_TESTS = 10;

/**
 * The failing test names a red command printed, deduplicated, at most ten.
 *
 * @param {string} output
 * @returns {string[]}
 */
export function failedTestNames(output) {
  const names = new Set();
  for (const pattern of FAILED_TEST_PATTERNS) {
    for (const match of output.matchAll(pattern)) names.add(match[1].trim());
  }
  return [...names].slice(0, MAX_NAMED_TESTS);
}

/**
 * What failed, one entry per failing test where the output names them and
 * one per command where it does not, read from the evidence a deterministic
 * verification verdict carries (`<argv>: exit=… · failed tests: a, b`).
 *
 * @param {{findings?: Array<{evidence?: string}>}|null|undefined} verdict
 * @returns {Set<string>}
 */
function failureSignature(verdict) {
  const signature = new Set();
  for (const finding of verdict?.findings ?? []) {
    for (const segment of String(finding.evidence ?? "").split("; ")) {
      const command = /^(.+?): exit=/u.exec(segment)?.[1];
      if (!command) continue;
      const tests = /· failed tests: (.+)$/u.exec(segment)?.[1];
      if (tests) for (const name of tests.split(", ")) signature.add(`${command} :: ${name}`);
      else signature.add(command);
    }
  }
  return signature;
}

/**
 * Whether the attempt that produced `current` made progress over the one that
 * produced `previous`: both failed deterministic verification, and none of
 * what failed before fails now. A failure the output does not break down by
 * test is keyed by its command, so the same command failing again is never
 * read as progress.
 *
 * @param {{findings?: Array<{evidence?: string}>}|null|undefined} previous
 * @param {{findings?: Array<{evidence?: string}>}} current
 * @returns {boolean}
 */
export function madeProgress(previous, current) {
  const before = failureSignature(previous);
  const now = failureSignature(current);
  if (before.size === 0 || now.size === 0) return false;
  return [...before].every((entry) => !now.has(entry));
}
