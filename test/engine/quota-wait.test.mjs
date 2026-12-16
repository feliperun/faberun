import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { QUOTA_WAIT_CAP_MS, QUOTA_WAIT_MAX, buildRouting, classifyTransition, nodeDeadlineAt, planRoute } from "../../src/engine/backoff.mjs";
import { exhaustedUntilOf, normalizeProviderResult } from "../../src/harnesses/index.mjs";
import { statusNote } from "../../src/report/render.mjs";

// A quota window that outlasts the node's own budget. Measured 2026-12-15: a
// 40-minute node met a five-hour window 158 minutes from its reset, blocked,
// and stayed blocked 83 minutes after the quota was back.

/** @typedef {import("../../src/contract/index.mjs").NodeSnapshot} NodeSnapshot */

const NOW = Date.parse("2026-12-08T13:09:30.000Z");
const RESET = "2026-12-08T16:30:00.000Z";
const error = { code: "quota_exhausted", message: "You've hit your 5-hour limit · resets 1:30pm (America/Sao_Paulo)" };

/** @param {Record<string, unknown>} [primary] */
function contractOf(primary = {}) {
  return /** @type {import("../../src/contract/index.mjs").ValidatedContract} */ (/** @type {unknown} */ ({
    timeoutSec: 2_400,
    runtimes: { primary: { harness: "claude", model: "m", ...primary }, backup: { harness: "codex", model: "n" } },
    nodes: [{ id: "build" }],
  }));
}

/** @param {Record<string, unknown>} [routing] */
function stateOf(routing = {}) {
  return /** @type {NodeSnapshot} */ (/** @type {unknown} */ ({
    id: "build", status: "running", phase: "judge", revisions: 0, startedAt: "2026-12-08T13:00:00.000Z",
    invocations: [{ phase: "judge", runtimeId: "primary", revision: 0 }], routing,
  }));
}

/** @param {ReturnType<typeof contractOf>} contract @param {NodeSnapshot} state @param {string|null} [until] @param {{code: string, message: string}} [cause] */
function plan(contract, state, until = RESET, cause = error) {
  const schedule = classifyTransition({ error: cause, resetAt: until }, { deadline: nodeDeadlineAt(contract, contract.nodes[0], state), now: NOW });
  assert.equal(schedule.kind, "failover", "the reset lies beyond the node's own deadline");
  return planRoute(contract, contract.nodes[0], state, "judge", cause, "primary", schedule, NOW, until);
}

test("the five-hour limit Claude Code reports today is exhaustion with a reset", () => {
  const text = error.message;
  const result = { type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", api_error: "usage_limit_reached", result: text, session_id: "s", usage: {}, total_cost_usd: 0 };
  const assistant = { type: "assistant", error: "rate_limit", is_api_error_message: true, api_error: "usage_limit_reached", message: { content: [{ type: "text", text }] } };
  const envelope = normalizeProviderResult("claude", [assistant, result].map((event) => JSON.stringify(event)).join("\n"), 1, null);
  assert.equal(envelope.status, "exhausted");
  assert.equal(envelope.error?.code, "quota_exhausted");
  assert.equal(exhaustedUntilOf({ error: envelope.error }, NOW), RESET);

  // The sentence alone is enough, and so is the field beside a sentence nobody has seen yet.
  const { api_error: _field, ...prose } = result;
  assert.equal(normalizeProviderResult("claude", JSON.stringify(prose), 1, null).status, "exhausted");
  assert.equal(normalizeProviderResult("claude", JSON.stringify({ ...result, result: "Come back later" }), 1, null).status, "exhausted");
  assert.equal(normalizeProviderResult("claude", JSON.stringify({ ...prose, result: "Come back later" }), 1, null).status, "failed");
});

test("a node with no runtime left waits for the announced reset instead of blocking", () => {
  const contract = contractOf();
  const state = stateOf();
  const route = plan(contract, state);
  assert.equal(route.blocked, null);
  assert.deepEqual(route.schedule, { kind: "reset", at: RESET, reason: "quota_reset" });
  assert.equal(route.nextRuntime, "primary");
  assert.equal(route.backoffUntil, RESET);
  assert.equal(route.hop, 0, "a wait costs no hop");

  const { routing } = buildRouting(state, { role: "judge", error, current: "primary", plan: route, schedule: route.schedule, status: "exhausted", now: NOW });
  const waited = stateOf(routing);
  assert.equal(nodeDeadlineAt(contract, contract.nodes[0], state), "2026-12-08T13:40:00.000Z");
  assert.equal(nodeDeadlineAt(contract, contract.nodes[0], waited), "2026-12-08T17:00:30.000Z", "the wait is added to the node's budget, not spent from it");
});

test("a declared fallback is taken before a wait the node's budget cannot hold", () => {
  const route = plan(contractOf({ fallback: "backup" }), stateOf());
  assert.equal(route.blocked, null);
  assert.equal(route.nextRuntime, "backup");
  assert.equal(route.schedule.kind, "failover");
});

test("a wait is refused when the reset is unknown, too far, not a quota, or was already tried enough", () => {
  const contract = contractOf();
  assert.equal(plan(contract, stateOf(), null).blocked?.code, "quota_exhausted", "no announced reset");
  assert.equal(plan(contract, stateOf(), new Date(NOW + QUOTA_WAIT_CAP_MS + 1).toISOString()).blocked?.code, "quota_exhausted", "a weekly window is the operator's to see");
  assert.equal(plan(contract, stateOf(), RESET, { code: "provider_error", message: "boom" }).blocked?.code, "provider_error");
  const wait = { at: "2026-12-08T13:00:00.000Z", role: "judge", runtime: "primary", nextRuntime: "primary", revision: 0, errorCode: "quota_exhausted", backoffSec: 1 };
  assert.equal(plan(contract, stateOf({ history: Array.from({ length: QUOTA_WAIT_MAX }, () => wait) })).blocked?.code, "quota_exhausted");
  assert.equal(plan(contract, stateOf({ history: Array.from({ length: QUOTA_WAIT_MAX }, () => ({ ...wait, role: "worker" })) })).blocked, null, "the worker's waits are not the judge's");
});

test("the status note says what a waiting node waits for", () => {
  const until = new Date(Date.now() + 60_000).toISOString();
  const history = [{ role: "judge", runtime: "primary", nextRuntime: "primary", errorCode: "quota_exhausted" }];
  const waiting = { ...stateOf({ history, currentOverride: { role: "judge", backoffUntil: until } }), status: /** @type {const} */ ("pending") };
  assert.equal(statusNote(waiting), `waiting for primary quota until ${until}`);
  assert.equal(statusNote({ ...waiting, status: "running" }), "judge");
});
