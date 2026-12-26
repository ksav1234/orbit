import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';

export type FreshnessVerdict = 'ok' | 'never-read' | 'stale';

export interface FreshnessCheck {
  verdict: FreshnessVerdict;
  /** When the agent last read the file, if it did. */
  readAt?: number;
  /** Modification time recorded at that read. */
  knownMtimeMs?: number;
  currentMtimeMs?: number;
}

/**
 * Remembers what the agent has read and how fresh that read is.
 *
 * Without this, an agent that read a file at the start of a long turn can
 * overwrite edits the user made in their editor in the meantime — silently,
 * because `edit_file` only checks that its `old_string` still matches.
 */
interface ReadRecord {
  mtimeMs: number;
  at: number;
  size: number;
  digest?: string;
}

function digest(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export class FileReadTracker {
  private readonly reads = new Map<string, ReadRecord>();

  noteRead(absolutePath: string, mtimeMs: number, size = 0, content?: string | Buffer): void {
    this.reads.set(key(absolutePath), { mtimeMs, at: Date.now(), size, digest: content === undefined ? undefined : digest(content) });
  }

  /** Record a write Orbit performed, so its own change does not look stale. */
  noteWrite(absolutePath: string, mtimeMs: number, size = 0, content?: string | Buffer): void {
    this.noteRead(absolutePath, mtimeMs, size, content);
  }

  forget(absolutePath: string): void {
    this.reads.delete(key(absolutePath));
  }

  /** Remove and return what is known about a path, to re-file it elsewhere. */
  take(absolutePath: string): ReadRecord | undefined {
    const k = key(absolutePath);
    const record = this.reads.get(k);
    this.reads.delete(k);
    return record;
  }

  /**
   * A file moved: what was known about the source now describes the
   * destination (a rename keeps the mtime), and whatever was known about a
   * file it replaced no longer applies.
   */
  moved(record: ReadRecord | undefined, destination: string): void {
    if (record) this.reads.set(key(destination), record);
    else this.reads.delete(key(destination));
  }

  hasRead(absolutePath: string): boolean {
    return this.reads.has(key(absolutePath));
  }

  /**
   * Compare the file on disk with what the agent last saw. A file that does
   * not exist is never stale — creating it is not a conflict.
   */
  async check(absolutePath: string): Promise<FreshnessCheck> {
    const known = this.reads.get(key(absolutePath));

    let currentMtimeMs: number | undefined;
    let currentSize: number | undefined;
    try {
      const stat = await fs.stat(absolutePath);
      currentMtimeMs = stat.mtimeMs;
      currentSize = stat.size;
    } catch {
      return { verdict: known ? 'ok' : 'never-read' };
    }

    if (!known) return { verdict: 'never-read', currentMtimeMs };

    // Filesystems differ in mtime resolution; a millisecond of slack avoids
    // false positives without missing a real external edit.
    const mtimeChanged = Math.abs(currentMtimeMs - known.mtimeMs) > 1;

    // Size is checked as well because mtime granularity is coarse on some
    // filesystems — HFS+ stores whole seconds — so an edit made moments after
    // the read can leave mtime looking unchanged.
    const sizeChanged = currentSize !== known.size;

    const contentsChanged = !mtimeChanged && !sizeChanged && known.digest !== undefined &&
      digest(await fs.readFile(absolutePath)) !== known.digest;
    return {
      verdict: mtimeChanged || sizeChanged || contentsChanged ? 'stale' : 'ok',
      readAt: known.at,
      knownMtimeMs: known.mtimeMs,
      currentMtimeMs,
    };
  }

  clear(): void {
    this.reads.clear();
  }

  get size(): number {
    return this.reads.size;
  }
}

/**
 * One key per file, however it was named.
 *
 * The native realpath resolves symlinks and, on case-insensitive filesystems
 * (Windows, default macOS), returns the name's real casing — so `Foo.ts` and
 * `foo.ts`, or a link and its target, cannot dodge the stale-write check by
 * being spelled differently. A path that does not exist yet is keyed on its
 * resolved parent.
 */
function key(absolutePath: string): string {
  const resolved = realOrParent(path.resolve(absolutePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realOrParent(absolutePath: string): string {
  try {
    return realpathSync.native(absolutePath);
  } catch {
    try {
      return path.join(realpathSync.native(path.dirname(absolutePath)), path.basename(absolutePath));
    } catch {
      return absolutePath;
    }
  }
}

export function staleWriteMessage(relativePath: string): string {
  return [
    `${relativePath} changed on disk after you read it.`,
    'Someone (probably the user, in their editor) edited it since. Read the file again and re-apply your change to the current contents — do not overwrite it blind.',
  ].join(' ');
}
