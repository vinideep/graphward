/** Definitions another file can reach; the private helpers of that name only when there are no others. */
export function reachableDefinitions<T extends { metadata?: object }>(definitions: T[]): T[] {
  const reachable = definitions.filter(node => !(node.metadata as { fileLocal?: boolean } | undefined)?.fileLocal);
  return reachable.length ? reachable : definitions;
}
