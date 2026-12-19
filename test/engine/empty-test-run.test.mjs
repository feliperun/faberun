import "../scoped-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyTestRun } from "../../src/engine/empty-test-run.mjs";
import { runVerification } from "../../src/engine/run-command.mjs";

// Recorded from cargo 1.95.0 on a library with two unit tests and one
// integration test.
const CARGO_FILTER_MATCHED_NOTHING = `
running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s


running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.00s
`;
const CARGO_FILTER_MATCHED_ONE = `
running 1 test
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.00s
running 0 tests
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.00s
`;

test("a cargo test whose filter selected nothing is an empty run, one that selected a test is not", () => {
  assert.match(String(emptyTestRun(["cargo", "test", "-q", "nomatch"], CARGO_FILTER_MATCHED_NOTHING)), /cargo test ran no test: exit 0 over 2 result lines/u);
  assert.equal(emptyTestRun(["cargo", "test", "real_one"], CARGO_FILTER_MATCHED_ONE), null);
  assert.ok(emptyTestRun("cargo +nightly test -p core nomatch", CARGO_FILTER_MATCHED_NOTHING), "a shell string and a toolchain word between still count");
  assert.ok(emptyTestRun(["sh", "-c", "cd crates && cargo test nomatch"], CARGO_FILTER_MATCHED_NOTHING), "a script argument is split into words");
  assert.ok(emptyTestRun([join("bin", "cargo.exe"), "test"], CARGO_FILTER_MATCHED_NOTHING), "a full path to the executable counts");
  assert.equal(emptyTestRun(["cargo", "test"], "error: could not compile"), null, "no result line is not evidence of an empty run");
  assert.equal(emptyTestRun(["cargo", "build"], CARGO_FILTER_MATCHED_NOTHING), null, "only test runs are judged");
  assert.equal(emptyTestRun(["npm", "test"], CARGO_FILTER_MATCHED_NOTHING), null);
});

test("a go test that matched nothing in every package is an empty run", () => {
  const empty = "ok  \texample.com/a\t0.120s [no tests to run]\n?   \texample.com/a/sub\t[no test files]\n";
  const ran = "ok  \texample.com/a\t0.120s\n?   \texample.com/a/sub\t[no test files]\n";
  const verbose = "testing: warning: no tests to run\nPASS\nok  \texample.com/a\t0.2s [no tests to run]\n";
  assert.match(String(emptyTestRun(["go", "test", "-run", "Nope", "./..."], empty)), /go test ran no test/u);
  assert.ok(emptyTestRun("go test -v -run Nope ./...", verbose));
  assert.equal(emptyTestRun(["go", "test", "./..."], ran), null);
  assert.equal(emptyTestRun(["go", "test", "-v", "./..."], "=== RUN   TestA\n--- PASS: TestA (0.00s)\nPASS\n"), null);
});

test("the verification runner fails an exit-0 cargo test that ran nothing and names why", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "faberun-empty-run-"));
  // The trailing words make this argv a cargo test run to the detector while
  // node prints what cargo prints, so the test needs no Rust toolchain.
  const print = (/** @type {string} */ text) => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(text)})`, "cargo", "test"];
  const empty = await runVerification([{ argv: print(CARGO_FILTER_MATCHED_NOTHING) }], cwd);
  assert.equal(empty.passed, false);
  assert.match(String(empty.commands[0].attempts[0].error), /cargo test ran no test/u);
  assert.equal(empty.commands[0].attempts[0].exitCode, 0, "the exit code is still recorded as it was");
  const ran = await runVerification([{ argv: print(CARGO_FILTER_MATCHED_ONE) }], cwd);
  assert.equal(ran.passed, true);
});
