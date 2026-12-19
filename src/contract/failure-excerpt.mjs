/**
 * The part of a failed command's output a retry can act on.
 *
 * A test runner prints its passing lines first and puts the failing test, with
 * its assertion, near the end, often above a long stack. Measured 2026-12-17
 * on a downstream campaign: the retry prompt carried the first kilobyte of the
 * recorded tail, collapsed onto one line with its color codes, which was
 * passing tests and the middle of a stack. The failing test's name and its
 * assertion were in the output and never reached the worker, and the same
 * node spent every attempt of two runs on the same red test.
 *
 * Short output is kept whole. Long output keeps the lines that name a failure
 * in the runners' own words (node:test, vitest, jest, playwright, tsc,
 * eslint), two lines after each, and the last lines, in their original order.
 */
import { Buffer } from "node:buffer";

// CSI (colors, cursor moves) and OSC (titles, hyperlinks) sequences.
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const SIGNAL = /\b(?:FAIL(?:ED)?|failed|failing|not ok|AssertionError|[A-Z][A-Za-z]*Error|error|Expected|Received|expected)\b|[✖✗✘×]/u;
const STACK_FRAME = /^\s*at\s/u;
const LINE_MAX_CHARS = 300;
const CONTEXT_LINES = 2;
const TAIL_LINES = 4;
/** What one failed command's excerpt may hold. */
export const FAILURE_EXCERPT_BYTES = 1536;

/** @param {string} line @returns {string} */
const clip = (line) => (line.length > LINE_MAX_CHARS ? `${line.slice(0, LINE_MAX_CHARS)}…` : line);
/** @param {string} line @returns {number} */
const cost = (line) => Buffer.byteLength(line, "utf8") + 1;

/** @param {unknown} text @returns {string} */
export function stripTerminalEscapes(text) {
  return String(text ?? "").replace(ESCAPES, "");
}

/**
 * @param {unknown} text a command's output
 * @param {number} [maxBytes]
 * @returns {string} the excerpt, one output line per line
 */
export function failureExcerpt(text, maxBytes = FAILURE_EXCERPT_BYTES) {
  const lines = stripTerminalEscapes(text).split(/\r?\n/u).map((line) => clip(line.trimEnd())).filter((line) => line.trim());
  if (lines.reduce((sum, line) => sum + cost(line), 0) <= maxBytes) return lines.join("\n");
  /** @type {number[][]} */
  const groups = [];
  lines.forEach((line, index) => {
    if (!SIGNAL.test(line) || STACK_FRAME.test(line)) return;
    const group = [index];
    for (let next = index + 1; next < lines.length && group.length <= CONTEXT_LINES; next += 1) {
      if (!STACK_FRAME.test(lines[next])) group.push(next);
    }
    groups.push(group);
  });
  groups.push(lines.map((_, index) => index).filter((index) => !STACK_FRAME.test(lines[index])).slice(-TAIL_LINES));
  /** @type {Set<number>} */
  const chosen = new Set();
  let bytes = 0;
  for (const group of groups) {
    const fresh = group.filter((index) => !chosen.has(index));
    const groupBytes = fresh.reduce((sum, index) => sum + cost(lines[index]) + 2, 0);
    if (bytes + groupBytes > maxBytes) continue;
    for (const index of fresh) chosen.add(index);
    bytes += groupBytes;
  }
  /** @type {string[]} */
  const out = [];
  let last = -1;
  for (const index of [...chosen].sort((a, b) => a - b)) {
    if (last >= 0 && index > last + 1) out.push("…");
    out.push(lines[index]);
    last = index;
  }
  return out.join("\n");
}

/**
 * The excerpt recorded for a failed command, from both streams: stderr first,
 * where most test runners put the failure, then stdout, where they put the
 * summary, so the closing lines are the summary's.
 *
 * @param {{stdout?: string|null, stderr?: string|null}|undefined} attempt
 * @returns {string}
 */
export function commandFailureExcerpt(attempt) {
  return failureExcerpt([attempt?.stderr, attempt?.stdout].filter(Boolean).join("\n"));
}
