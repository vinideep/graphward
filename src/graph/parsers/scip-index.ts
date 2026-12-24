/**
 * Call edges from a SCIP index (TKT-037). The native graph finds calls by name: in Python and the
 * languages without a compiler pass, `obj.method()` resolves only when the method name is unique,
 * and Java, Rust and Go get no call edges at all. A SCIP indexer (scip-python, scip-typescript,
 * scip-java, rust-analyzer, scip-go) resolves every reference with the language's own type
 * information. When one has written `index.scip` (repository root or `.graphward/scip/*.scip`),
 * graph builds read it and add one `calls` edge per caller/callee pair, with every reference
 * site as evidence. Documents whose source changed after the index was written are skipped, so a
 * stale index never adds edges with wrong lines. GraphWard does not run the indexers.
 *
 * The index is protobuf; the few fields needed are decoded here rather than adding a dependency.
 */
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { DependencyGraph, GraphEdge, GraphNode } from "../schema.js";

export interface ScipOccurrenceLite { range: number[]; symbol: string; roles: number; enclosing?: number[] }
export interface ScipDocumentLite { path: string; language: string; occurrences: ScipOccurrenceLite[] }
export interface ScipIndexLite { tool: string; documents: ScipDocumentLite[] }

const ROLE_DEFINITION = 0x1;
const ROLE_IMPORT = 0x2;

class Reader {
  pos: number;
  constructor(readonly buf: Uint8Array, start = 0, readonly end = buf.length) { this.pos = start; }
  done() { return this.pos >= this.end; }
  varint(): number {
    let result = 0, shift = 0, byte: number;
    do {
      if (this.pos >= this.end) throw new Error("SCIP index: truncated varint");
      byte = this.buf[this.pos++];
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return result;
  }
  /** int32 as a varint: negative values arrive as 64-bit two's complement. Not used for lines. */
  int32() { const value = this.varint(); return value >= 2 ** 31 ? value - 2 ** 64 : value; }
  sub(): Reader {
    const length = this.varint();
    const reader = new Reader(this.buf, this.pos, this.pos + length);
    this.pos += length;
    if (this.pos > this.end) throw new Error("SCIP index: truncated field");
    return reader;
  }
  string() { const reader = this.sub(); return Buffer.from(this.buf.buffer, this.buf.byteOffset + reader.pos, reader.end - reader.pos).toString("utf8"); }
  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.sub();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`SCIP index: unsupported wire type ${wire}`);
  }
  /** Calls `visit` for each field; a field the visitor does not read (returns false) is skipped. */
  fields(visit: (field: number, wire: number) => boolean) {
    while (!this.done()) {
      const key = this.varint();
      const field = Math.floor(key / 8), wire = key & 7;
      if (!visit(field, wire)) this.skip(wire);
    }
  }
}

function int32s(reader: Reader, wire: number, into: number[]) {
  if (wire === 2) { const packed = reader.sub(); while (!packed.done()) into.push(packed.int32()); }
  else into.push(reader.int32());
}

function decodeOccurrence(reader: Reader): ScipOccurrenceLite {
  const occurrence: ScipOccurrenceLite = { range: [], symbol: "", roles: 0 };
  reader.fields((field, wire) => {
    if (field === 1) { int32s(reader, wire, occurrence.range); return true; }
    if (field === 2 && wire === 2) { occurrence.symbol = reader.string(); return true; }
    if (field === 3 && wire === 0) { occurrence.roles = reader.varint(); return true; }
    if (field === 7) { occurrence.enclosing ??= []; int32s(reader, wire, occurrence.enclosing); return true; }
    return false;
  });
  return occurrence;
}

function decodeDocument(reader: Reader): ScipDocumentLite {
  const document: ScipDocumentLite = { path: "", language: "", occurrences: [] };
  reader.fields((field, wire) => {
    if (wire !== 2) return false;
    if (field === 1) { document.path = reader.string(); return true; }
    if (field === 2) { document.occurrences.push(decodeOccurrence(reader.sub())); return true; }
    if (field === 4) { document.language = reader.string(); return true; }
    return false;
  });
  return document;
}

/** Decodes the parts of a SCIP `Index` message that call edges need. Throws on malformed input. */
export function decodeScipIndex(bytes: Uint8Array): ScipIndexLite {
  const index: ScipIndexLite = { tool: "scip", documents: [] };
  const top = new Reader(bytes);
  top.fields((field, wire) => {
    if (wire !== 2) return false;
    if (field === 1) {
      // Metadata { tool_info = 2 { name = 1 } }
      const metadata = top.sub();
      metadata.fields((f, w) => {
        if (f !== 2 || w !== 2) return false;
        const tool = metadata.sub();
        tool.fields((tf, tw) => { if (tf === 1 && tw === 2) { index.tool = tool.string(); return true; } return false; });
        return true;
      });
      return true;
    }
    if (field === 2) { index.documents.push(decodeDocument(top.sub())); return true; }
    return false;
  });
  return index;
}

/**
 * GraphWard's name for a SCIP symbol: its type and member descriptors joined with dots, without
 * the namespace (module path) part, as the native graph names symbols ("Invoice.total").
 * `callable` is true for a method descriptor ("name()."). Local symbols have no name.
 */
export function scipSymbolName(symbol: string): { name: string; callable: boolean } | undefined {
  if (!symbol || symbol.startsWith("local ")) return undefined;
  // Skip scheme, manager, package name and version: four fields, where "  " is an escaped space.
  let pos = 0;
  for (let field = 0; field < 4; field++) {
    while (pos < symbol.length) {
      if (symbol[pos] === " ") { if (symbol[pos + 1] === " ") { pos += 2; continue; } break; }
      pos++;
    }
    if (pos >= symbol.length) return undefined;
    pos++;
  }
  const parts: string[] = [];
  let callable = false;
  const readName = (): string | undefined => {
    if (symbol[pos] === "`") {
      let name = "";
      pos++;
      while (pos < symbol.length) {
        if (symbol[pos] === "`") { if (symbol[pos + 1] === "`") { name += "`"; pos += 2; continue; } pos++; return name; }
        name += symbol[pos++];
      }
      return undefined;
    }
    const match = /^[\w$+\-]+/.exec(symbol.slice(pos));
    if (!match) return undefined;
    pos += match[0].length;
    return match[0];
  };
  while (pos < symbol.length) {
    if (symbol[pos] === "[" || symbol[pos] === "(") {
      // Type parameter or parameter descriptor: not part of the name.
      const close = symbol[pos] === "[" ? "]" : ")";
      pos++;
      readName();
      if (symbol[pos] !== close) return undefined;
      pos++;
      continue;
    }
    const name = readName();
    if (name === undefined) return undefined;
    const suffix = symbol[pos];
    if (suffix === "/") { pos++; continue; }
    if (suffix === "#" || suffix === "." || suffix === ":" || suffix === "!") { pos++; parts.push(name); callable = false; continue; }
    if (suffix === "(") {
      const close = symbol.indexOf(").", pos);
      if (close < 0) return undefined;
      pos = close + 2;
      parts.push(name);
      callable = true;
      continue;
    }
    return undefined;
  }
  return parts.length ? { name: parts.join("."), callable } : undefined;
}

/** Index files GraphWard reads, newest first. */
export async function findScipIndexes(root: string): Promise<string[]> {
  const found: Array<{ file: string; mtime: number }> = [];
  const consider = async (file: string) => { try { const info = await stat(file); if (info.isFile() && info.size > 0) found.push({ file, mtime: info.mtimeMs }); } catch { /* absent */ } };
  await consider(path.join(root, "index.scip"));
  try { for (const name of await readdir(path.join(root, ".graphward", "scip"))) if (name.endsWith(".scip")) await consider(path.join(root, ".graphward", "scip", name)); } catch { /* none */ }
  return found.sort((a, b) => b.mtime - a.mtime).map(item => item.file);
}

const SOURCE_EXTENSION = /\.(tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs|rb|java|kt)$/i;
const sourceKey = (file: string) => file.replace(/\\/g, "/").replace(SOURCE_EXTENSION, "");

/** [startLine, endLine] (0-based, inclusive) of a definition's body, from the source text when SCIP has no enclosing range. */
function bodyLines(lines: string[], startLine: number, language: string): [number, number] {
  const first = lines[startLine] ?? "";
  if (/python/i.test(language) || /^\s*(?:async\s+)?def\b/.test(first)) {
    const indent = /^\s*/.exec(first)![0].length;
    let end = startLine;
    for (let line = startLine + 1; line < lines.length; line++) {
      const text = lines[line];
      if (!text.trim() || /^\s*#/.test(text)) continue;
      if (/^\s*/.exec(text)![0].length <= indent && !/^\s*[)\]}]/.test(text)) break;
      end = line;
    }
    return [startLine, end];
  }
  // Brace languages: from the first "{" at or after the definition to its match. Strings and
  // comments are not parsed; a brace inside one can end the body early, which loses an edge
  // rather than adding a wrong one.
  let depth = 0, opened = false;
  for (let line = startLine; line < lines.length; line++) {
    for (const char of lines[line]) {
      if (char === "{") { depth++; opened = true; }
      else if (char === "}" && opened && --depth === 0) return [startLine, line];
    }
    if (!opened && line > startLine + 5) break;
  }
  return [startLine, startLine];
}

export interface ScipMergeResult { indexes: string[]; edgesAdded: number; edgesConfirmed: number; nodesAdded: number; documentsSkipped: number }

/**
 * Adds the call edges of the SCIP indexes under `root` to `graph` (in place). An edge the native
 * graph already has gains the SCIP reference sites as evidence; a missing symbol node is added for
 * languages the native graph does not parse. Never throws: an unreadable index is ignored.
 */
export async function mergeScipCallEdges(root: string, graph: DependencyGraph): Promise<ScipMergeResult> {
  const result: ScipMergeResult = { indexes: [], edgesAdded: 0, edgesConfirmed: 0, nodesAdded: 0, documentsSkipped: 0 };
  const files = await findScipIndexes(root);
  if (!files.length) return result;
  const nodeIds = new Set(graph.nodes.map(node => node.id));
  const edgeIndex = new Map<string, GraphEdge>();
  for (const edge of graph.edges) if (edge.relation === "calls") edgeIndex.set(`${edge.from}\u0000${edge.to}`, edge);
  const seenDocuments = new Set<string>();

  for (const file of files) {
    let index: ScipIndexLite;
    let indexTime: number;
    try { index = decodeScipIndex(await readFile(file)); indexTime = (await stat(file)).mtimeMs; } catch { continue; }
    result.indexes.push(path.relative(root, file).replace(/\\/g, "/") || file);

    // Fresh documents only: the source must exist and be no newer than the index.
    const fresh = new Map<string, { document: ScipDocumentLite; lines: string[] }>();
    for (const document of index.documents) {
      const rel = document.path.replace(/\\/g, "/");
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || seenDocuments.has(rel)) continue;
      try {
        const source = path.join(root, rel);
        if ((await stat(source)).mtimeMs > indexTime + 1000) { result.documentsSkipped++; continue; }
        fresh.set(rel, { document, lines: (await readFile(source, "utf8")).split("\n") });
      } catch { result.documentsSkipped++; }
    }
    for (const rel of fresh.keys()) seenDocuments.add(rel);

    // Where each callable symbol is defined, with its body's line span.
    const definitions = new Map<string, { file: string; name: string; line: number; span: [number, number] }>();
    const perFile = new Map<string, Array<{ symbol: string; span: [number, number] }>>();
    for (const [rel, { document, lines }] of fresh) {
      for (const occurrence of document.occurrences) {
        if (!(occurrence.roles & ROLE_DEFINITION) || occurrence.range.length < 3) continue;
        const named = scipSymbolName(occurrence.symbol);
        if (!named?.callable) continue;
        const start = occurrence.range[0];
        const span: [number, number] = occurrence.enclosing && occurrence.enclosing.length >= 3
          ? [occurrence.enclosing[0], occurrence.enclosing.length === 3 ? occurrence.enclosing[0] : occurrence.enclosing[2]]
          : bodyLines(lines, start, document.language);
        definitions.set(occurrence.symbol, { file: rel, name: named.name, line: start + 1, span });
        const list = perFile.get(rel) ?? [];
        list.push({ symbol: occurrence.symbol, span });
        perFile.set(rel, list);
      }
    }

    const ensureNode = (definition: { file: string; name: string; line: number }) => {
      const id = `symbol:${sourceKey(definition.file)}#${definition.name}`;
      if (!nodeIds.has(id)) {
        nodeIds.add(id);
        const node: GraphNode = {
          id, kind: "symbol", label: definition.name, path: sourceKey(definition.file), confidence: "verified",
          metadata: { symbolKind: definition.name.includes(".") ? "method" : "function", line: definition.line, sourcePath: definition.file, exported: !/(^|\.)_/.test(definition.name), extraction: "scip" },
          evidence: [`${definition.file}:${definition.line}`],
        };
        graph.nodes.push(node);
        result.nodesAdded++;
        const moduleId = `module:${sourceKey(definition.file)}`;
        if (nodeIds.has(moduleId)) graph.edges.push({ from: moduleId, to: id, relation: "defines", confidence: "verified", metadata: { extraction: "scip" }, evidence: [`${definition.file}:${definition.line}`] });
      }
      return id;
    };

    for (const [rel, { document }] of fresh) {
      const enclosing = perFile.get(rel) ?? [];
      for (const occurrence of document.occurrences) {
        if (occurrence.roles & (ROLE_DEFINITION | ROLE_IMPORT) || !occurrence.range.length) continue;
        const callee = definitions.get(occurrence.symbol);
        if (!callee) continue;
        const line = occurrence.range[0];
        // The innermost definition whose body holds the reference is the caller.
        let caller: { symbol: string; span: [number, number] } | undefined;
        for (const candidate of enclosing) {
          if (candidate.span[0] > line || candidate.span[1] < line || candidate.symbol === occurrence.symbol && candidate.span[0] === line) continue;
          if (!caller || candidate.span[1] - candidate.span[0] < caller.span[1] - caller.span[0]) caller = candidate;
        }
        if (!caller || caller.symbol === occurrence.symbol) continue;
        const from = ensureNode(definitions.get(caller.symbol)!);
        const to = ensureNode(callee);
        const evidence = `${rel}:${line + 1}`;
        const key = `${from}\u0000${to}`;
        const existing = edgeIndex.get(key);
        if (existing) {
          if (!existing.evidence.includes(evidence)) existing.evidence.push(evidence);
          if (existing.metadata.scip !== index.tool) { existing.metadata = { ...existing.metadata, scip: index.tool }; result.edgesConfirmed++; }
          continue;
        }
        const edge: GraphEdge = { from, to, relation: "calls", confidence: "verified", metadata: { extraction: "scip", scip: index.tool }, evidence: [evidence] };
        graph.edges.push(edge);
        edgeIndex.set(key, edge);
        result.edgesAdded++;
      }
    }
  }
  return result;
}
