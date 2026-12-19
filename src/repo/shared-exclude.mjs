/**
 * The repository's shared exclude file, `.git/info/exclude`.
 *
 * Every worktree of a repository reads the same file, so a node does not own
 * it: other sessions on the machine write it mid-node. Measured 2026-12-16 and
 * 2026-12-17 on a downstream campaign: a coding agent session open in the main
 * checkout appended its own block to the file, and two nodes failed with
 * `snapshot_ignore_changed` although neither worker had touched an ignore
 * rule. A worker that edits the file to hide a write gains nothing either:
 * the comparison runs under the content captured before the attempt, read
 * from a copy, so the shared file is never rewritten under the other sessions.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitArguments } from "../host/platform.mjs";

export const SHARED_EXCLUDE = ".git/info/exclude";

/**
 * The shared exclude file's content before the attempt, when it can stand in
 * for the file: "" when there was no file, undefined when its content was not
 * captured (a symlink, a file over the capture limit).
 *
 * @param {Array<{path: string, content?: string}>} beforeIgnoreSources
 * @returns {string|undefined}
 */
export function sharedExcludeBefore(beforeIgnoreSources) {
  const entry = beforeIgnoreSources.find((item) => item.path === SHARED_EXCLUDE);
  if (!entry) return "";
  return typeof entry.content === "string" ? entry.content : undefined;
}

/**
 * `git ls-files` arguments equal to `--exclude-standard`, with the shared
 * exclude file's rules read from `content`: the per-directory `.gitignore`
 * files, then `core.excludesFile` (or git's default for it), then `content`.
 * That is git's own order, where a later exclude file wins.
 *
 * @param {string} cwd
 * @param {string} content
 * @returns {{args: string[], cleanup: () => void}}
 */
export function standardExcludesWith(cwd, content) {
  const directory = mkdtempSync(join(tmpdir(), "faberun-exclude-"));
  const rules = join(directory, "exclude");
  writeFileSync(rules, content);
  const global = globalExcludesFile(cwd);
  return {
    args: ["--exclude-per-directory=.gitignore", ...(global ? [`--exclude-from=${global}`] : []), `--exclude-from=${rules}`],
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

/** @param {string} cwd @returns {string|null} */
function globalExcludesFile(cwd) {
  let configured = "";
  try {
    configured = execFileSync("git", gitArguments(["-C", cwd, "config", "--path", "--get", "core.excludesFile"]), {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Unset (git exits 1): git falls back to the XDG location below.
  }
  const configHome = process.env.XDG_CONFIG_HOME || (process.env.HOME ? join(process.env.HOME, ".config") : "");
  const path = configured ? resolve(cwd, configured) : configHome ? join(configHome, "git", "ignore") : "";
  return path && existsSync(path) ? path : null;
}
