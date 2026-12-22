/**
 * The worker's half of `faberun check`: leave a request in the mailbox the
 * controller named, wait for the answer, print it.
 *
 * It decides nothing and runs nothing. A sandboxed worker could not run the
 * commands anyway, which is why the other half is `engine/worker-check.mjs`.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { checkAnswerPath, checkRequestPath } from "../engine/worker-check.mjs";
import { writeJsonAtomic } from "../run/store.mjs";
import { delay } from "../util.mjs";

/** Below the 120s most agent shells give a command before they kill or detach it. */
const DEFAULT_WAIT_SEC = 90;
const POLL_MS = 250;
/** Exit codes: the commands passed, failed or could not run, or are still running. */
const EXIT = Object.freeze({ passed: 0, failed: 1, unavailable: 1, running: 3 });

/** @param {string} path @returns {Record<string, unknown>|null} */
function readMail(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Not there yet; both sides write through a rename, so it is never partial.
    return null;
  }
}

/**
 * @param {{wait?: unknown, json?: boolean}} options
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>} the exit code
 */
export async function checkCommand(options, env = process.env) {
  const waitSec = options.wait === undefined ? DEFAULT_WAIT_SEC : Number(options.wait);
  if (!Number.isFinite(waitSec) || waitSec <= 0) throw new Error(`--wait must be a positive number of seconds: ${String(options.wait)}`);
  const mailbox = env.FABERUN_CHECK_DIR;
  if (!mailbox || !existsSync(mailbox)) throw new Error("check runs inside a worker attempt: the controller names its mailbox in FABERUN_CHECK_DIR");
  // A request still in the mailbox is one this worker stopped waiting for.
  const requested = readMail(checkRequestPath(mailbox))?.id;
  const id = typeof requested === "string" ? requested : randomUUID();
  if (id !== requested) writeJsonAtomic(checkRequestPath(mailbox), { id, at: new Date().toISOString() });
  const deadline = Date.now() + waitSec * 1_000;
  for (;;) {
    const answer = readMail(checkAnswerPath(mailbox));
    if (answer?.id === id) {
      rmSync(checkRequestPath(mailbox), { force: true });
      return report(/** @type {"passed"|"failed"|"unavailable"} */ (answer.status), String(answer.text), options.json === true);
    }
    if (Date.now() >= deadline) return report("running", "The commands are still running. Change nothing and run the same command again to keep waiting.", options.json === true);
    await delay(POLL_MS);
  }
}

/**
 * @param {keyof typeof EXIT} status
 * @param {string} text
 * @param {boolean} json
 * @returns {number}
 */
function report(status, text, json) {
  process.stdout.write(json ? `${JSON.stringify({ schemaVersion: 1, status, text })}\n` : `[check] ${status}\n${text}\n`);
  return EXIT[status];
}
