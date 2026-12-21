/**
 * Graph ranking for the context pack (TKT-037), after Aider's repository map: a personalised
 * PageRank over the file graph, seeded by what the prompt names and by the best word matches.
 * Code that the seeds import or are called from then outranks code that only shares words with the
 * request. Edges are imports and calls folded to files, followed both ways: a change to a module
 * concerns both what it uses and what uses it.
 */
interface GraphLike { nodes: Array<{ id: string; kind?: string; path?: string; metadata?: { sourcePath?: string } }>; edges: Array<{ from: string; to: string; relation: string }> }

/** File-level neighbours, built once per graph object. */
const cache = new WeakMap<object, Map<string, Map<string, number>>>();

export function fileGraph(graph: GraphLike): Map<string, Map<string, number>> {
  const cached = cache.get(graph);
  if (cached) return cached;
  const fileOf = new Map<string, string>();
  for (const node of graph.nodes) {
    const file = node.kind === "symbol" ? node.metadata?.sourcePath : node.kind === "module" ? node.path : undefined;
    if (file) fileOf.set(node.id, file);
  }
  const adjacency = new Map<string, Map<string, number>>();
  const link = (a: string, b: string, weight: number) => {
    if (a === b) return;
    const row = adjacency.get(a) ?? new Map<string, number>();
    row.set(b, (row.get(b) ?? 0) + weight);
    adjacency.set(a, row);
  };
  for (const edge of graph.edges) {
    if (edge.relation !== "imports" && edge.relation !== "calls") continue;
    const from = fileOf.get(edge.from), to = fileOf.get(edge.to);
    if (!from || !to) continue;
    // A call is stronger evidence of a working relation than an import; both count, both ways.
    const weight = edge.relation === "calls" ? 1 : 0.5;
    link(from, to, weight);
    link(to, from, weight);
  }
  cache.set(graph, adjacency);
  return adjacency;
}

/**
 * Personalised PageRank from `seeds` (file → weight). Returns each reached file's score; the seeds
 * themselves keep most of the mass, their neighbours get the rest by how strongly they connect.
 */
export function personalisedRank(graph: GraphLike, seeds: Map<string, number>, options: { restart?: number; iterations?: number; isExcluded?: (file: string) => boolean } = {}): Map<string, number> {
  const adjacency = fileGraph(graph);
  const restart = options.restart ?? 0.3;
  const total = [...seeds.values()].reduce((sum, value) => sum + value, 0);
  if (!total) return new Map();
  const teleport = new Map([...seeds].map(([file, weight]) => [file, weight / total]));
  let rank = new Map(teleport);
  for (let step = 0; step < (options.iterations ?? 20); step++) {
    const next = new Map<string, number>();
    for (const [file, mass] of teleport) next.set(file, restart * mass);
    for (const [file, mass] of rank) {
      const row = adjacency.get(file);
      const out = row ? [...row].filter(([neighbour]) => !options.isExcluded?.(neighbour)) : [];
      const sum = out.reduce((total, [, weight]) => total + weight, 0);
      // A file with no usable edges returns its mass to the seeds.
      if (!sum) { for (const [seed, share] of teleport) next.set(seed, (next.get(seed) ?? 0) + (1 - restart) * mass * share); continue; }
      for (const [neighbour, weight] of out) next.set(neighbour, (next.get(neighbour) ?? 0) + (1 - restart) * mass * weight / sum);
    }
    rank = next;
  }
  return rank;
}
