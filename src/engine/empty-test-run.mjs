/**
 * Whether a test runner that exits 0 on an empty selection actually ran a
 * test. Its own module because two callers judge a command on its output --
 * the packet verification runner and the Definition of Done command proof --
 * and the rule has to be the same for both: a proof that ran nothing measured
 * nothing, whatever its exit code says.
 *
 * Measured 2026-12-19 on cargo 1.95.0: `cargo test <filter>` whose filter matches
 * nothing exits 0 and prints one `test result: ok. 0 passed; 0 failed; …
 * N filtered out` line per test binary; a filter that matches one test prints
 * `1 passed` on that binary's line and `0 passed` on the others. So the run is
 * empty exactly when every result line reports zero passed and zero failed. A
 * node in a real campaign was "proved" by such a filter.
 *
 * `go test` was not measured here (no toolchain on the machine); the strings
 * are the ones cmd/go and package testing print: `[no tests to run]` on a
 * package whose `-run` matched nothing, `[no test files]` on a package without
 * tests, and `testing: warning: no tests to run` under `-v`. An `ok` package
 * line without either marker means something ran.
 *
 * node:test is not here: its empty filter is judged by the TAP plan in
 * `judge-gate.mjs`, which needs the reporter swapped before the run.
 */
import { shellWords } from "../util.mjs";

const CARGO_RESULT = /^test result: \w+\. (\d+) passed; (\d+) failed;/gmu;
const GO_OK_LINE = /^ok\s+\S+.*$/gmu;
const GO_EMPTY_MARKERS = ["[no tests to run]", "[no test files]"];

/**
 * The words a command runs, whether it was given as an argv or as one shell
 * string, with any element that is itself a shell script (`sh -c "cargo test"`)
 * split into its words too.
 *
 * @param {string|string[]} command
 * @returns {string[]}
 */
function commandWords(command) {
  const parts = Array.isArray(command) ? command : [command];
  return parts.flatMap((part) => (/\s/u.test(part) ? shellWords(part) : [part]));
}

/**
 * @param {string[]} words @param {string} tool @param {string} verb
 * @returns {boolean}
 */
function invokes(words, tool, verb) {
  return words.some((word, index) => word.split(/[\\/]/u).at(-1)?.replace(/\.(?:exe|cmd)$/iu, "") === tool
    // `cargo +nightly test` and `cargo --locked test` put a word between.
    && words.slice(index + 1, index + 3).includes(verb));
}

/**
 * The reason a successful run of `command` proved nothing, or null when it ran
 * at least one test or is not a runner this module knows. Call it only on an
 * exit-0 run whose output was captured whole: a tail that lost the early
 * result lines could hide the binary that did run a test.
 *
 * @param {string|string[]} command
 * @param {string} output stdout and stderr together
 * @returns {string|null}
 */
export function emptyTestRun(command, output) {
  const words = commandWords(command);
  if (invokes(words, "cargo", "test")) {
    const results = [...output.matchAll(CARGO_RESULT)];
    if (results.length > 0 && results.every((match) => Number(match[1]) === 0 && Number(match[2]) === 0)) {
      return `cargo test ran no test: exit 0 over ${results.length} result line${results.length === 1 ? "" : "s"} with 0 passed and 0 failed, so the proof measured nothing (check the test filter)`;
    }
    return null;
  }
  if (invokes(words, "go", "test")) {
    const okLines = output.match(GO_OK_LINE) ?? [];
    const ranSomething = okLines.some((line) => !GO_EMPTY_MARKERS.some((marker) => line.includes(marker)));
    const sawEmpty = okLines.length > 0 || GO_EMPTY_MARKERS.some((marker) => output.includes(marker))
      || output.includes("testing: warning: no tests to run");
    if (sawEmpty && !ranSomething && !/^--- (?:PASS|FAIL)/mu.test(output)) {
      return "go test ran no test: exit 0 with every package reporting no tests to run or no test files, so the proof measured nothing (check the -run pattern)";
    }
  }
  return null;
}
