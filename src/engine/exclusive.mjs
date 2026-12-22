/**
 * One holder at a time for something on the machine two commands cannot share:
 * a port the end-to-end run listens on, a database the suite resets.
 *
 * Attempt worktrees keep two nodes' files apart, and nothing kept these apart,
 * so the author's only safe answer was a chain. Measured 2026-12-21 on a
 * downstream campaign: 28 of 34 runs with more than one node were a pure chain.
 *
 * The controller runs every proof of its run, so the hold lives in this
 * process. Two runs on one machine do not see each other's.
 */

/** @type {Map<string, Promise<void>>} the end of the last hold queued on each resource */
const queues = new Map();

/**
 * Run while holding a resource, after everyone who asked before. No resource
 * is no wait. A command holds one at most, so two can never wait for each other.
 *
 * @template T
 * @param {string|undefined} resource
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function holdingExclusive(resource, run) {
  if (resource === undefined) return run();
  const before = queues.get(resource);
  /** @type {() => void} */
  let release = () => {};
  const hold = new Promise((resolve) => { release = () => resolve(undefined); });
  const end = Promise.resolve(before).then(() => hold).then(() => undefined);
  queues.set(resource, end);
  try {
    await before;
    return await run();
  } finally {
    release();
    if (queues.get(resource) === end) queues.delete(resource);
  }
}
