import fs from 'node:fs/promises';
import path from 'node:path';
import type { Message } from '../providers/provider.js';
import { createLogger } from '../util/logger.js';
import { relevance, terms } from '../util/terms.js';
import type { ContextEntry } from './compaction.js';

const log = createLogger('archive');

/** Why an entry left (or shrank in) the live context. */
export type ArchiveReason = 'summarized' | 'compressed' | 'trimmed';

export interface ArchivedEntry {
  /** The context entry id; tool-result stubs point at it. */
  id: string;
  role: Message['role'];
  /** Tool name, for tool results and calls. */
  name?: string;
  text: string;
  at: string;
  archivedAt: string;
  reason: ArchiveReason;
}

export interface RecallHit {
  id: string;
  role: Message['role'];
  name?: string;
  at: string;
  snippet: string;
  score: number;
  length: number;
}

/** Huge single entries are kept, but not without limit. */
const MAX_ENTRY_CHARS = 200_000;

/**
 * Everything compaction took out of the live context, kept word for word.
 *
 * Compaction has to forget to stay inside the window, but forgetting should
 * not mean losing: "what did we decide about the cache key?" deserves an
 * exact answer, not a reconstruction from a summary. Entries are appended
 * here as they leave, and the `recall` tool searches them.
 *
 * One JSON-lines file per session, next to the session itself. With session
 * persistence switched off it lives in memory only, for the same privacy
 * reason the session is not written.
 */
export class HistoryArchive {
  private cache: ArchivedEntry[] | null = null;
  /**
   * Records appended while the cache is not loaded. A first search reads the
   * file, and anything archived while that read is in flight might not be in
   * it yet; these are merged in so nothing is missed.
   */
  private unindexed: ArchivedEntry[] = [];
  private writing: Promise<void> = Promise.resolve();

  constructor(private file: string | null) {}

  static fileFor(sessionsDir: string, sessionId: string): string {
    return path.join(sessionsDir, `${sessionId}.archive.jsonl`);
  }

  /** Point at another session's archive (resume, or a fresh session). */
  switchTo(file: string | null): void {
    this.file = file;
    this.cache = null;
    this.unindexed = [];
  }

  /** Record entries leaving the live context. Synchronous for the caller. */
  append(entries: readonly ContextEntry[], reason: ArchiveReason): void {
    const now = new Date().toISOString();
    const records = entries
      .map((entry) => toArchived(entry, reason, now))
      .filter((record): record is ArchivedEntry => record !== null);
    if (records.length === 0) return;

    // Keep the newest copy of an id: a compressed result archived in full
    // must not be replaced by its own stub when it is later summarised.
    if (this.cache) this.cache.push(...records);
    else this.unindexed.push(...records);
    const file = this.file;
    if (!file) {
      if (!this.cache) {
        this.cache = [...this.unindexed];
        this.unindexed = [];
      }
      return;
    }
    const lines = records.map((record) => JSON.stringify(record)).join('\n') + '\n';
    this.writing = this.writing
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.appendFile(file, lines, { encoding: 'utf8', mode: 0o600 });
      })
      .catch((error) => log.warn('could not archive history', { error: String(error) }));
  }

  /** Wait for pending writes; for shutdown and tests. */
  flush(): Promise<void> {
    return this.writing;
  }

  private async all(): Promise<ArchivedEntry[]> {
    if (this.cache) return this.cache;
    await this.writing;
    const byId = new Map<string, ArchivedEntry>();
    if (this.file) {
      let raw = '';
      try {
        raw = await fs.readFile(this.file, 'utf8');
      } catch {
        raw = '';
      }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as ArchivedEntry;
          if (record && typeof record.id === 'string' && typeof record.text === 'string') {
            keepFullest(byId, record);
          }
        } catch {
          // A torn last line after a crash; the rest is still good.
        }
      }
    }
    // Duplicates of what the file already held are folded by id.
    for (const record of this.unindexed) keepFullest(byId, record);
    this.unindexed = [];
    this.cache = [...byId.values()];
    return this.cache;
  }

  async count(): Promise<number> {
    return dedupe(await this.all()).length;
  }

  async search(query: string, limit = 5): Promise<RecallHit[]> {
    const queryTerms = terms(query);
    const phrase = query.trim().toLowerCase();
    const entries = dedupe(await this.all());
    const scored: RecallHit[] = [];
    for (const entry of entries) {
      const lower = entry.text.toLowerCase();
      let score = relevance(queryTerms, `${entry.name ?? ''} ${entry.text}`);
      // An exact phrase match is the strongest signal there is.
      if (phrase.length >= 3 && lower.includes(phrase)) score += 3;
      if (score <= 0) continue;
      scored.push({
        id: entry.id,
        role: entry.role,
        ...(entry.name ? { name: entry.name } : {}),
        at: entry.at,
        snippet: snippetAround(entry.text, phrase, queryTerms),
        score,
        length: entry.text.length,
      });
    }
    // Ties go to the newer entry: later decisions usually supersede earlier ones.
    scored.sort((a, b) => b.score - a.score || b.at.localeCompare(a.at));
    return scored.slice(0, limit);
  }

  async get(id: string): Promise<ArchivedEntry | null> {
    return dedupe(await this.all()).find((entry) => entry.id === id) ?? null;
  }
}

function toArchived(entry: ContextEntry, reason: ArchiveReason, now: string): ArchivedEntry | null {
  // Summaries are Orbit's own words, already rebuilt from what is archived.
  if (entry.synthetic) return null;
  const { message } = entry;
  let text =
    typeof message.content === 'string'
      ? message.content
      : message.content.map((part) => (part.type === 'text' ? part.text : `[image: ${part.name ?? part.mediaType}]`)).join('\n');
  if (message.toolCalls?.length) {
    const calls = message.toolCalls.map((call) => `${call.name}(${JSON.stringify(call.arguments ?? {})})`);
    text = [text, ...calls.map((call) => `CALLED ${call}`)].filter(Boolean).join('\n');
  }
  if (!text.trim()) return null;
  if (text.length > MAX_ENTRY_CHARS) text = `${text.slice(0, MAX_ENTRY_CHARS)}\n…[truncated in archive]`;
  const name = message.name ?? message.toolCalls?.map((call) => call.name).join(', ');
  return {
    id: entry.id,
    role: message.role,
    ...(name ? { name } : {}),
    text,
    at: entry.timestamp,
    archivedAt: now,
    reason,
  };
}

/** Compressed results are archived in full first; never let a stub replace that. */
function keepFullest(byId: Map<string, ArchivedEntry>, record: ArchivedEntry): void {
  const existing = byId.get(record.id);
  if (!existing || record.text.length > existing.text.length) byId.set(record.id, record);
}

function dedupe(entries: ArchivedEntry[]): ArchivedEntry[] {
  const byId = new Map<string, ArchivedEntry>();
  for (const entry of entries) keepFullest(byId, entry);
  return [...byId.values()];
}

function snippetAround(text: string, phrase: string, queryTerms: string[], width = 320): string {
  const lower = text.toLowerCase();
  let at = phrase.length >= 3 ? lower.indexOf(phrase) : -1;
  if (at === -1) {
    for (const term of queryTerms) {
      at = lower.indexOf(term);
      if (at !== -1) break;
    }
  }
  if (at === -1) at = 0;
  const start = Math.max(0, at - Math.floor(width / 3));
  const end = Math.min(text.length, start + width);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}
