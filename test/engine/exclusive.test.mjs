/**
 * `exclusive`: commands that name one resource take turns, across the passes of
 * different nodes. The command itself fails when it meets another holder, so
 * no clock decides the test.
 */
import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateContract } from "../../src/contract/index.mjs";
import { validateVerificationCommands } from "../../src/contract/verification.mjs";
import { runVerification } from "../../src/engine/run-command.mjs";
import { fixture, packet, waitForValue, writeContract } from "../helpers.mjs";

/** @param {string} script @param {string} [exclusive] */
const command = (script, exclusive) => ({ argv: [process.execPath, "-e", script], timeoutSec: 60, ...(exclusive ? { exclusive } : {}) });

test("two passes that name one resource never hold it together, and a red holder still lets go", async () => {
  const shared = mkdtempSync(join(tmpdir(), "exclusive-"));
  const taken = JSON.stringify(join(shared, "port"));
  // Taking a directory that exists throws, as a second listener on a port does.
  const use = `const fs=require("node:fs");fs.mkdirSync(${taken});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,200);fs.rmdirSync(${taken});`;
  const passes = await Promise.all([
    runVerification([command(use, "port")], mkdtempSync(join(tmpdir(), "exclusive-a-"))),
    runVerification([command(`${use}process.exit(1)`, "port")], mkdtempSync(join(tmpdir(), "exclusive-b-"))),
    runVerification([command(use, "port")], mkdtempSync(join(tmpdir(), "exclusive-c-"))),
  ]);
  assert.deepEqual(passes.map((pass) => pass.commands[0].attempts[0].exitCode), [0, 1, 0]);
});

test("a command waits only for its own resource, and one aborted while waiting never runs", async () => {
  const shared = mkdtempSync(join(tmpdir(), "exclusive-wait-"));
  const at = (/** @type {string} */ name) => join(shared, name);
  const workspace = () => mkdtempSync(join(tmpdir(), "exclusive-ws-"));
  const touch = (/** @type {string} */ name) => `require("node:fs").writeFileSync(${JSON.stringify(at(name))},"x")`;
  const holder = runVerification([command(`${touch("held")};while(!require("node:fs").existsSync(${JSON.stringify(at("go"))}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);`, "port")], workspace());
  await waitForValue(() => existsSync(at("held")) || null, 20_000, 10);
  const abort = new AbortController();
  let started = 0;
  const waiting = runVerification([command(touch("waited"), "port")], workspace(), { signal: abort.signal, onAttemptStart: () => { started += 1; } });
  // Another resource, and no resource, go through while the port is held.
  const free = await runVerification([command(touch("db"), "database"), command(touch("none"))], workspace());
  assert.equal(free.passed, true);
  abort.abort();
  writeFileSync(at("go"), "");
  assert.equal((await holder).passed, true);
  assert.equal((await waiting).passed, false);
  assert.equal(started, 0, "no process was started for it");
  assert.equal(existsSync(at("waited")), false);
  assert.throws(() => validateVerificationCommands([{ argv: ["true"], exclusive: "a port" }]), /exclusive/u);
});

test("an edge between nodes that share no file is named once, and one with a reason is not", () => {
  const directory = mkdtempSync(join(tmpdir(), "serial-edges-"));
  const node = (/** @type {string} */ id, /** @type {string[]} */ dependsOn, /** @type {Record<string, unknown>} */ fields) =>
    ({ id, type: "backend", gate: false, dependsOn, taskPacket: packet(fields) });
  const path = writeContract(directory, fixture({
    nodes: [
      node("api", [], { writeFiles: ["api.txt"] }),
      node("page", ["api"], { writeFiles: ["page.txt"] }),
      node("client", ["api"], { writeFiles: ["client.txt"], verification: [command("0"), { argv: ["cat", "api.txt"] }] }),
      node("same", ["page"], { writeFiles: ["page.txt"] }),
      node("close", ["client", "same"], { writeFiles: ["notes.txt"] }),
    ],
  }));
  const contract = validateContract(JSON.parse(readFileSync(path, "utf8")), path);
  const named = contract.warnings.filter((warning) => warning.startsWith("dependsOn orders"));
  assert.equal(named.length, 1);
  assert.match(named[0], /share no declared file: api -> page\. Where/u);
});
