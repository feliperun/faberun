import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeAssignments, isRuntimeAvailable, nextSameTierRuntime, normalizeProviderAvailability } from "../../src/engine/runtime-discovery.mjs";
import { normalizeProviderResult, probeRuntime } from "../../src/harnesses/index.mjs";
import { validateNodeSnapshot } from "../../src/contract/snapshot.mjs";
import { snapshot } from "../contract/helpers.mjs";

const ready = { available: true, exhaustedUntil: null, reason: "ready" };

test("normalizes Z.ai code 1310 with its reset timestamp", () => {
  // Z.ai's weekly-limit refusal reaches the ZCode harness before any result
  // object, so the vendor's code and the reset instant arrive on stderr alone.
  const envelope = normalizeProviderResult("zcode", "", 1, null, {
    stderr: "Error: [1310] Weekly limit exhausted. Your limit will reset at 2026-09-04 21:44:15\n",
  });
  const availability = normalizeProviderAvailability("zcode", envelope);
  assert.equal(availability.available, false);
  assert.equal(availability.reason, "quota_exhausted");
  assert.equal(availability.exhaustedUntil, "2026-09-04T21:44:15.000Z");
});

test("normalizes Codex and Claude authentication failures", () => {
  for (const harness of ["codex", "claude"]) {
    const availability = normalizeProviderAvailability(harness, {
      status: "failed",
      error: { code: "authentication_failed", message: "invalid API key" },
    });
    assert.deepEqual(availability, { available: false, exhaustedUntil: null, reason: "authentication_failed" });
  }
});

test("normalizes Codex and Claude quota failures separately from auth", () => {
  for (const harness of ["codex", "claude"]) {
    const availability = normalizeProviderAvailability(harness, {
      status: "failed",
      error: { code: "quota_exhausted", message: "usage limit reached", resetAt: "2099-01-01T00:00:00Z" },
    });
    assert.deepEqual(availability, { available: false, exhaustedUntil: "2099-01-01T00:00:00.000Z", reason: "quota_exhausted" });
  }
});

test("an absent CLI is unavailable with a named not_found reason", async () => {
  const result = await probeRuntime({ harness: "codex", model: "m", executable: join(mkdtempSync(join(tmpdir(), "runtime-discovery-")), "missing") });
  assert.equal(result.ok, false);
  assert.equal(result.availability?.reason, "not_found");
});

const NOW = Date.parse("2026-09-21T12:00:00.000Z");

test("a catalogue record older than its own window reads as unknown", () => {
  assert.equal(isRuntimeAvailable(undefined), false);
  assert.equal(isRuntimeAvailable(ready), true, "a record that predates the observables admits as it always has");
  // Eight days inside a seven_day window: the observation describes a window
  // that has rolled over, so it must not look rested.
  const stale = { ...ready, observedAt: new Date(NOW - 8 * 24 * 3600 * 1000).toISOString(), window: "seven_day" };
  assert.equal(isRuntimeAvailable(stale, NOW), false);
  assert.equal(isRuntimeAvailable(stale, NOW - 24 * 3600 * 1000), true, "seven days after the observation the window still governs");
  // A window label the catalogue cannot span never proves staleness.
  assert.equal(isRuntimeAvailable({ ...stale, window: "fortnight" }, NOW), true);
  assert.equal(isRuntimeAvailable({ ...stale, window: null }, NOW), true);
  // An exposed allowance of zero is a genuinely spent window, not an absent
  // one -- recording is not deciding, so admission is unchanged.
  assert.equal(isRuntimeAvailable({ ...ready, remaining: 0 }, NOW), true);
  assert.equal(isRuntimeAvailable({ ...ready, remaining: null }, NOW), true);
});

test("composes the cheapest worker and strongest cross-vendor judge only for omitted roles", () => {
  const contract = {
    runtimes: {
      cheap: { vendor: "vendor-a", tier: 1, costRank: 1 },
      cheapJudge: { vendor: "vendor-b", tier: 1, costRank: 2 },
      strong: { vendor: "vendor-c", tier: 2, costRank: 3 },
    },
    runtimeDefaults: {},
    nodes: [
      { id: "composed", runtime: undefined, gate: { enabled: true, runtime: undefined } },
      { id: "explicit", runtime: "strong", gate: { enabled: true, runtime: "cheapJudge" } },
    ],
  };
  const assignments = composeAssignments(contract, { cheap: ready, cheapJudge: ready, strong: ready });
  assert.deepEqual(assignments.composed, { worker: "cheap", judge: "strong" });
  assert.deepEqual(assignments.explicit, { worker: "strong", judge: "cheapJudge" });
});

test("an ordinary node gets the cheapest judge above its worker, a high-risk one the strongest", () => {
  const contract = {
    runtimes: {
      worker: { vendor: "vendor-a", tier: 1, costRank: 1 },
      peer: { vendor: "vendor-b", tier: 1, costRank: 1 },
      middle: { vendor: "vendor-c", tier: 2, costRank: 2 },
      top: { vendor: "vendor-c", tier: 3, costRank: 3 },
    },
    runtimeDefaults: {},
    nodes: [
      { id: "ordinary", gate: { enabled: true } },
      { id: "payment", gate: { enabled: true, risk: /** @type {const} */ ("high") } },
      { id: "topWorker", runtime: "top", gate: { enabled: true } },
    ],
  };
  const available = { worker: ready, peer: ready, middle: ready, top: ready };
  const judges = (/** @type {any} */ options) => Object.fromEntries(Object.entries(composeAssignments(contract, available, options)).map(([id, { judge }]) => [id, judge]));
  assert.deepEqual(judges({}), { ordinary: "middle", payment: "top", topWorker: "worker" });
  // The machine's own judge reviews the ordinary node, and yields to a stronger one on the high-risk node.
  assert.deepEqual(judges({ config: userConfig([], "worker", "peer") }), { ordinary: "peer", payment: "top", topWorker: "peer" });
});

test("fails composition by name when no cross-vendor judge is available", () => {
  assert.throws(() => composeAssignments({
    runtimes: { worker: { vendor: "same", tier: 1, costRank: 1 } },
    runtimeDefaults: {},
    nodes: [{ id: "gated", gate: { enabled: true } }],
  }, { worker: ready }), /runtime_assignment_judge_unavailable/u);
});

test("same-tier re-tiering excludes exhausted and same-vendor judges", () => {
  const contract = {
    runtimes: {
      worker: { vendor: "worker-vendor", tier: 1, costRank: 1 },
      sibling: { vendor: "sibling-vendor", tier: 1, costRank: 2 },
      otherTier: { vendor: "other-vendor", tier: 2, costRank: 3 },
      sameVendor: { vendor: "worker-vendor", tier: 1, costRank: 0 },
    },
  };
  const routing = {
    assignments: { worker: "worker", judge: "otherTier", composedWorker: true, composedJudge: true },
    availability: {
      worker: { available: false, exhaustedUntil: "2099-01-01T00:00:00.000Z", reason: "quota" },
      sibling: ready,
      otherTier: ready,
      sameVendor: ready,
    },
  };
  assert.equal(nextSameTierRuntime(contract, routing, "worker", "worker", new Set(["worker"])), "sameVendor");
  assert.equal(nextSameTierRuntime(contract, routing, "judge", "otherTier", new Set(["otherTier"])), null);
});

/** @param {string[]} harnesses @param {string} [worker] @param {string} [judge] @param {"same-vendor"} [judgeIndependence] @returns {import("../../src/host/config.mjs").UserConfig} */
function userConfig(harnesses, worker, judge, judgeIndependence) {
  return {
    schemaVersion: 1,
    harnesses,
    ...(worker ? { worker } : {}),
    ...(judge ? { judge } : {}),
    ...(judgeIndependence ? { judgeIndependence } : {}),
    updatedAt: "2026-09-15T00:00:00.000Z",
  };
}

const CONFIG_CONTRACT = {
  runtimes: {
    dshA: { harness: "dsh", vendor: "vendor-a", tier: 1, costRank: 1 },
    zcodeA: { harness: "zcode", vendor: "vendor-b", tier: 1, costRank: 2 },
    zcodeB: { harness: "zcode", vendor: "vendor-b", tier: 1, costRank: 3 },
    claudeA: { harness: "claude", vendor: "vendor-c", tier: 2, costRank: 4 },
  },
  runtimeDefaults: {},
  nodes: [{ id: "composed", gate: { enabled: true } }],
};
const CONFIG_AVAILABLE = { dshA: ready, zcodeA: ready, zcodeB: ready, claudeA: ready };

test("a config harness list restricts composition to those harnesses", () => {
  // The preferred worker and judge both name zcode runtimes the enabled
  // harnesses exclude, so they are ignored and the cheapest/strongest rule
  // picks only from dsh and claude.
  const assignments = composeAssignments(CONFIG_CONTRACT, CONFIG_AVAILABLE, {
    config: userConfig(["dsh", "claude"], "zcodeA", "zcodeB"),
  });
  assert.deepEqual(assignments.composed, { worker: "dshA", judge: "claudeA" });
});

test("a config prefers its worker and cross-vendor judge when they are candidates", () => {
  const assignments = composeAssignments(CONFIG_CONTRACT, CONFIG_AVAILABLE, {
    config: userConfig(["dsh", "zcode", "claude"], "zcodeA", "claudeA"),
  });
  assert.deepEqual(assignments.composed, { worker: "zcodeA", judge: "claudeA" });
});

test("a config judge of the worker's vendor is ignored for the strongest other vendor", () => {
  const assignments = composeAssignments(CONFIG_CONTRACT, CONFIG_AVAILABLE, {
    config: userConfig(["dsh", "zcode", "claude"], "zcodeA", "zcodeB"),
  });
  assert.deepEqual(assignments.composed, { worker: "zcodeA", judge: "claudeA" });
});

test("an empty restriction falls back to the unrestricted candidates and warns", () => {
  /** @type {string[]} */
  const warnings = [];
  const assignments = composeAssignments(CONFIG_CONTRACT, CONFIG_AVAILABLE, {
    config: userConfig(["exec-jsonl"]),
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(assignments.composed, { worker: "dshA", judge: "claudeA" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /using all available runtimes/u);
});

test("an explicit runtime default is never overridden by the config", () => {
  const contract = {
    ...CONFIG_CONTRACT,
    runtimeDefaults: { worker: "dshA", judge: "claudeA" },
  };
  const assignments = composeAssignments(contract, CONFIG_AVAILABLE, {
    config: userConfig(["dsh", "zcode", "claude"], "zcodeA", "zcodeB"),
  });
  assert.deepEqual(assignments.composed, { worker: "dshA", judge: "claudeA" });
});

test("same-vendor mode assigns a same-provider judge of equal or higher tier and refuses a lower one", () => {
  const runtimes = {
    sonnet: { harness: "claude", model: "claude-sonnet-5", vendor: "anthropic", tier: 2, costRank: 3 },
    opus: { harness: "claude", model: "claude-opus-5-5", vendor: "anthropic", tier: 3, costRank: 4 },
  };
  const node = { id: "build", gate: { enabled: true } };
  const pair = (/** @type {string} */ worker, /** @type {string|undefined} */ judge, /** @type {string|undefined} */ mode) => composeAssignments(/** @type {any} */ ({
    runtimes, runtimeDefaults: { worker, ...(judge ? { judge } : {}) }, ...(mode ? { judgeIndependence: mode } : {}), nodes: [node],
  }), { sonnet: { available: true, exhaustedUntil: null, reason: "" }, opus: { available: true, exhaustedUntil: null, reason: "" } });
  assert.throws(() => pair("sonnet", "opus", undefined), /no available cross-vendor judge/u, "without the opt-in a same-provider pair stays refused");
  assert.deepEqual(pair("sonnet", "opus", "same-vendor").build, { worker: "sonnet", judge: "opus", judgeIndependence: "same-vendor" });
  assert.deepEqual(pair("sonnet", undefined, "same-vendor").build, { worker: "sonnet", judge: "opus", judgeIndependence: "same-vendor" }, "the default judge is the strongest same-provider model when no other vendor exists");
  assert.throws(() => pair("opus", "sonnet", "same-vendor"), /judge tier 2 \(claude-sonnet-5\) is below worker tier 3/u);
  assert.throws(() => pair("sonnet", "sonnet", "same-vendor"), /needs a judge other than worker sonnet/u);
});

// R36: the machine config's own `judgeIndependence` opt-in reaches a contract
// that declares none, so a single-provider host can compose a same-vendor pair
// at launch without editing every contract. The composed assignment carries
// the effective mode, and the node snapshot the scheduler persists admits it.
const MACHINE_JUDGE_RUNTIMES = {
  sonnet: { harness: "claude", model: "claude-sonnet-5", vendor: "anthropic", tier: 2, costRank: 3 },
  opus: { harness: "claude", model: "claude-opus-5-5", vendor: "anthropic", tier: 3, costRank: 4 },
};
const MACHINE_JUDGE_AVAILABLE = { sonnet: ready, opus: ready };

test("the machine config opts a contract into same-vendor review", () => {
  const contract = {
    runtimes: MACHINE_JUDGE_RUNTIMES,
    runtimeDefaults: {},
    nodes: [{ id: "build", gate: { enabled: true } }],
  };
  // The contract declares no judgeIndependence and no roles, so the launch
  // composes both from the only vendor present -- and refuses without the
  // config's opt-in.
  assert.throws(
    () => composeAssignments(contract, MACHINE_JUDGE_AVAILABLE),
    /runtime_assignment_judge_unavailable: no available cross-vendor judge/u,
  );
  const assignments = composeAssignments(contract, MACHINE_JUDGE_AVAILABLE, {
    config: userConfig(["claude"], undefined, undefined, "same-vendor"),
  });
  assert.deepEqual(assignments.build, { worker: "sonnet", judge: "opus", judgeIndependence: "same-vendor" });
});

test("the launch records the effective judge independence mode on the run snapshot", () => {
  const contract = {
    runtimes: MACHINE_JUDGE_RUNTIMES,
    runtimeDefaults: {},
    nodes: [{ id: "build", gate: { enabled: true } }],
  };
  const assignments = composeAssignments(contract, MACHINE_JUDGE_AVAILABLE, {
    config: userConfig(["claude"], undefined, undefined, "same-vendor"),
  });
  // The assignment the scheduler persists carries the effective mode, and the
  // node snapshot admits and returns it rather than rejecting the field.
  const recorded = validateNodeSnapshot(snapshot({
    routing: { history: [], currentOverride: null, assignments: assignments.build },
  }));
  assert.deepEqual(recorded.routing?.assignments, { worker: "sonnet", judge: "opus", judgeIndependence: "same-vendor" });

  // A mode the launch never composed under cannot be smuggled onto a snapshot.
  assert.throws(
    () => validateNodeSnapshot(snapshot({
      routing: { history: [], currentOverride: null, assignments: { worker: "sonnet", judge: "opus", judgeIndependence: "cross-vendor" } },
    })),
    /routing\.assignments\.judgeIndependence must be "same-vendor"/u,
  );
});
