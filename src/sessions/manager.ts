import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orbitPaths, ensureOrbitHome, tildify } from '../util/paths.js';
import { writeFileAtomic } from '../config/manager.js';
import { sessionId as makeSessionId, slugify } from '../util/id.js';
import { createLogger } from '../util/logger.js';
import type { ContextEntry } from '../context/manager.js';
import type { Usage } from '../providers/provider.js';
import type { Pin } from '../agent/memory.js';
import { HistoryArchive } from '../context/archive.js';

const log = createLogger('sessions');

export interface ToolHistoryEntry {
  name: string;
  at: string;
  ok: boolean;
  summary: string;
}

export interface SessionRecord {
  version: 1;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  workspace: string;
  /** Provider identity only — credentials are never written to a session. */
  provider: { id: string; label: string; model: string };
  entries: ContextEntry[];
  toolHistory: ToolHistoryEntry[];
  usage: Usage;
  messageCount: number;
  /** Standing instructions pinned for this session. */
  pinned?: Pin[];
  plan?: import('../agent/planner.js').PlanStep[];
  progress?: { request: string; reason: string; changedFiles: string[]; verification?: string; checkpoint?: number };
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: string;
  workspace: string;
  model: string;
  provider: string;
  messageCount: number;
  file: string;
}

const RecordSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  workspace: z.string(),
  provider: z.object({ id: z.string(), label: z.string(), model: z.string() }),
  entries: z.array(z.any()),
  toolHistory: z.array(z.any()).default([]),
  usage: z
    .object({
      promptTokens: z.number().default(0),
      completionTokens: z.number().default(0),
      totalTokens: z.number().default(0),
    })
    .default({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
  messageCount: z.number().default(0),
  plan: z.array(z.object({ title: z.string(), status: z.enum(['pending', 'active', 'done', 'skipped']) })).optional(),
  progress: z.object({
    request: z.string(), reason: z.string(), changedFiles: z.array(z.string()),
    verification: z.string().optional(), checkpoint: z.number().optional(),
  }).optional(),
  pinned: z
    .array(
      z.object({
        text: z.string(),
        at: z.string().default(''),
        source: z.enum(['user', 'auto', 'model']).default('user'),
      }),
    )
    .default([]),
});

export class SessionManager {
  private readonly dir = orbitPaths.sessions;

  async list(options: { workspace?: string; limit?: number } = {}): Promise<SessionSummary[]> {
    await ensureOrbitHome();
    let files: string[];
    try {
      files = (await fs.readdir(this.dir)).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }

    const summaries: SessionSummary[] = [];
    for (const file of files) {
      const full = path.join(this.dir, file);
      const record = await this.readRecord(full);
      if (!record) continue;
      if (options.workspace && path.resolve(record.workspace) !== path.resolve(options.workspace)) {
        continue;
      }
      summaries.push({
        id: record.id,
        title: record.title,
        updatedAt: record.updatedAt,
        workspace: record.workspace,
        model: record.provider.model,
        provider: record.provider.label,
        messageCount: record.messageCount || record.entries.length,
        file: full,
      });
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return options.limit ? summaries.slice(0, options.limit) : summaries;
  }

  private async readRecord(file: string): Promise<SessionRecord | null> {
    try {
      const parsed = RecordSchema.safeParse(JSON.parse(await fs.readFile(file, 'utf8')));
      if (!parsed.success) {
        log.warn('ignoring malformed session file', { file: path.basename(file) });
        return null;
      }
      return parsed.data as SessionRecord;
    } catch {
      return null;
    }
  }

  /** Accepts a full id, a filename, or a unique prefix. */
  async load(idOrPrefix: string): Promise<SessionRecord | null> {
    const id = idOrPrefix.replace(/\.json$/, '');
    // Only a plain id may become a path; "../x" must not read outside the store.
    if (isSafeId(id)) {
      const record = await this.readRecord(path.join(this.dir, `${id}.json`));
      if (record) return record;
    }

    const summaries = await this.list();
    const matches = summaries.filter((s) => s.id.startsWith(idOrPrefix) || s.title.includes(idOrPrefix));
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      const exact = matches.find((s) => s.id === idOrPrefix);
      if (!exact) {
        // Opening an arbitrary one of several matches would resume the wrong
        // conversation without a word; better to say nothing matched.
        log.warn('ambiguous session id', { idOrPrefix, matches: matches.length });
        return null;
      }
      return this.readRecord(exact.file);
    }
    return this.readRecord(matches[0]!.file);
  }

  async latest(workspace?: string): Promise<SessionRecord | null> {
    const summaries = await this.list(workspace ? { workspace } : {});
    const first = summaries[0];
    return first ? this.readRecord(first.file) : null;
  }

  async save(record: SessionRecord): Promise<string> {
    await ensureOrbitHome();
    if (!isSafeId(record.id)) throw new Error(`Refusing to save a session with an unsafe id: ${record.id}`);
    const file = path.join(this.dir, `${record.id}.json`);
    const serializable: SessionRecord = {
      ...record,
      updatedAt: new Date().toISOString(),
      entries: record.entries.map(stripBinaryContent),
    };
    await writeFileAtomic(file, JSON.stringify(serializable, null, 2) + '\n', 0o600);
    return file;
  }

  /** Where a session's compacted-away history is kept. */
  archiveFile(id: string): string {
    return HistoryArchive.fileFor(this.dir, id);
  }

  private async removeArchive(id: string): Promise<void> {
    if (!isSafeId(id)) return;
    await fs.rm(this.archiveFile(id), { force: true }).catch(() => {});
  }

  async delete(id: string): Promise<boolean> {
    if (!isSafeId(id)) return false;
    const file = path.join(this.dir, `${id}.json`);
    try {
      await fs.unlink(file);
      await this.removeArchive(id);
      return true;
    } catch {
      return false;
    }
  }

  async deleteAll(): Promise<number> {
    const summaries = await this.list();
    let removed = 0;
    for (const summary of summaries) {
      try {
        await fs.unlink(summary.file);
        await this.removeArchive(summary.id);
        removed++;
      } catch {
        // Ignore files that vanished between listing and deletion.
      }
    }
    return removed;
  }

  /** Keep the newest `maxStored` sessions and drop the rest. */
  async prune(maxStored: number): Promise<number> {
    const summaries = await this.list();
    const excess = summaries.slice(maxStored);
    for (const session of excess) {
      try {
        await fs.unlink(session.file);
        await this.removeArchive(session.id);
      } catch {
        // Best effort.
      }
    }
    return excess.length;
  }
}

/**
 * Base64 image payloads would bloat session files by megabytes; keep a
 * human-readable placeholder instead.
 */
function stripBinaryContent(entry: ContextEntry): ContextEntry {
  const { message } = entry;
  if (!Array.isArray(message.content)) return entry;
  const content = message.content.map((part) =>
    part.type === 'image'
      ? { type: 'text' as const, text: `[image not stored in session: ${part.name ?? part.mediaType}]` }
      : part,
  );
  return { ...entry, message: { ...message, content } };
}

export function newSessionRecord(input: {
  workspace: string;
  provider: { id: string; label: string; model: string };
  title?: string;
}): SessionRecord {
  const now = new Date().toISOString();
  const title = input.title ?? path.basename(input.workspace);
  return {
    version: 1,
    id: makeSessionId(title),
    title,
    createdAt: now,
    updatedAt: now,
    workspace: input.workspace,
    provider: input.provider,
    entries: [],
    toolHistory: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    messageCount: 0,
  };
}

/** Derive a readable title from the first user message. */
export function titleFromPrompt(prompt: string, fallback: string): string {
  const slug = slugify(prompt, 5).replace(/-/g, ' ');
  return slug || fallback;
}

export function describeSession(summary: SessionSummary): string {
  return `${summary.id}  ${summary.model}  ${tildify(summary.workspace)}  ${summary.messageCount} messages`;
}

/** Ids become file names, so only plain names are accepted. */
function isSafeId(id: string): boolean {
  return /^[\w.-]+$/.test(id) && !id.includes('..');
}
