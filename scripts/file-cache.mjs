// Results the page polls for every few seconds, kept while the files they were computed from are unchanged on disk.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// File times come from a clock that ticks coarsely (about 16 ms on Windows, 2 s on FAT), so a file written this recently
// could be written again without its time or size changing. A result read from such a file is not kept.
const SETTLED_MS = 3000;

/** The files directly inside a folder: a search's snapshot, decisions and exports all live there. */
export function folderFiles(dir) {
  try { return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(dir, entry.name)).sort(); }
  catch { return []; }
}

export class FileCache {
  constructor(limit = 500) {
    this.entries = new Map();
    this.limit = limit;
  }
  /**
   * compute()'s earlier result while every file in `paths` has the same size, modification time and file id (or is still
   * missing) as then; otherwise compute() again. Callers must not change the value they get back.
   */
  get(key, paths, compute) {
    const startedAt = Date.now();
    let newest = 0;
    const signature = paths.map(path => {
      try {
        const stat = statSync(path);
        newest = Math.max(newest, stat.mtimeMs);
        return `${path}:${stat.size}:${stat.mtimeMs}:${stat.ino}`;
      } catch { return `${path}:-`; }
    }).join("|");
    const hit = this.entries.get(key);
    if (hit?.signature === signature) return hit.value;
    const value = compute();
    this.entries.delete(key);
    if (newest < startedAt - SETTLED_MS) {
      this.entries.set(key, { signature, value });
      if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value);
    }
    return value;
  }
}
