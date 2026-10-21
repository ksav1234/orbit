import { z } from 'zod';
import { HistoryArchive } from '../context/archive.js';
import { estimateTokens } from '../context/tokenizer.js';
import { defineTool, toolError, toolOk, type Tool } from '../tools/registry.js';
import { clampChars, pluralize } from '../util/format.js';

export type PinSource = 'user' | 'auto' | 'model';

export interface Pin {
  text: string;
  at: string;
  /** Pinned with /pin, picked up from something you said, or by the model. */
  source: PinSource;
}

const MAX_PINS = 30;
const MAX_PIN_TEXT = 400;

/**
 * Standing instructions for this session, kept out of the conversation.
 *
 * Compaction can summarise anything in the message list, and even with the
 * verbatim-instruction pass a rule said once at the start of a long session
 * eventually falls out of the budget. These live in the system prompt, which
 * compaction never touches, and are saved with the session — so "never touch
 * the generated files" holds on turn 300 exactly as it did on turn 3.
 *
 * Session-scoped on purpose. Workspace-wide rules that should outlive the
 * session are lessons; these are "for this piece of work".
 */
export class PinnedInstructions {
  private pins: Pin[] = [];
  private listeners = new Set<() => void>();

  list(): readonly Pin[] {
    return this.pins;
  }

  get count(): number {
    return this.pins.length;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  /** Returns the pin, or a reason it was not added. */
  add(text: string, source: PinSource): { pin: Pin } | { refused: string } {
    const trimmed = text.trim().replace(/\s+/g, ' ');
    if (trimmed.length < 4) return { refused: 'too short to be an instruction' };
    const clipped = trimmed.length > MAX_PIN_TEXT ? `${trimmed.slice(0, MAX_PIN_TEXT)}…` : trimmed;
    const key = clipped.toLowerCase();
    const existing = this.pins.find((pin) => pin.text.toLowerCase() === key);
    if (existing) return { pin: existing };
    if (this.pins.length >= MAX_PINS) {
      // The model may not crowd out what the user pinned; the user may evict
      // the oldest automatic pin.
      const evictable = this.pins.findIndex((pin) => pin.source !== 'user');
      if (source === 'model' || evictable === -1) {
        return { refused: `already ${MAX_PINS} pinned instructions; unpin one first` };
      }
      this.pins.splice(evictable, 1);
    }
    const pin: Pin = { text: clipped, at: new Date().toISOString(), source };
    this.pins.push(pin);
    this.changed();
    return { pin };
  }

  /** 1-based, as `/pins` lists them. */
  remove(position: number): Pin | null {
    const index = position - 1;
    if (!Number.isInteger(index) || index < 0 || index >= this.pins.length) return null;
    const [removed] = this.pins.splice(index, 1);
    this.changed();
    return removed ?? null;
  }

  clear(): number {
    const count = this.pins.length;
    this.pins = [];
    if (count > 0) this.changed();
    return count;
  }

  /** Replace the list, e.g. when a session is resumed. Does not notify. */
  restore(pins: readonly Pin[] | undefined): void {
    this.pins = (pins ?? [])
      .filter((pin) => pin && typeof pin.text === 'string' && pin.text.trim())
      .slice(-MAX_PINS)
      .map((pin) => ({ text: pin.text, at: pin.at ?? new Date().toISOString(), source: pin.source ?? 'user' }));
  }

  /**
   * The system-prompt section. Newest kept when over budget, since a later
   * instruction usually refines an earlier one — but the user's own pins are
   * kept ahead of automatic ones.
   */
  render(maxTokens = 800): string {
    if (this.pins.length === 0) return '';
    const indexed = this.pins.map((pin, index) => ({ pin, index }));
    const groups = [
      indexed.filter(({ pin }) => pin.source === 'user'),
      indexed.filter(({ pin }) => pin.source !== 'user'),
    ];
    const chosen: Array<{ pin: Pin; index: number }> = [];
    let used = 0;
    // The user's own pins claim the budget first; within a group, newest first.
    for (const group of groups) {
      for (let i = group.length - 1; i >= 0; i--) {
        const item = group[i]!;
        const cost = estimateTokens(item.pin.text) + 3;
        if (used + cost > maxTokens) continue;
        chosen.push(item);
        used += cost;
      }
    }
    if (chosen.length === 0) return '';
    chosen.sort((a, b) => a.index - b.index);
    const dropped = this.pins.length - chosen.length;
    return [
      'Standing instructions for this session',
      '',
      'The user asked for these to hold for the rest of this session. They stay',
      'in force through any amount of conversation, summarising or compaction,',
      'until the user changes them. If a request conflicts with one, say so',
      'rather than silently breaking it.',
      '',
      ...chosen.map(({ pin }) => `- ${pin.text}`),
      ...(dropped > 0 ? ['', `(${dropped} older pin(s) omitted for space.)`] : []),
    ].join('\n');
  }
}

/**
 * The per-session memory shared between the agent and its memory tools. The
 * tools are registered before the agent exists, so they hold this rather than
 * the agent; the agent points it at the right session as sessions change.
 */
export class SessionMemory {
  readonly archive = new HistoryArchive(null);
  readonly pins = new PinnedInstructions();
}

const recallSchema = z.object({
  query: z
    .string()
    .optional()
    .describe('Words or an exact phrase to search the archived conversation for.'),
  id: z
    .string()
    .optional()
    .describe('Read one archived entry in full, by the id a search result or a shortened tool result gave.'),
  limit: z.number().int().min(1).max(20).optional().describe('Maximum search results (default 5).'),
});

const pinSchema = z.object({
  instruction: z
    .string()
    .min(4)
    .describe('The instruction, in the user\'s words as closely as possible.'),
});

export function createMemoryTools(memory: SessionMemory): Tool[] {
  const recall = defineTool({
    name: 'recall',
    description:
      'Search the earlier part of this conversation that was removed or shortened to save context: past messages, tool calls and full tool output. Use it when the summary is not specific enough — an exact error, a decision, a file\'s earlier contents. Search with `query`, then read one result in full with `id`.',
    parameters: recallSchema,
    readOnly: true,
    async execute(args, context) {
      if (args.id) {
        const entry = await memory.archive.get(args.id);
        if (!entry) return toolError(`No archived entry with id ${args.id}.`);
        const clamped = clampChars(entry.text, context.config.maxFileReadChars);
        const label = entry.name ? `${entry.role} · ${entry.name}` : entry.role;
        return toolOk(`[Archived ${label}, ${entry.at}]\n${clamped.text}`, {
          kind: 'text',
          summary: `archived ${label} (${entry.text.length} chars)`,
          lines: clamped.text.split('\n').slice(0, 8),
        });
      }
      if (!args.query?.trim()) return toolError('Give a query to search for, or an id to read.');

      const hits = await memory.archive.search(args.query, args.limit ?? 5);
      if (hits.length === 0) {
        const total = await memory.archive.count();
        return toolOk(
          total === 0
            ? 'Nothing has been archived in this session yet: everything said so far is still in context.'
            : `No archived entry matches "${args.query}". ${pluralize(total, 'entry', 'entries')} searched.`,
          { kind: 'status', summary: `no matches for "${args.query}"` },
        );
      }
      const body = hits.map((hit) => {
        const label = hit.name ? `${hit.role} · ${hit.name}` : hit.role;
        return `id ${hit.id} — ${label}, ${hit.at} (${hit.length} chars)\n  ${hit.snippet}`;
      });
      return toolOk(
        [`${pluralize(hits.length, 'match', 'matches')} for "${args.query}":`, '', ...body].join('\n'),
        {
          kind: 'text',
          summary: `${pluralize(hits.length, 'match', 'matches')} for "${args.query}"`,
          lines: hits.map((hit) => `${hit.id}  ${hit.snippet.slice(0, 80)}`),
        },
      );
    },
  });

  const pin = defineTool({
    name: 'pin_instruction',
    description:
      'Pin a standing instruction the user gave for the rest of this session ("always run the linter before committing", "don\'t touch the migrations folder"), so it survives compaction. Only for constraints the user actually stated, never for your own plans or guesses.',
    parameters: pinSchema,
    readOnly: true,
    async execute(args) {
      const result = memory.pins.add(args.instruction, 'model');
      if ('refused' in result) return toolError(`Not pinned: ${result.refused}.`);
      return toolOk(`Pinned for the rest of the session: ${result.pin.text}`, {
        kind: 'status',
        summary: `pinned: ${result.pin.text}`,
      });
    },
  });

  return [recall, pin];
}
