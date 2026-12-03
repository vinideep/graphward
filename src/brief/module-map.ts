/**
 * Module map generated from the code graph. The hand-written map went stale within weeks and the
 * freshness check then flagged it on every session; this one is rewritten with each graph build, so
 * it describes the code as it is. Each line gives a module's purpose (the first sentence of its
 * leading doc comment), how many modules import it, the tests that import it and its main exports.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DependencyGraph } from "../graph/schema.js";

export const MODULE_MAP_DOCUMENT = ".graphward/context/module-map.md";

const MAX_PURPOSE = 120;
/** Beyond this the map is too long to read and too slow to rebuild per edit; the most-imported modules are listed. */
export const MAX_MAPPED_MODULES = 1500;

/** First sentence of the comment that opens a source file, or undefined when there is none. */
export function leadingPurpose(source: string): string | undefined {
  const lines = source.replace(/^﻿/, "").split(/\r?\n/);
  let i = 0;
  while (i < lines.length && (/^\s*$/.test(lines[i]) || /^#!/.test(lines[i]) || /^\s*["']use strict["'];?\s*$/.test(lines[i]))) i++;
  const first = lines[i]?.trim() ?? "";
  const text: string[] = [];
  if (first.startsWith("/*")) {
    for (; i < lines.length; i++) {
      const done = lines[i].includes("*/");
      text.push(lines[i].replace(/^\s*\/\*\*?/, "").replace(/\*\/.*$/, "").replace(/^\s*\*\s?/, ""));
      if (done) break;
    }
  } else if (first.startsWith("//") || (first.startsWith("#") && !first.startsWith("#!"))) {
    const marker = first.startsWith("//") ? "//" : "#";
    for (; i < lines.length && lines[i].trim().startsWith(marker); i++) text.push(lines[i].trim().slice(marker.length));
  } else if (/^("""|''')/.test(first)) {
    const quote = first.slice(0, 3);
    const rest = first.slice(3);
    if (rest.includes(quote)) text.push(rest.slice(0, rest.indexOf(quote)));
    else {
      text.push(rest);
      for (i++; i < lines.length; i++) {
        const end = lines[i].indexOf(quote);
        text.push(end < 0 ? lines[i] : lines[i].slice(0, end));
        if (end >= 0) break;
      }
    }
  } else {
    return undefined;
  }
  const prose = text.join(" ").replace(/\{@link\s+([^}]+)\}/g, "$1").replace(/\s+/g, " ").trim();
  // Licence banners and lint pragmas say nothing about the module.
  if (!prose || /copyright|licen[cs]e|eslint|@ts-|prettier-ignore|biome-ignore/i.test(prose)) return undefined;
  const sentence = prose.match(/^(.+?[.!?])(?:\s|$)/)?.[1] ?? prose;
  return sentence.length > MAX_PURPOSE ? `${sentence.slice(0, MAX_PURPOSE - 1).trimEnd()}…` : sentence;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export async function renderModuleMap(root: string, graph: DependencyGraph, derivedFrom: string): Promise<string> {
  const allModules = graph.nodes.filter(node => node.kind === "module" && node.path && node.metadata.isTest !== true);
  const tests = new Set(graph.nodes.filter(node => node.kind === "module" && node.metadata.isTest === true).map(node => node.id));
  const paths = new Map(graph.nodes.filter(node => node.path).map(node => [node.id, node.path as string]));
  const importers = new Map<string, number>();
  const testers = new Map<string, string[]>();
  const exports = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.relation === "imports" || edge.relation === "imports-type") {
      if (tests.has(edge.from)) testers.set(edge.to, [...testers.get(edge.to) ?? [], paths.get(edge.from) ?? edge.from]);
      else importers.set(edge.to, (importers.get(edge.to) ?? 0) + 1);
    }
  }
  for (const node of graph.nodes) {
    if (node.kind !== "symbol" || node.metadata.exported !== true) continue;
    const owner = `module:${node.id.slice("symbol:".length).split("#")[0]}`;
    exports.set(owner, [...exports.get(owner) ?? [], node.label]);
  }

  const modules = allModules.length <= MAX_MAPPED_MODULES ? allModules
    : [...allModules].sort((a, b) => (importers.get(b.id) ?? 0) - (importers.get(a.id) ?? 0) || (a.path as string).localeCompare(b.path as string)).slice(0, MAX_MAPPED_MODULES);
  const purposes = await Promise.all(modules.map(async node => {
    try { return leadingPurpose((await readFile(path.join(root, node.path as string), "utf8")).slice(0, 8000)); } catch { return undefined; }
  }));
  const byDirectory = new Map<string, string[]>();
  modules
    .map((node, index) => ({ node, purpose: purposes[index] }))
    .sort((a, b) => (a.node.path as string).localeCompare(b.node.path as string))
    .forEach(({ node, purpose }) => {
      const file = node.path as string;
      const facts = [plural(importers.get(node.id) ?? 0, "importer")];
      const covering = [...new Set(testers.get(node.id) ?? [])].sort();
      if (covering.length) facts.push(`tests: ${covering.slice(0, 2).map(test => `\`${test}\``).join(", ")}${covering.length > 2 ? ` +${covering.length - 2}` : ""}`);
      const exported = [...new Set(exports.get(node.id) ?? [])];
      if (exported.length) facts.push(`exports ${exported.slice(0, 4).join(", ")}${exported.length > 4 ? ` +${exported.length - 4}` : ""}`);
      const directory = path.posix.dirname(file);
      byDirectory.set(directory, [...byDirectory.get(directory) ?? [], `- \`${path.posix.basename(file)}\`${purpose ? ` — ${purpose}` : ""} (${facts.join("; ")})`]);
    });

  const lines = [
    "# Module Map",
    "",
    "<!-- Generated from the dependency graph with every graph build; do not edit. -->",
    "(evidence: .graphward/graph/dependency-graph.json)",
    derivedFrom,
    "",
    `${allModules.length} source modules${modules.length < allModules.length ? `; the ${modules.length} most imported are listed (use \`find_symbol\` or \`analyze_change_impact\` for the rest)` : ""}. Purpose is the first sentence of each file's leading comment; importers exclude tests.`,
    "",
  ].filter(line => line !== undefined);
  for (const [directory, entries] of [...byDirectory.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`## ${directory}/`, ...entries, "");
  }
  return lines.join("\n");
}
