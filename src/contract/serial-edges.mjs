/**
 * The dependency edges that look like order for its own sake: the later node
 * reads, writes and runs nothing the earlier one writes. An advisory, because
 * a packet cannot show every reason one node needs another.
 */

/** @typedef {import("./index.mjs").ValidatedNode} ValidatedNode */

/**
 * One warning naming every such edge, or none. A node that joins two or more
 * others is left out: waiting for all of them is what it is for.
 *
 * @param {ValidatedNode[]} nodes
 * @returns {string[]}
 */
export function serialEdgeWarnings(nodes) {
  const edges = nodes.flatMap((node) => {
    const earlier = node.dependsOn.length === 1 ? nodes.find((candidate) => candidate.id === node.dependsOn[0]) : undefined;
    return earlier && writesOf(earlier).length && writesOf(node).length && !needs(node, writesOf(earlier)) ? [`${earlier.id} -> ${node.id}`] : [];
  });
  if (!edges.length) return [];
  return [`dependsOn orders nodes that share no declared file: ${edges.join(", ")}. Where the later node needs nothing from the earlier one, drop the edge and raise maxParallel; give a command two nodes cannot run at once an \`exclusive\` resource`];
}

/** @param {ValidatedNode} node @returns {string[]} */
function writesOf(node) {
  return [...node.taskPacket.writeFiles ?? [], ...node.taskPacket.writeRoots ?? []];
}

/** @param {ValidatedNode} node @param {string[]} written @returns {boolean} */
function needs(node, written) {
  const touched = [...node.taskPacket.readFiles, ...writesOf(node), ...node.taskPacket.scopeAcknowledged ?? []];
  const commands = node.taskPacket.verification.map((command) => command.argv.join(" "));
  return written.some((path) => touched.some((other) => within(path, other) || within(other, path)) || commands.some((command) => command.includes(path)));
}

/** @param {string} path @param {string} root @returns {boolean} */
function within(path, root) {
  return root === "." || path === root || path.startsWith(`${root.replace(/\/+$/u, "")}/`);
}
