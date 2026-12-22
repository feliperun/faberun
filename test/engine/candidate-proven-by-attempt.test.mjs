/**
 * The integration candidate is verified again only when that pass can say
 * something the attempt's did not: its tree differs from the one the attempt
 * was verified on, or the node closes the phase. Every verification command
 * here appends its working directory to a log outside the repository, so what
 * is counted is the passes that really ran.
 */
import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runContract } from "../../src/engine/scheduler.mjs";
import { worktreeTree } from "../../src/repo/worktree.mjs";
import { fixture, packet, writeContract } from "../helpers.mjs";
import { envelope, workerResult, writeRecording } from "../harnesses/replay-helpers.mjs";

/**
 * Drive a chain of nodes, each writing `<id>.txt`, and count each node's passes.
 *
 * @param {string} id
 * @param {{id: string, script?: string}[]} nodes
 */
async function drive(id, nodes) {
  const directory = mkdtempSync(join(tmpdir(), `${id}-`));
  const recordingDir = mkdtempSync(join(tmpdir(), `${id}-rec-`));
  const recording = writeRecording(recordingDir, nodes.map((node) => ({
    envelope: envelope({ result: JSON.stringify(workerResult(node.id)) }),
    files: [{ path: `${node.id}.txt`, content: `${node.id}\n` }],
  })), "worker.jsonl");
  /** @param {string} node */
  const logOf = (node) => join(recordingDir, `${node}.log`);
  const contractPath = writeContract(directory, fixture({
    id,
    pollIntervalMs: 10,
    maxParallel: 1,
    runtimeDefaults: { worker: "replay-worker", judge: "replay-worker" },
    runtimes: {
      "replay-worker": { harness: "replay", model: "replay-worker-model", vendor: "replay-worker-vendor", config: { "replay.recording": recording } },
    },
    nodes: nodes.map((node, index) => ({
      id: node.id,
      type: "backend",
      taskPacket: packet({
        objective: node.id,
        writeFiles: [`${node.id}.txt`],
        verification: [{ argv: [process.execPath, "-e", `require("node:fs").appendFileSync(process.argv[1], "pass\\n");${node.script ?? ""}`, logOf(node.id)] }],
      }),
      dependsOn: index === 0 ? [] : [nodes[index - 1].id],
      gate: { enabled: false, maxRevisions: 0 },
    })),
  }));
  const outcome = await runContract(contractPath);
  return {
    outcome,
    directory,
    /** @param {string} node */
    passes: (node) => (existsSync(logOf(node)) ? readFileSync(logOf(node), "utf8").trim().split("\n").length : 0),
  };
}

test("a candidate with the tree its attempt was verified on is not verified again, except on the node that closes the phase", async () => {
  const { outcome, passes } = await drive("candidate-proven", [{ id: "first" }, { id: "last" }]);
  assert.equal(outcome.ok, true);
  assert.equal(passes("first"), 1, "the attempt's own pass already proved this tree");
  assert.equal(passes("last"), 2, "the closing node is proved once more in a clean worktree");
  const journal = readFileSync(join(outcome.runDir, "integration.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const verified = journal.find((record) => record.node === "first" && record.status === "verified");
  assert.equal(verified.verificationEvidence.candidate.provenByAttempt, true, "the journal says the pass was not repeated");
});

test("a tree the verification itself changed is verified again as the candidate", async () => {
  const { outcome, passes } = await drive("candidate-changed", [
    { id: "first", script: 'require("node:fs").appendFileSync("first.txt", "formatted\\n");' },
    { id: "last" },
  ]);
  assert.equal(outcome.ok, true);
  assert.equal(passes("first"), 2, "the sealed tree is not the one the attempt's pass ran on");
});

test("worktreeTree reads a dirty tree without touching the worktree's index", async () => {
  const { directory } = await drive("candidate-tree", [{ id: "only" }]);
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  /** @param {string[]} args */
  const git = (...args) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim();
  const committed = worktreeTree(directory);
  writeFileSync(join(directory, "untracked.txt"), "new\n");
  const before = git("status", "--porcelain");
  assert.notEqual(worktreeTree(directory), committed);
  assert.equal(git("status", "--porcelain"), before);
  assert.equal(worktreeTree(tmpdir()), null, "a directory with no repository has no tree to name");
});
