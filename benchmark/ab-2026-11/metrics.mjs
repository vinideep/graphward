// Turn, token and cost totals for one benchmark run, from its stream-json events.
//
// A headless `claude -p` process can emit several `result` events: when the agent starts a
// background command (a full test suite, say), the turn ends, and the command's completion starts
// another. `num_turns` and `usage` on each result cover only that segment, while
// `total_cost_usd` is cumulative for the process. Counting only the last result dropped every
// earlier segment, so runs that backgrounded work looked far cheaper than they were.
// A run killed by the harness timeout has no result at all; its assistant messages still carry
// usage, so turns and tokens come from those and the run is marked incomplete (cost unknown).

const USAGE_KEYS = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"];

export function runMetrics(events, { oneProcess = false } = {}) {
  // Each `claude -p` process (the first prompt, then any --resume follow-ups) starts with init.
  const processes = [];
  // oneProcess: a single stream-json process, where init repeats on every user turn and
  // total_cost_usd is cumulative; adding each turn's total would count earlier turns again.
  for (const e of events) {
    if ((!oneProcess && e.type === "system" && e.subtype === "init") || processes.length === 0) processes.push([]);
    processes.at(-1).push(e);
  }
  const usage = Object.fromEntries(USAGE_KEYS.map((k) => [k, 0]));
  let turns = 0, cost = 0, durationMs = 0, incomplete = false;
  const add = (u) => { for (const k of USAGE_KEYS) usage[k] += u?.[k] || 0; };
  for (const proc of processes) {
    const results = proc.filter((e) => e.type === "result");
    if (results.length) {
      for (const r of results) { turns += r.num_turns || 0; durationMs += r.duration_ms || 0; add(r.usage); }
      cost += results.at(-1).total_cost_usd || 0;
    }
    // Work after the last result (or with no result at all) was cut off by the timeout.
    const lastResult = proc.findLastIndex((e) => e.type === "result");
    const tail = proc.slice(lastResult + 1);
    const messages = new Map();
    for (const e of tail) if (e.type === "assistant" && e.message?.id) messages.set(e.message.id, e.message.usage);
    if (messages.size) {
      incomplete = true;
      turns += messages.size;
      for (const u of messages.values()) add(u);
    }
  }
  const last = events.findLast((e) => e.type === "result") || {};
  return { last, turns, cost: incomplete ? null : cost, partialCost: cost, durationMs, usage, incomplete };
}
