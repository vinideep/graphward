import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile, rm } from "node:fs/promises";
import { replaceFile } from "../process/replace-file.js";
import path from "node:path";

/**
 * Stat-validated content hashes, reused across calls. Every source snapshot and graph freshness
 * check used to read and hash every file in the project: about 1 s per call at 5k files and 3 s at
 * 20k, paid on every gated edit. Like git's index, a file is re-hashed only when its size, mtime or
 * inode changed, and the racy-timestamp guard re-hashes any file whose mtime falls within the
 * second before the entry was recorded (a same-second rewrite could otherwise keep a stale hash).
 * When in doubt the file is re-hashed, so the cache can only save work, never change a result.
 */
export const FILE_HASH_CACHE = ".graphward/providers/.file-hash-cache.json";
const RACY_WINDOW_MS = 2_000;
const CACHE_SCHEMA = 2;

interface Entry { size: number; mtimeMs: number; ctimeMs: number; ino: number; hash: string; recordedAt: number }
interface CacheFile { schemaVersion: number; entries: Record<string, Entry> }

export interface HashedFile { relative: string; hash: string; size: number; content?: Buffer }

const sha256 = (content: Buffer) => createHash("sha256").update(content).digest("hex");

export class FileHashCache {
  private entries: Record<string, Entry> = {};
  private dirty = false;
  hits = 0;
  misses = 0;
  private constructor(private readonly root: string) {}

  static async load(root: string): Promise<FileHashCache> {
    const cache = new FileHashCache(root);
    try {
      const parsed = JSON.parse(await readFile(path.join(root, FILE_HASH_CACHE), "utf8")) as CacheFile;
      if (parsed?.schemaVersion === CACHE_SCHEMA && parsed.entries && typeof parsed.entries === "object") cache.entries = parsed.entries;
    } catch { /* no cache yet */ }
    return cache;
  }

  /**
   * Hash of `absolute` (keyed by its project-relative path). Returns undefined when the file is
   * unreadable. `maxBytes` skips oversized files using stat alone, without reading them.
   */
  async hash(absolute: string, relative: string, options: { maxBytes?: number } = {}): Promise<HashedFile | { relative: string; skipped: "large"; size: number } | undefined> {
    let info;
    try { info = await stat(absolute); } catch { return undefined; }
    if (options.maxBytes !== undefined && info.size > options.maxBytes) return { relative, skipped: "large", size: info.size };
    const cached = this.entries[relative];
    // ctime too: rewriting content and then restoring mtime (utimes) still changes ctime.
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs && cached.ino === info.ino && Math.max(info.mtimeMs, info.ctimeMs) < cached.recordedAt - RACY_WINDOW_MS) {
      this.hits += 1;
      return { relative, hash: cached.hash, size: cached.size };
    }
    let content: Buffer;
    try { content = await readFile(absolute); } catch { return undefined; }
    this.misses += 1;
    const digest = sha256(content);
    // Record the stat taken before reading; a write during the read changes mtime and misses next time.
    this.entries[relative] = { size: content.byteLength, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, hash: digest, recordedAt: Date.now() };
    this.dirty = true;
    return { relative, hash: digest, size: content.byteLength, content };
  }

  /**
   * Persist if changed. With `seen`, entries this pass did not visit are dropped only when their
   * file no longer exists: callers hash different file sets, and must not evict each other's entries.
   */
  async save(seen?: Set<string>): Promise<void> {
    if (seen) for (const key of Object.keys(this.entries)) if (!seen.has(key) && !existsSync(path.join(this.root, key))) { delete this.entries[key]; this.dirty = true; }
    if (!this.dirty) return;
    const location = path.join(this.root, FILE_HASH_CACHE);
    const temporary = `${location}.${randomUUID()}.tmp`;
    try {
      await mkdir(path.dirname(location), { recursive: true });
      await writeFile(temporary, JSON.stringify({ schemaVersion: CACHE_SCHEMA, entries: this.entries } satisfies CacheFile));
      await replaceFile(temporary, location);
      this.dirty = false;
    } catch { await rm(temporary, { force: true }).catch(() => {}); /* the cache is an optimisation only */ }
  }
}
