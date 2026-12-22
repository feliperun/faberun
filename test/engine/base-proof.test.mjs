/**
 * A launch refuses a contract whose shared verification is already red on the
 * base, before a run directory, a worker or a judge exists.
 */
import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertBaseVerified } from "../../src/engine/base-proof.mjs";
import { validateContract } from "../../src/contract/index.mjs";
import { baseWorktreePath, runDirectory } from "../../src/run/paths.mjs";
import { fixture, writeContract } from "../helpers.mjs";

const RUNNER = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));

/** @param {string} id @param {Record<string, unknown>} overrides @param {(directory: string) => void} [prepare] */
function launchable(id, overrides, prepare) {
  const directory = mkdtempSync(join(tmpdir(), `${id}-`));
  const path = writeContract(directory, fixture({ id, ...overrides }));
  prepare?.(directory);
  return { directory, path, contract: validateContract(JSON.parse(readFileSync(path, "utf8")), path) };
}

/** @param {string} script @param {Record<string, unknown>} [rest] */
const command = (script, rest = {}) => ({ argv: [process.execPath, "-e", script], ...rest });

test("a red shared command refuses the launch with its own output, and leaves nothing behind", () => {
  const { directory, path } = launchable("base-red", { sharedVerification: [command('console.error("Error: ratchet over its limit"); process.exit(1)')] });
  const result = spawnSync(process.execPath, [RUNNER, "run", path], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sharedVerification is already red on HEAD[\s\S]*ratchet over its limit[\s\S]*redOnBase/u);
  const runDir = runDirectory(directory, "base-red");
  assert.equal(existsSync(runDir), false, "refused before the run exists");
  assert.equal(existsSync(baseWorktreePath(runDir, "base-red")), false);
});

test("a declared reason lets the launch past the red command, and only that one", async () => {
  const red = command("process.exit(1)");
  await assertBaseVerified(launchable("base-known", { sharedVerification: [{ ...red, redOnBase: "node build adds the baseline" }] }).contract, undefined);
  await assert.rejects(
    assertBaseVerified(launchable("base-mixed", { sharedVerification: [{ ...red, redOnBase: "known" }, red] }).contract, undefined),
    { code: "base_verification_red" },
  );
  assert.throws(() => launchable("base-empty", { sharedVerification: [{ ...red, redOnBase: " " }] }), /redOnBase must be the reason/u);
});

test("the base is proved as the run would prove it: declared variables only, ignored files only when carried", async () => {
  process.env.BASE_PROOF_VALUE = "set";
  try {
    const reads = 'process.exit(process.env.BASE_PROOF_VALUE === "set" ? 0 : 1)';
    await assertBaseVerified(launchable("base-env", { sharedVerification: [command(reads, { env: ["BASE_PROOF_VALUE"] })] }).contract, undefined);
    await assert.rejects(assertBaseVerified(launchable("base-env-undeclared", { sharedVerification: [command(reads)] }).contract, undefined), { code: "base_verification_red" });
  } finally {
    delete process.env.BASE_PROOF_VALUE;
  }
  const needsFile = [command('process.exit(require("node:fs").existsSync("local.cfg") ? 0 : 1)')];
  /** @param {string} directory */
  const prepare = (directory) => writeFileSync(join(directory, "local.cfg"), "x");
  await assert.rejects(assertBaseVerified(launchable("base-ignored", { sharedVerification: needsFile }, prepare).contract, undefined), { code: "base_verification_red" });
  await assertBaseVerified(launchable("base-carried", { sharedVerification: needsFile, carryFiles: ["local.cfg"] }, prepare).contract, undefined);
});
