import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { validateContract } from "../contract/index.mjs";
import { readJson, writeJsonAtomic } from "../run/store.mjs";
import { lockStale, pidAlive, readLock } from "../run/lock.mjs";
import { scopeFindingsNote, verificationArtifactsNote } from "../contract/scope-findings.mjs";
import { findingText } from "../contract/judge-envelope.mjs";
import { reviewNote } from "../contract/review-modes.mjs";
import { SAME_PROVIDER_REVIEW_LABEL } from "../contract/judge-independence.mjs";
import { validateNodeSnapshot, validateRunMetadata } from "../contract/snapshot.mjs";
import { compactCost, compactTokens, truncateChars } from "../util.mjs";
import { listNodeSnapshots, nodeSnapshotPath } from "../run/node-store.mjs";
import { readHeartbeat } from "../engine/supervise.mjs";
import { SETTLED, SUCCESS } from "../engine/prompts.mjs";
import { packetRepetitionByNode, packetRepetitionNote } from "./packet-repetition.mjs";
import { aggregateCostProjection, costProjection, formatCost, formatRole, roleCosts, roleUsage } from "./role-usage.mjs";

// Re-exported so every caller keeps one import site for a run's numbers while
// the accounting itself lives in one module of its own.
export { formatRole, roleCosts, roleUsage };

/** Advisory ceiling for status.json (TECH-SPEC lean, rule 5); never enforced destructively. */
const STATUS_JSON_MAX_BYTES = 200 * 1024;
const STATUS_POINTER_FILE = "status.json";
const STATUS_POINTER_MAX_BYTES = 1024;
const POINTER_STRING_CHARS = 64;
const POINTER_ATTENTION_CHARS = 80;

/** @typedef {import("../contract/index.mjs").ValidatedContract} ValidatedContract */
/** @typedef {import("../contract/index.mjs").NodeSnapshot} NodeSnapshot */
/** @typedef {import("../contract/index.mjs").NodeStatus} NodeStatus */
/** @typedef {Record<string, unknown>} JsonObject */
/** @typedef {import("./role-usage.mjs").RoleUsage} RoleUsage */
/** @typedef {{inputTokens: number|null, outputTokens: number|null, cacheReadInputTokens: number|null}} StatusPayloadUsage */
/** @typedef {{index: number, total: number, argv: string}} VerificationProgress */
/** @typedef {{verdict: string, maxSeverity: string, findingCount: number, summary: string|null}} StatusPayloadGate */
/** @typedef {{id: string, status: NodeStatus, phase: string|null, executionPhase: string|null, runtime: string|null, workerRuntime: string|null, judgeRuntime: string|null, continuation: string, attempt: number, revisions: number, startedAt: string|null, updatedAt: string|null, usage: StatusPayloadUsage|null, costUsd: number|null, roleCostUsd: {worker: number|null, judge: number|null}, costProvenance: {worker: string, judge: string}, verdict: string|null, gate: StatusPayloadGate|null, gateOutcome: "passed"|"rejected"|null, pendingHandoff: {runtime: string, reason: string}|null, note: string|null, scopeFindings: string[]|null, verificationArtifacts: string[]|null, errorCode: string|null, blockedBy: string[], verificationProgress: VerificationProgress|null, declaredReadBytes: number|null, sameProviderReview: boolean}} StatusPayloadNode */
/** @typedef {{schemaVersion: 1, run: string, contractId: string, campaignId: string, goal: string, usage: {inputTokens: number, outputTokens: number, cacheReadInputTokens: number, costUsd: number|null}, roles: {worker: RoleUsage, judge: RoleUsage}, controller: JsonObject, identityWarnings: string[], summary: string, nodes: StatusPayloadNode[]}} StatusPayload */

/** The glyph each terminal state prints in a status table. */
export const MARK = {
  pending: "[ ]",
  running: "[>]",
  done: "[+]",
  "no-op": "[.]",
  blocked: "[!]",
  failed: "[x]",
  exhausted: "[$]",
  stalled: "[~]",
  canceled: "[/]",
};

/**
 * `status <run-dir>`: needs-you, now, nodes, cost, in the dashboard's order
 * (TECH-SPEC lean, section 4's last paragraph). Every cell comes from the same
 * payload `status --json` emits (`buildStatusPayload`); `nodes` and
 * `identityWarnings` from `loadRun` cover only what the payload does not:
 * throwing on an invalid snapshot, and `controllerStatus`'s lock read.
 *
 * @param {string} runDir
 * @returns {string}
 */
export function renderStatus(runDir) {
  const { contract, nodes, identityWarnings } = loadRun(runDir);
  const usage = readRunUsage(runDir);
  const payload = buildStatusPayload(runDir, contract, nodes, identityWarnings, usage);
  const controller = controllerStatus(runDir, nodes);
  const now = Date.now();

  const lines = [`# run ${payload.run}`, "", payload.goal, "", `controller: ${controller.line}`, ""];

  lines.push("## Needs you", "");
  const attention = payload.nodes.filter((node) => !["pending", "running", "done", "no-op"].includes(node.status));
  const orphans = controller.status.state !== "active" ? payload.nodes.filter((node) => node.status === "running").map((node) => node.id) : [];
  // An accepted node whose judge left findings is not in an attention state —
  // the gate was right to accept it — but the finding is still something the
  // operator has to have seen. It is named here and nowhere else in this
  // section, so "Nothing needs you right now" cannot be printed over it.
  const advised = payload.nodes.filter((node) => (node.gate?.findingCount ?? 0) > 0 && node.gateOutcome !== "rejected" && SUCCESS.has(node.status));
  if (!attention.length && !orphans.length && !identityWarnings.length && !advised.length) lines.push("Nothing needs you right now.");
  if (orphans.length) lines.push(`- [>] the run process is gone while ${orphans.join(", ")} still claims to be running. Those nodes are orphans, not live work. Resume the run directory to adopt whatever their workers finished.`);
  for (const warning of identityWarnings) lines.push(`- [~] ${warning}`);
  for (const node of attention) lines.push(`- ${MARK[node.status] ?? "[?]"} ${node.id}: ${node.note ?? node.status}`);
  for (const node of advised) {
    const count = node.gate?.findingCount ?? 0;
    lines.push(advisoryLine(node.id, node.status, count, node.gate?.maxSeverity));
  }
  lines.push("", "## Now", "", nowLine(payload, now), "", "## Nodes", "");

  const widths = [3, 24, 9, 3, 28, 8, 6, 6, 6, 10, 9, MAX_NOTE_LENGTH];
  /** @type {(cells: unknown[]) => string} */
  const row = (cells) => cells.map((cell, i) => fit(String(cell ?? ""), widths[i])).join(" ");
  lines.push("```", row(["", "NODE", "STATE", "TRY", "RUNTIME", "ELAPSED", "IN", "CACHE", "OUT", "USD", "GATE", "NOTE"]), row(widths.map((width) => "-".repeat(width))));
  for (const node of payload.nodes) {
    lines.push(row([
      MARK[node.status] ?? "[?]",
      node.id,
      node.status,
      node.attempt ?? 0,
      node.workerRuntime ?? node.runtime ?? "-",
      formatElapsed(node, now),
      compactTokens(node.usage?.inputTokens),
      compactTokens(node.usage?.cacheReadInputTokens),
      compactTokens(node.usage?.outputTokens),
      compactCost(node.costUsd),
      gateCell(node),
      node.note ?? "-",
    ]));
  }
  const readBytes = payload.nodes.reduce((total, node) => total + (node.declaredReadBytes ?? 0), 0);
  lines.push("```", "", "## Cost", "", `in ${compactTokens(usage.inputTokens)} · out ${compactTokens(usage.outputTokens)} · cache ${compactTokens(usage.cacheReadInputTokens)} · worker ${formatRole(payload.roles.worker)} · judge ${formatRole(payload.roles.judge)} · cost ${compactCost(usage.costUsd)} · read ${compactTokens(readBytes)}`);
  return `${lines.join("\n")}\n`;
}

/**
 * The node the operator should look at right now, formatted like the
 * dashboard's now strip (TECH-SPEC lean, section 4, item 1): elapsed time and
 * cost so far, or idle once every node has settled. A node awaiting a
 * controller verification command appends which one, `k/n`, and its argv.
 *
 * @param {StatusPayload} payload
 * @param {number} now epoch ms
 * @returns {string}
 */
function nowLine(payload, now) {
  const active = activeStatusNode(payload.nodes);
  if (active) {
    const progress = active.verificationProgress;
    const verification = progress ? ` · verification ${progress.index}/${progress.total} · ${progress.argv}` : "";
    const candidate = !progress && active.executionPhase === "candidate" ? " · candidate verification" : "";
    const sameProviderReview = active.sameProviderReview ? ` · ${SAME_PROVIDER_REVIEW_LABEL}` : "";
    return `now: ${active.id} ${active.status} (${formatElapsed(active, now)}) · ${active.runtime ?? "-"} · ${compactCost(active.costUsd)}${verification}${candidate}${sameProviderReview}`;
  }
  const allTerminal = payload.nodes.every((node) => SUCCESS.has(node.status));
  return allTerminal ? `now: idle · run done · ${compactCost(payload.usage.costUsd)}` : "now: idle";
}

/**
 * The `verificationProgress` a controller verification pass leaves on a
 * running node's persisted `verification` record — nested there rather than
 * as its own node-snapshot field, since `VerificationState`'s own validator
 * accepts extra keys where the node snapshot's does not.
 *
 * @param {NodeSnapshot} node
 * @returns {VerificationProgress|null}
 */
function verificationProgress(node) {
  const verification = /** @type {{progress?: VerificationProgress}|null|undefined} */ (node.verification);
  return verification?.progress ?? null;
}

/** Set by `verifyCandidateWorkspace` (engine/verify.mjs) for the run of the sealed candidate's own re-verification pass. @param {NodeSnapshot} node @returns {boolean} */
function candidateVerificationActive(node) {
  const verification = /** @type {{candidate?: boolean}|null|undefined} */ (node.verification);
  return verification?.candidate === true;
}

/** `candidate` while re-verifying the sealed candidate, `verification` mid-attempt-verification, else the persisted phase; the two never overlap. @param {NodeSnapshot} node @returns {string|null} */
function executionPhaseOf(node) {
  if (candidateVerificationActive(node)) return "candidate";
  if (verificationProgress(node)) return "verification";
  return node.phase;
}

/**
 * The GATE cell: what the gate decided, plus how many findings it accepted
 * the node in spite of. `passed` alone read as "the judge found nothing",
 * which is a different claim and was the false one. Bounded to the column's
 * nine characters by construction — `passed ~99` is the widest it gets.
 *
 * @param {{gateOutcome: "passed"|"rejected"|null, gate: {findingCount: number}|null}} node
 * @returns {string}
 */
function gateCell(node) {
  if (!node.gateOutcome) return "-";
  const count = node.gate?.findingCount ?? 0;
  if (node.gateOutcome !== "passed" || count === 0) return node.gateOutcome;
  return `passed ~${count > 99 ? 99 : count}`;
}

/** What the gate decided (independent of `verdict`: an advisory review or a below-threshold fail verdict still accepts the node, engine/review.mjs `applyJudgeResult`). @param {NodeSnapshot} node @returns {"passed"|"rejected"|null} */
export function gateOutcome(node) {
  if (!node.gate) return null;
  if (SUCCESS.has(node.status)) return "passed";
  if (node.status === "failed" || node.status === "exhausted") return "rejected";
  return null;
}

/**
 * A node's wall-clock elapsed time: `startedAt` to `updatedAt` once it has
 * settled into a terminal state, `startedAt` to `now` while it is still
 * live (running, blocked or stalled), `-` before it ever started.
 *
 * @param {{status: string, startedAt: string|null, updatedAt: string|null}} node
 * @param {number} now epoch ms
 * @returns {string}
 */
function formatElapsed(node, now) {
  if (!node.startedAt) return "-";
  const start = Date.parse(node.startedAt);
  if (!Number.isFinite(start)) return "-";
  const terminal = SETTLED.has(node.status);
  const end = terminal && node.updatedAt ? Date.parse(node.updatedAt) : now;
  return formatDuration(Math.max(0, (Number.isFinite(end) ? end : now) - start));
}

/** @param {number} ms @returns {string} */
export function formatDuration(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/**
 * JSON status for `status --json`: stable, machine-readable, no rendering.
 *
 * @param {string} runDir
 * @returns {string}
 */
export function renderStatusJson(runDir) {
  const { contract, nodes, identityWarnings } = loadRun(runDir);
  const usage = readRunUsage(runDir);
  const payload = buildStatusPayload(runDir, contract, nodes, identityWarnings, usage);
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * The status.json payload shared by the CLI (`status --json`, reading from
 * disk) and the controller's per-tick writer (in-memory node states): every
 * field is a durable fact, never a rendering choice.
 *
 * @param {string} runDir
 * @param {ValidatedContract} contract
 * @param {NodeSnapshot[]} nodes
 * @param {string[]} identityWarnings
 * @param {{inputTokens: number, outputTokens: number, cacheReadInputTokens: number, costUsd: number|null}} usage
 * @returns {StatusPayload}
 */
function buildStatusPayload(runDir, contract, nodes, identityWarnings, usage) {
  const counts = new Map();
  for (const node of nodes) counts.set(node.status, (counts.get(node.status) ?? 0) + 1);
  return {
    schemaVersion: 1,
    run: basename(runDir),
    contractId: contract.id,
    campaignId: contract.campaignId,
    goal: contract.goal,
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
      costUsd: usage.costUsd,
    },
    roles: roleUsage(nodes),
    controller: controllerStatus(runDir, nodes).status,
    identityWarnings,
    summary: [...counts].map(([status, count]) => `${count} ${status}`).join(" · "),
    nodes: nodes.map((node) => {
      const progress = verificationProgress(node);
      const nodeRoles = roleUsage([node]);
      const contractNode = contract.nodes.find((candidate) => candidate.id === node.id);
      return {
        id: node.id,
        status: node.status,
        phase: contractNode?.phase ?? null,
        // A running controller verification command does not move
        // `node.phase` (it stays `worker`, the phase that dispatched it), so
        // the surface that shows it is computed here rather than persisted.
        executionPhase: executionPhaseOf(node),
        runtime: node.runtime ? `${node.runtime.harness}/${node.runtime.model}` : null,
        workerRuntime: workerRuntimeLabel(node),
        judgeRuntime: judgeRuntimeLabel(node),
        continuation: continuationMode(node),
        attempt: node.attempt,
        revisions: node.revisions,
        startedAt: node.startedAt ?? null,
        updatedAt: node.updatedAt ?? null,
        usage: node.usage ? { inputTokens: node.usage.inputTokens ?? null, outputTokens: node.usage.outputTokens ?? null, cacheReadInputTokens: node.usage.cacheReadInputTokens ?? null } : null,
        costUsd: typeof node.costUsd === "number" ? node.costUsd : null,
        // `costUsd` is the node's total, and it buys two different runtimes'
        // work. Read against a single `runtime` label it credits the judge
        // with the worker's spend, or the reverse. The split is the same
        // `roleUsage` the run totals already use, applied to one node.
        roleCostUsd: { worker: nodeRoles.worker.costUsd, judge: nodeRoles.judge.costUsd },
        costProvenance: { worker: nodeRoles.worker.costProvenance, judge: nodeRoles.judge.costProvenance },
        verdict: node.gate?.verdict ?? null,
        // The structured gate result, beside the bounded `note` rather than
        // inside it: a note is cut to MAX_NOTE_LENGTH for the table cell it
        // shares, and a gate summary whose second clause is the finding
        // ("... However, ...") loses exactly the half that matters. These
        // three fields are never cut.
        gate: node.gate
          ? { verdict: node.gate.verdict, maxSeverity: node.gate.maxSeverity, findingCount: node.gate.findings?.length ?? 0, summary: node.gate.summary ?? null }
          : null,
        gateOutcome: gateOutcome(node),
        pendingHandoff: pendingHandoff(node),
        note: statusNote(node),
        scopeFindings: node.scopeFindings?.unexpectedPaths ?? null,
        verificationArtifacts: node.verificationArtifacts ?? null,
        errorCode: node.error?.code ?? null,
        blockedBy: node.blockedBy ?? [],
        verificationProgress: progress,
        declaredReadBytes: typeof node.declaredReadBytes === "number" ? node.declaredReadBytes : null,
        // R20: the dynamic per-attempt fact `startJudge` stamped from the
        // runtimes that actually ran (`engine/dispatch.mjs`) -- not the
        // contract's static admission, which only says the pairing was
        // possible (primary or fallback), not that this attempt hit it.
        sameProviderReview: node.sameProviderReview === true,
      };
    }),
  };
}

/**
 * The node the operator should look at right now: the first node that is
 * running, else the first in an attention state, else null. Generic over the
 * node shape so both the raw `NodeSnapshot[]` (`derivePointer`) and the
 * `status.json` payload's nodes (`nowLine`) share this one rule.
 *
 * @template {{status: NodeStatus}} T
 * @param {T[]} nodes
 * @returns {T|null}
 */
function activeStatusNode(nodes) {
  return nodes.find((node) => node.status === "running")
    ?? nodes.find((node) => !["pending", "running", "done", "no-op"].includes(node.status))
    ?? null;
}

/**
 * The bounded pointer record written to `.runs/status.json`, for a quick
 * ambient read without opening the per-run status.json (bounded like the old
 * heartbeat.json). `generatedAt` is unix seconds, not ISO, and `elapsedSec` is
 * precomputed from it, since the no-jq statusline fallback has no clock to
 * subtract two timestamps with.
 *
 * @param {JsonObject} payload the per-run status.json payload
 * @param {NodeSnapshot[]} nodes
 * @param {number} generatedAt unix seconds
 * @returns {JsonObject}
 */
function derivePointer(payload, nodes, generatedAt) {
  const active = activeStatusNode(nodes);
  const done = nodes.filter((node) => node.status === "done" || node.status === "no-op").length;
  const attentionNodes = nodes.filter((node) => !["pending", "running", "done", "no-op"].includes(node.status));
  const attentionNode = attentionNodes[0] ?? null;
  const state = attentionNode ? "attention" : nodes.every((node) => SUCCESS.has(node.status)) ? "done" : "active";
  const activeStartedAt = active?.startedAt ? Math.floor(Date.parse(active.startedAt) / 1000) : null;
  const usage = /** @type {{costUsd: number|null}} */ (payload.usage);
  const pointer = {
    schemaVersion: 1,
    runId: payload.run,
    campaignId: payload.campaignId,
    state,
    checkpoints: { done, total: nodes.length },
    activeNode: active ? truncateChars(active.id, POINTER_STRING_CHARS) : null,
    runtime: active?.runtime ? truncateChars(`${active.runtime.harness}/${active.runtime.model}`, POINTER_STRING_CHARS) : null,
    elapsedSec: activeStartedAt !== null && Number.isFinite(activeStartedAt) ? Math.max(0, generatedAt - activeStartedAt) : null,
    costUsd: typeof usage.costUsd === "number" ? Math.round(usage.costUsd * 100) / 100 : null,
    needsYou: attentionNodes.length,
    attention: attentionNode ? truncateChars(statusNote(attentionNode) ?? attentionNode.status, POINTER_ATTENTION_CHARS) : null,
    generatedAt,
  };
  return pointer;
}

/**
 * Write status.json for one run (bounded advisory ceiling) and the
 * `.runs/status.json` pointer to it (bounded to 1 KiB, mirroring the old
 * heartbeat.json contract), atomically. Called each controller tick and at
 * run terminal (TECH-SPEC lean, rule 5).
 *
 * @param {string} runDir
 * @param {string} runsDir
 * @param {ValidatedContract} contract
 * @param {Map<string, NodeSnapshot>} states
 */
export function writeStatusArtifacts(runDir, runsDir, contract, states) {
  const nodes = /** @type {NodeSnapshot[]} */ (contract.nodes.map((node) => states.get(node.id)).filter((node) => node !== undefined));
  const runMetadata = /** @type {{identityWarnings?: string[]}} */ (readJson(join(runDir, "run.json")) ?? {});
  const usage = readRunUsage(runDir);
  const payload = buildStatusPayload(runDir, contract, nodes, runMetadata.identityWarnings ?? [], usage);
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > STATUS_JSON_MAX_BYTES) {
    process.stderr.write(`[warn] status.json for ${basename(runDir)} exceeds the ${STATUS_JSON_MAX_BYTES}-byte advisory ceiling\n`);
  }
  writeJsonAtomic(join(runDir, STATUS_POINTER_FILE), payload);
  const pointer = derivePointer(payload, nodes, Math.floor(Date.now() / 1000));
  const pointerSerialized = JSON.stringify(pointer);
  if (Buffer.byteLength(pointerSerialized, "utf8") <= STATUS_POINTER_MAX_BYTES) {
    writeJsonAtomic(join(runsDir, STATUS_POINTER_FILE), pointer);
  } else {
    process.stderr.write(`[warn] .runs/status.json pointer for ${basename(runDir)} exceeds ${STATUS_POINTER_MAX_BYTES} bytes; left unwritten\n`);
  }
}

/**
 * The controller line: `active pid N since T` for a live lock, or
 * `stale pid N (dead|restarted) last tick T` once its holder is proven dead
 * or the pid was recycled — `T` is then the newest node update, since the
 * dead controller's own lock carries no useful clock. No lock at all (a run
 * that never started, or one that shut down cleanly) reports `none`.
 *
 * @param {string} runDir
 * @param {NodeSnapshot[]} nodes
 * @returns {{line: string, status: {state: "active"|"stale"|"none", pid: number|null, since: string|null, lastTick: string|null}}}
 */
export function controllerStatus(runDir, nodes) {
  const lock = readLock(runDir);
  // The heartbeat's `at` distinguishes a working controller from a dead one on disk.
  const heartbeat = readHeartbeat(runDir);
  const lastTick = typeof heartbeat?.at === "string" ? heartbeat.at : null;
  if (!lock || /** @type {{invalid?: true}} */ (lock).invalid) {
    return { line: "none", status: { state: "none", pid: null, since: null, lastTick } };
  }
  const record = /** @type {import("../run/lock.mjs").LockRecord} */ (lock);
  if (!lockStale(record)) {
    return {
      line: `active pid ${record.pid} since ${record.startedAt}`,
      status: { state: "active", pid: record.pid, since: record.startedAt, lastTick },
    };
  }
  const staleTick = lastTick ?? (nodes.reduce((latest, node) => (node.updatedAt && node.updatedAt > latest ? node.updatedAt : latest), "") || null);
  const reason = pidAlive(record.pid) ? "restarted" : "dead";
  return {
    line: `stale pid ${record.pid} (${reason}) last tick ${staleTick ?? "-"}`,
    status: { state: "stale", pid: record.pid, since: record.startedAt, lastTick: staleTick },
  };
}

/**
 * @param {string} runDir
 * @returns {string}
 */
export function renderReport(runDir) {
  const { contract, nodes } = loadRun(runDir);
  const usage = readRunUsage(runDir);
  const counts = new Map();
  for (const node of nodes) counts.set(node.status, (counts.get(node.status) ?? 0) + 1);
  const summary = [...counts].map(([status, count]) => `${count} ${status}`).join(" · ");
  const widths = [3, 24, 9, 7, 7, 28, 10, 10, 10, 20, 64];
  /** @type {(cells: unknown[]) => string} */
  const row = (cells) => cells.map((cell, i) => fit(String(cell ?? ""), widths[i])).join(" ");
  /** @type {import("../contract/index.mjs").Usage & {costUsd: number|null}} */
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, costUsd: null };
  const costs = nodes.map(costProjection);
  const aggregateCost = aggregateCostProjection(costs);
  const lines = [`# run ${basename(runDir)}`, "", `${nodes.length} nodes · ${summary} · in ${compactTokens(usage.inputTokens)} · out ${compactTokens(usage.outputTokens)} · cache ${compactTokens(usage.cacheReadInputTokens)} · cost ${compactCost(usage.costUsd)}`, "", "```", row(["", "NODE", "STATE", "TRY", "REV", "RUNTIME", "IN", "OUT", "CACHE", "USD", "NOTE"]), row(widths.map((width) => "-".repeat(width)))];
  for (const [index, node] of nodes.entries()) {
    const usage = node.usage ?? { inputTokens: null, outputTokens: null, cacheReadInputTokens: null };
    for (const key of /** @type {("inputTokens"|"outputTokens"|"cacheReadInputTokens")[]} */ (Object.keys(totals).filter((key) => key !== "costUsd"))) totals[key] = (totals[key] ?? 0) + (usage[key] ?? 0);
    const runtime = workerRuntimeLabel(node) ?? "-";
    const planNode = contract.nodes.find((candidate) => candidate.id === node.id);
    // `nodeNote` already carries the same-provider review mark (R20) through
    // `statusNote`, in both branches below -- it is never conditioned on the
    // scope-findings branch, unlike the phase/continuation prefix which only
    // applies when there is no scope finding to report instead.
    const note = scopeFindingsNote(node.scopeFindings)
      ? nodeNote(node)
      : `phase ${planNode?.phase ?? "-"} · ${continuationMode(node)} · ${nodeNote(node)}`;
    lines.push(row([MARK[node.status] ?? "[?]", node.id, node.status, node.attempt ?? 0, node.revisions ?? 0, runtime, compactTokens(usage.inputTokens), compactTokens(usage.outputTokens), compactTokens(usage.cacheReadInputTokens), formatCost(costs[index]), note]));
  }
  totals.costUsd = aggregateCost.costUsd;
  const roles = roleUsage(nodes);
  lines.push("```", "", `totals · in ${compactTokens(totals.inputTokens)} · out ${compactTokens(totals.outputTokens)} · cache ${compactTokens(totals.cacheReadInputTokens)} · worker ${formatRole(roles.worker)} · judge ${formatRole(roles.judge)} · cost ${formatCost(aggregateCost)}${packetRepetitionNote(packetRepetitionByNode(runDir, nodes))}`);
  return `${lines.join("\n")}\n`;
}

/**
 * JSON report for `report --json`: totals and per-node usage, no rendering.
 *
 * @param {string} runDir
 * @returns {string}
 */
export function renderReportJson(runDir) {
  const { contract, nodes } = loadRun(runDir);
  const counts = new Map();
  for (const node of nodes) counts.set(node.status, (counts.get(node.status) ?? 0) + 1);
  /** @type {{inputTokens: number, outputTokens: number, cacheReadInputTokens: number, costUsd: number|null, costStatus: string, workerCostUsd: number|null, judgeCostUsd: number|null, declaredReadBytes: number}} */
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, costUsd: null, costStatus: "ambiguous", workerCostUsd: null, judgeCostUsd: null, declaredReadBytes: 0 };
  const costs = nodes.map(costProjection);
  const listed = nodes.map((node, index) => {
    const usage = node.usage ?? { inputTokens: null, outputTokens: null, cacheReadInputTokens: null };
    for (const key of /** @type {("inputTokens"|"outputTokens"|"cacheReadInputTokens")[]} */ (["inputTokens", "outputTokens", "cacheReadInputTokens"])) totals[key] = (totals[key] ?? 0) + (usage[key] ?? 0);
    const cost = costs[index];
    totals.declaredReadBytes += typeof node.declaredReadBytes === "number" ? node.declaredReadBytes : 0;
    const planNode = contract.nodes.find((candidate) => candidate.id === node.id);
    return {
      id: node.id,
      status: node.status,
      phase: planNode?.phase ?? null,
      // The dynamic per-attempt fact (see buildStatusPayload), not the
      // contract's static admission: this is what actually ran, fallback
      // included.
      sameProviderReview: node.sameProviderReview === true,
      executionPhase: node.phase,
      // The worker that did the work, like STATUS; `node.runtime` is whatever
      // was dispatched last, so a judged node was credited to its judge here.
      runtime: workerRuntimeLabel(node),
      judgeRuntime: judgeRuntimeLabel(node),
      attempt: node.attempt,
      revisions: node.revisions,
      usage,
      costUsd: cost.costUsd,
      costStatus: cost.status,
      continuation: continuationMode(node),
      note: nodeNote(node),
      declaredReadBytes: typeof node.declaredReadBytes === "number" ? node.declaredReadBytes : null,
    };
  });
  const aggregateCost = aggregateCostProjection(costs);
  totals.costUsd = aggregateCost.costUsd;
  totals.costStatus = aggregateCost.status;
  const roles = roleUsage(nodes);
  totals.workerCostUsd = roles.worker.costUsd;
  totals.judgeCostUsd = roles.judge.costUsd;
  const payload = {
    schemaVersion: 1,
    run: basename(runDir),
    contractId: contract.id,
    campaignId: contract.campaignId,
    summary: [...counts].map(([status, count]) => `${count} ${status}`).join(" · "),
    totals,
    roles,
    nodes: listed,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * What the judge found, whether or not it was enough to stop the node.
 *
 * A gate that accepts a node whose judge left findings below `failOn` is
 * behaving exactly as declared (`applyJudgeResult`, and the rule stated at the
 * head of this file). The defect was that the finding then became unreadable:
 * `findings` answered only exhaustion, so a real, correct judge finding on a
 * node that passed reported "no findings or blocking questions to act on".
 * Measured 2026-09-21 on a synthesis node whose gate verdict was `fail` with a
 * severity under the threshold: the run's own retrospective claimed it had
 * passed every gate first time, against the tool's own recorded
 * `blockingJudgeFirstPassRate`.
 *
 * A finding on an accepted node is listed as an advisory: named, not
 * escalated. The decision is unchanged; only its legibility is.
 *
 * @param {string} runDir
 * @returns {string}
 */
export function renderFindings(runDir) {
  const { nodes } = loadRun(runDir);
  const sections = [];
  for (const node of nodes) {
    const gate = node.gate;
    if (gate?.findings?.length) {
      const listed = gate.findings.map((finding) => `- [${finding.severity}] ${findingText(finding)}\n  Evidence: ${finding.evidence}`).join("\n");
      const advisory = node.status !== "exhausted";
      const heading = advisory ? `## ${node.id} (advisory · the node ${node.status})` : `## ${node.id}`;
      sections.push(`${heading}\n\nGate verdict: ${gate.verdict} (${gate.maxSeverity}). ${gate.summary}\n\n${listed}`);
      continue;
    }
    const question = blockedContextQuestion(node);
    if (question) sections.push(question);
  }
  return sections.length ? `${sections.join("\n\n")}\n` : "no findings or blocking questions to act on\n";
}

/**
 * How many judge findings a node carries that did not stop it. Zero for a node
 * the gate rejected — there the findings are the rejection, not an aside.
 *
 * @param {NodeSnapshot} node
 * @returns {number}
 */
export function advisoryFindingCount(node) {
  // Only an accepted node has advisories. Measured 2026-12-19: a node retrying
  // after a red verification printed "running with 1 judge finding below the
  // gate's threshold (critical)" -- the finding was the failure being retried.
  if (!SUCCESS.has(node.status)) return 0;
  return node.gate?.findings?.length ?? 0;
}

/**
 * The "Needs you" line for an accepted node that carries judge findings. The
 * severity is the highest finding's, not the gate's threshold: the gate let the
 * node through, so whatever the severity, it was not one the gate blocks on.
 *
 * @param {string} id @param {string} status @param {number} count @param {string|undefined} maxSeverity
 * @returns {string}
 */
export function advisoryLine(id, status, count, maxSeverity) {
  return `- [~] ${id}: accepted (${status}) with ${count} judge ${count === 1 ? "finding" : "findings"} the gate did not block on (highest severity: ${maxSeverity ?? "unknown"}). Read them with \`faberun findings\`.`;
}

/**
 * A node the worker itself stopped on, rendered as the repair it asks for:
 * `findings` used to answer only gate exhaustion, so a run whose nodes all
 * stopped on `blocked_context` reported nothing to act on (measured on a
 * four-node campaign with three nodes blocked). The repair is mechanical: put
 * the named paths in the packet's `readFiles` and take a new run id.
 *
 * @param {NodeSnapshot} node
 * @returns {string|null}
 */
function blockedContextQuestion(node) {
  if (node.status !== "blocked") return null;
  const result = node.result && typeof node.result === "object" ? /** @type {{status?: unknown, summary?: unknown, missingContext?: unknown}} */ (node.result) : null;
  if (result?.status !== "blocked_context") return null;
  const missing = Array.isArray(result.missingContext) ? result.missingContext.filter((entry) => typeof entry === "string") : [];
  const asked = missing.length ? missing.map((entry) => `- ${entry}`).join("\n") : "- (the worker named nothing specific)";
  const summary = typeof result.summary === "string" ? result.summary : "the worker stopped on missing context";
  return `## ${node.id}\n\nBlocked on context, attempt ${node.attempt ?? 0}. ${summary}\n\nThe worker asked for:\n${asked}`;
}

/**
 * @param {string} runDir
 * @returns {{contract: ValidatedContract, nodes: NodeSnapshot[], identityWarnings: string[]}}
 */
function loadRun(runDir) {
  const contractPath = join(runDir, "contract.json");
  const contract = validateContract(/** @type {import("../contract/index.mjs").JsonObject} */ (JSON.parse(readFileSync(contractPath, "utf8"))), contractPath, { persisted: true });
  const metadata = validateRunMetadata(readJson(join(runDir, "run.json")));
  return { contract, nodes: readNodes(runDir, contract), identityWarnings: metadata.identityWarnings ?? [] };
}

/**
 * @param {string} runDir
 * @param {ValidatedContract} contract
 * @returns {NodeSnapshot[]}
 */
function readNodes(runDir, contract) {
  const names = listNodeSnapshots(runDir);
  const expected = new Map(contract.nodes.map((node) => [`${node.id}.json`, node]));
  for (const name of names) if (!expected.has(name)) throw new TypeError(`unexpected persisted node snapshot ${name}`);
  return contract.nodes.map((node) => {
    const name = `${node.id}.json`;
    if (!names.includes(name)) throw new TypeError(`missing persisted node snapshot ${name}`);
    return validateNodeSnapshot(/** @type {import("../contract/index.mjs").JsonObject} */ (JSON.parse(readFileSync(nodeSnapshotPath(runDir, node.id), "utf8"))), node);
  });
}

/**
 * Tokens by kind and cost across the run's usage.jsonl records. Missing or
 * unparsable lines are skipped; a missing file yields zero totals.
 *
 * @param {string} runDir
 * @returns {{inputTokens: number, outputTokens: number, cacheReadInputTokens: number, costUsd: number|null}}
 */
export function readRunUsage(runDir) {
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, costUsd: /** @type {number|null} */ (null) };
  const path = join(runDir, "usage.jsonl");
  if (!existsSync(path)) return totals;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const value = /** @type {Record<string, unknown>} */ (record);
    if (typeof value.inputTokens === "number") totals.inputTokens += value.inputTokens;
    if (typeof value.outputTokens === "number") totals.outputTokens += value.outputTokens;
    if (typeof value.cacheReadInputTokens === "number") totals.cacheReadInputTokens += value.cacheReadInputTokens;
    if (typeof value.costUsd === "number") totals.costUsd = (totals.costUsd ?? 0) + value.costUsd;
  }
  return totals;
}

/** @param {NodeSnapshot} node @returns {string} */
function continuationMode(node) {
  return node.invocations?.at(-1)?.continuationMode ?? "fresh";
}

/**
 * Who produced this node's work, for the RUNTIME column: `state.runtime` is
 * the last runtime *dispatched*, and the judge dispatch overwrites the
 * worker's (measured 2026-09-13: a six-harness campaign rendered as though
 * three workers never ran), so this reads the invocation ledger for the
 * worker that ran, falling back to the live runtime if none dispatched yet.
 *
 * @param {NodeSnapshot} node
 * @returns {string|null}
 */
export function workerRuntimeLabel(node) {
  const worker = [...(node.invocations ?? [])].reverse().find((invocation) => invocation.role === "worker");
  if (worker?.harness && worker.model) return `${worker.harness}/${worker.model}`;
  return node.runtime ? `${node.runtime.harness}/${node.runtime.model}` : null;
}

/**
 * Who judged this node. Unlike the worker's, this has no fallback to
 * `state.runtime`: that field is whatever was dispatched last, so reading it
 * as the judge is the very mistake this pair exists to stop. A node with no
 * judge invocation was not judged, and says so with null.
 *
 * @param {NodeSnapshot} node
 * @returns {string|null}
 */
export function judgeRuntimeLabel(node) {
  const judge = [...(node.invocations ?? [])].reverse().find((invocation) => invocation.role === "judge");
  return judge?.harness && judge.model ? `${judge.harness}/${judge.model}` : null;
}

/**
 * A worker routing override waiting to be consumed by the node's next attempt —
 * set by `handoff` (manual) or provider failover.
 *
 * @param {NodeSnapshot} node
 * @returns {{runtime: string, reason: string}|null}
 */
function pendingHandoff(node) {
  const override = node.routing?.currentOverride;
  if (override?.role !== "worker") return null;
  return { runtime: override.runtime, reason: override.reason };
}

/** Segments of a node note are joined by this separator. */
const NOTE_SEPARATOR = " · ";

/**
 * The longest note a status surface shows. It is the width the status tables
 * render, so a bounded note never has to be cut again on its way into a cell
 * and the JSON carries exactly the string the tables do.
 */
export const MAX_NOTE_LENGTH = 64;

/**
 * Joins the note segments into one note bounded to `maxLength`, cutting the
 * trailing segment first: the leading scope and review markers are what the
 * operator and the campaign match on, so a long gate summary or error is the
 * part that yields, and every surface shows the same bounded string.
 *
 * @param {(string|null|undefined)[]} segments
 * @param {number} [maxLength]
 * @returns {string|null}
 */
function boundedNote(segments, maxLength = MAX_NOTE_LENGTH) {
  const parts = segments.filter(Boolean);
  if (!parts.length) return null;
  const note = parts.join(NOTE_SEPARATOR);
  if (note.length <= maxLength) return note;
  const head = parts.slice(0, -1).join(NOTE_SEPARATOR);
  const tail = /** @type {string} */ (parts.at(-1));
  const room = maxLength - (head ? head.length + NOTE_SEPARATOR.length : 0);
  const cut = `${tail.slice(0, Math.max(0, room - 1))}…`;
  if (head && cut.length > 1) return `${head}${NOTE_SEPARATOR}${cut}`;
  return `${note.slice(0, maxLength - 1)}…`;
}

/**
 * The note a status surface shows for a node: gate summary or error, led by
 * any advisory scope finding, the same-provider review mark (R20) and the
 * review outcome, so a gated done node cannot hide an advisory finding or an
 * invalid verdict behind its gate summary (TECH-SPEC lean, rules 1 and 2).
 * The order is the stable format every surface shares: `scope: N unexpected
 * paths · same-provider review · <review note> · <gate summary or error>`,
 * bounded so the tables and the JSON cannot disagree. `sameProviderReview` is
 * led with the other markers rather than appended, so `boundedNote`'s cut
 * (it drops the trailing segment first) never silently loses the mark.
 *
 * @param {NodeSnapshot} node
 * @returns {string|null}
 */
export function statusNote(node) {
  const scope = boundedNote([scopeFindingsNote(node.scopeFindings), verificationArtifactsNote(node.verificationArtifacts)]);
  const sameProviderReview = node.sameProviderReview === true ? SAME_PROVIDER_REVIEW_LABEL : null;
  const review = reviewNote(node);
  const detail = quotaWaitNote(node) ?? node.gate?.summary ?? node.error?.message ?? node.blockedBy?.join(", ") ?? (candidateVerificationActive(node) ? "candidate" : node.phase);
  const note = boundedNote([sameProviderReview, review, detail]);
  if (!scope) return note;
  return boundedNote([scope, note]);
}

/**
 * A node sitting out a quota window reads as idle for hours, so its note says
 * what it waits for and until when.
 *
 * @param {NodeSnapshot} node
 * @returns {string|null}
 */
function quotaWaitNote(node) {
  const until = node.routing?.currentOverride?.backoffUntil;
  const last = node.routing?.history?.at(-1);
  if (node.status !== "pending" || !until || Date.parse(until) <= Date.now() || last?.errorCode !== "quota_exhausted") return null;
  return `waiting for ${last.runtime} quota until ${until}`;
}

/**
 * A scope finding is advisory, so the node keeps its own note; the finding
 * still has to stay visible on a gated node, where the gate summary would
 * otherwise be the whole note (TECH-SPEC lean, rule 1).
 *
 * @param {NodeSnapshot} node
 * @returns {string}
 */
function nodeNote(node) {
  const note = statusNote(node);
  if (note) return note;
  if (typeof node.result === "string" && node.result.trim()) return node.result.trim();
  return node.phase ?? "-";
}

/**
 * @param {string} value
 * @param {number} width
 * @returns {string}
 */
export function fit(value, width) {
  const clean = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (clean.length <= width) return clean + " ".repeat(width - clean.length);
  return `${clean.slice(0, Math.max(0, width - 2))}..`.padEnd(width, " ");
}
