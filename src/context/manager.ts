import type { ContentPart, Message, ToolCall, ToolDefinition } from '../providers/provider.js';
import { shortId } from '../util/id.js';
import { createLogger } from '../util/logger.js';
import { clampChars } from '../util/format.js';
import {
  compressToolResults,
  summarizeOlderTurns,
  type ContextEntry,
  type Summarizer,
} from './compaction.js';
import { computeBudget, estimateMessageTokens, type Budget } from './tokenizer.js';
import type { ArchiveReason } from './archive.js';

/** Where entries go when compaction takes them out of the live context. */
export interface ContextArchiver {
  append(entries: readonly ContextEntry[], reason: ArchiveReason): void;
}

const log = createLogger('context');

export interface ContextManagerOptions {
  contextWindow: number;
  /** Budget for user instructions preserved verbatim through compaction. */
  instructionTokens?: number;
  /** Tokens held back for the model's reply. */
  responseReserve?: number;
  /** Fraction of the window that triggers compaction. */
  compactThreshold?: number;
  systemPrompt?: string;
}

export type CompactionEvent =
  | { type: 'started'; ratio: number }
  | { type: 'compressed-tools'; count: number; savedTokens: number }
  | { type: 'summarized'; removed: number; savedTokens: number }
  | { type: 'finished'; before: number; after: number };

export interface CompactOptions {
  /** Budget for carrying user instructions through verbatim. */
  instructionTokens?: number;
  tools: ToolDefinition[];
  summarizer?: Summarizer;
  signal?: AbortSignal;
  onEvent?: (event: CompactionEvent) => void;
  /** Compact even if the threshold has not been reached. */
  force?: boolean;
}

/**
 * Owns the conversation and keeps it inside the model's context window.
 * The agent loop asks for messages; this class decides what fits.
 */
export class ContextManager {
  private entryList: ContextEntry[] = [];
  private systemPrompt: string;
  private window: number;
  private reserve: number;
  private threshold: number;
  /**
   * The reserve the session was configured with. Kept separate from the
   * effective reserve so switching to a small model and back restores it,
   * rather than leaving a large model permanently squeezed.
   */
  private configuredReserve: number;
  /** How much room to give the user's own words when history is summarised. */
  private readonly instructionTokens: number;
  /** Keeps what compaction removes, so it can still be recalled. */
  private archiver: ContextArchiver | undefined;

  constructor(options: ContextManagerOptions) {
    this.window = options.contextWindow;
    this.configuredReserve =
      options.responseReserve ?? Math.min(8192, Math.floor(options.contextWindow * 0.15));
    this.reserve = this.reserveFor(options.contextWindow);
    this.threshold = options.compactThreshold ?? 0.82;
    this.instructionTokens = options.instructionTokens ?? 1_500;
    this.systemPrompt = options.systemPrompt ?? '';
  }

  /** Never hold back more than a quarter of the window for the reply. */
  private reserveFor(window: number): number {
    return Math.min(this.configuredReserve, Math.floor(window * 0.25));
  }

  setArchiver(archiver: ContextArchiver | undefined): void {
    this.archiver = archiver;
  }

  setSystemPrompt(prompt: string): void {
    this.systemPrompt = prompt;
  }

  getSystemPrompt(): string {
    return this.systemPrompt;
  }

  /**
   * Resize the window, optionally re-basing the reserve.
   *
   * The reserve is passed in when the *window itself* changed shape — a model
   * switch, or detection discovering the real size — because a reserve derived
   * from a 32k window is far too small to hold an answer on a 1M one.
   */
  setContextWindow(window: number, responseReserve?: number): void {
    this.window = window;
    if (responseReserve !== undefined) this.configuredReserve = responseReserve;
    this.reserve = this.reserveFor(window);
  }

  getContextWindow(): number {
    return this.window;
  }

  private push(message: Message, flags: { generated?: boolean } = {}): ContextEntry {
    const entry: ContextEntry = {
      id: shortId(),
      message,
      tokens: estimateMessageTokens(message),
      timestamp: new Date().toISOString(),
      ...(flags.generated ? { generated: true } : {}),
    };
    this.entryList.push(entry);
    return entry;
  }

  addUserMessage(content: string | ContentPart[]): ContextEntry {
    return this.push({ role: 'user', content });
  }

  addAssistantMessage(text: string, toolCalls: ToolCall[] = [], reasoning?: string): ContextEntry {
    const message: Message = { role: 'assistant', content: text };
    if (toolCalls.length > 0) message.toolCalls = toolCalls;
    if (reasoning && toolCalls.length > 0) message.reasoning = reasoning;
    return this.push(message);
  }

  addToolResult(call: ToolCall, content: string): ContextEntry {
    return this.push({
      role: 'tool',
      content,
      toolCallId: call.id,
      name: call.name,
    });
  }

  /**
   * Attach images produced by tools.
   *
   * They cannot ride inside a tool result for most providers, and a user
   * message placed *between* two tool results breaks the call/result pairing
   * those providers require — so this must be called only after every tool
   * result for the batch has been added.
   */
  addAttachments(parts: ContentPart[], note?: string): ContextEntry | null {
    if (parts.length === 0) return null;
    const content: ContentPart[] = note ? [{ type: 'text', text: note }, ...parts] : [...parts];
    // Tool output, not the user's words: compaction must not quote it back
    // as a standing instruction.
    return this.push({ role: 'user', content }, { generated: true });
  }

  /** A note the model should see, e.g. a denied permission or a cancellation. */
  addSystemNote(text: string): ContextEntry {
    // Marked as generated: it travels on the user role because that is the only
    // channel available mid-conversation, but it is not something the user said.
    return this.push({ role: 'user', content: `[Orbit] ${text}` }, { generated: true });
  }

  messages(): Message[] {
    const messages: Message[] = [];
    if (this.systemPrompt) messages.push({ role: 'system', content: this.systemPrompt });
    messages.push(...repairToolPairs(this.entryList.map((entry) => entry.message)));
    return messages;
  }

  /** Conversation without the system prompt, for session persistence. */
  history(): ContextEntry[] {
    return this.entryList;
  }

  /** The raw entries, for persistence and for compaction to reason about. */
  entries(): readonly ContextEntry[] {
    return this.entryList;
  }

  restore(entries: ContextEntry[]): void {
    this.entryList = entries.map((entry) => ({
      ...entry,
      tokens: entry.tokens || estimateMessageTokens(entry.message),
    }));
  }

  clear(): void {
    this.entryList = [];
  }

  get length(): number {
    return this.entryList.length;
  }

  budget(tools: ToolDefinition[] = []): Budget {
    return computeBudget({
      systemPrompt: this.systemPrompt,
      messages: this.entryList.map((entry) => entry.message),
      tools,
      responseReserve: this.reserve,
      contextWindow: this.window,
    });
  }

  needsCompaction(tools: ToolDefinition[] = []): boolean {
    return this.budget(tools).ratio >= this.threshold;
  }

  /**
   * Reduce context usage. Tool results are compressed first because that is
   * lossless for the agent's purposes; only then is history summarized.
   */
  async compact(options: CompactOptions): Promise<Budget> {
    const before = this.budget(options.tools);
    if (!options.force && before.ratio < this.threshold) return before;

    options.onEvent?.({ type: 'started', ratio: before.ratio });
    log.info('compacting context', { ratio: before.ratio, entries: this.entryList.length });

    const compressed = compressToolResults(this.entryList, {
      keepRecent: 6,
      archived: this.archiver !== undefined,
    });
    if (compressed.savedTokens > 0) {
      this.archiver?.append(
        this.entryList.filter((entry, index) => compressed.entries[index] !== entry),
        'compressed',
      );
      this.entryList = compressed.entries;
      options.onEvent?.({
        type: 'compressed-tools',
        count: compressed.compressedCount,
        savedTokens: compressed.savedTokens,
      });
    }

    let current = this.budget(options.tools);
    if (options.force || current.ratio >= this.threshold * 0.95) {
      const summarized = await summarizeOlderTurns(this.entryList, {
        keepRecent: 8,
        summarizer: options.summarizer,
        signal: options.signal,
        instructionTokens: options.instructionTokens ?? this.instructionTokens,
        archived: this.archiver !== undefined,
      });
      if (summarized.summary !== null) {
        const kept = new Set(summarized.entries);
        this.archiver?.append(
          this.entryList.filter((entry) => !kept.has(entry)),
          'summarized',
        );
        this.entryList = summarized.entries;
        options.onEvent?.({
          type: 'summarized',
          removed: summarized.removedCount,
          savedTokens: summarized.savedTokens,
        });
      }
      current = this.budget(options.tools);
    }

    options.onEvent?.({ type: 'finished', before: before.used, after: current.used });
    log.info('compaction complete', { before: before.used, after: current.used });
    return current;
  }

  /**
   * Last-resort trim when a single turn still will not fit — for example a
   * huge tool result pasted into a small window.
   */
  enforceHardLimit(tools: ToolDefinition[] = []): boolean {
    let trimmed = false;
    let guard = 0;

    // Shrink the largest tool results in place first: one oversized result is
    // the usual cause, and dropping the request that asked for it is worse.
    while (this.budget(tools).available <= 0 && guard++ < 100) {
      let largest = -1;
      for (let i = 0; i < this.entryList.length; i++) {
        const entry = this.entryList[i]!;
        if (entry.message.role !== 'tool' || typeof entry.message.content !== 'string') continue;
        if (entry.message.content.length <= 2_000) continue;
        if (largest === -1 || entry.tokens > this.entryList[largest]!.tokens) largest = i;
      }
      if (largest === -1) break;
      const entry = this.entryList[largest]!;
      this.archiver?.append([entry], 'trimmed');
      const content = entry.message.content as string;
      const clamped = clampChars(content, Math.max(2_000, Math.floor(content.length / 4)));
      const message: Message = { ...entry.message, content: clamped.text };
      this.entryList[largest] = {
        ...entry,
        message,
        tokens: estimateMessageTokens(message),
        compressed: true,
      };
      trimmed = true;
    }

    // Then drop the oldest entries, keeping any compaction summary at the
    // front. Tool results left without their call are removed by
    // repairToolPairs when messages are built.
    while (this.budget(tools).available <= 0 && this.entryList.length > 2 && guard++ < 200) {
      const first = this.entryList[0]?.synthetic ? 1 : 0;
      if (this.entryList.length - first <= 2) break;
      // Splice outside the optional call: `archiver?.append(splice())` would
      // skip the splice itself when there is no archiver.
      const dropped = this.entryList.splice(first, 1);
      while (this.entryList[first]?.message.role === 'tool') dropped.push(...this.entryList.splice(first, 1));
      this.archiver?.append(dropped, 'trimmed');
      trimmed = true;
    }
    if (trimmed) log.warn('hard context limit reached; oldest messages dropped');
    return trimmed;
  }
}

/**
 * Providers reject a tool call with no result, and a result with no call.
 * A cancelled turn, a crash mid-batch or a hard trim can leave either behind,
 * and once persisted that history would fail every request of the session.
 * Repair it on the way out rather than trusting every writer to be perfect.
 */
export function repairToolPairs(messages: Message[]): Message[] {
  const out: Message[] = [];
  let open: ToolCall[] = [];
  let answered = new Set<string>();

  const closeOpen = () => {
    for (const call of open) {
      if (answered.has(call.id)) continue;
      out.push({
        role: 'tool',
        toolCallId: call.id,
        name: call.name,
        content: 'Not run: the turn was interrupted before this tool call executed.',
      });
    }
    open = [];
    answered = new Set();
  };

  for (const message of messages) {
    if (message.role === 'tool') {
      const known = open.some((call) => call.id === message.toolCallId);
      if (!known || answered.has(message.toolCallId ?? '')) continue; // orphan or duplicate
      answered.add(message.toolCallId ?? '');
      out.push(message);
      continue;
    }
    closeOpen();
    out.push(message);
    if (message.role === 'assistant' && message.toolCalls?.length) open = [...message.toolCalls];
  }
  closeOpen();
  return out;
}

export type { ContextEntry } from './compaction.js';
export type { Budget } from './tokenizer.js';
