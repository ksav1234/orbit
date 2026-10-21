import type { Message } from '../providers/provider.js';
import { estimateMessageTokens, estimateTokens } from './tokenizer.js';
import { clampChars } from '../util/format.js';

export interface ContextEntry {
  id: string;
  message: Message;
  tokens: number;
  /** Entries added by compaction, so they are not compacted again. */
  synthetic?: boolean;
  /**
   * Written by Orbit rather than typed by the user.
   *
   * They use the user role because that is the only channel a mid-conversation
   * note can travel on, but they are not instructions — quoting a stale
   * verification failure back as a standing rule would be both wasteful and
   * misleading.
   */
  generated?: boolean;
  /** Tool results already reduced in size. */
  compressed?: boolean;
  /**
   * On a compaction summary: the user's instructions it carried verbatim, so
   * the next compaction can carry them forward instead of losing them.
   */
  instructions?: string[];
  timestamp: string;
}

export interface CompressionResult {
  entries: ContextEntry[];
  savedTokens: number;
  compressedCount: number;
}

/**
 * First compaction stage: shrink old tool results. Tool output is the bulk of a
 * long agent session and the least valuable to keep verbatim once acted upon.
 */
export function compressToolResults(
  entries: ContextEntry[],
  options: {
    keepRecent?: number;
    maxChars?: number;
    /** The full text is kept in the history archive; say so in the stub. */
    archived?: boolean;
  } = {},
): CompressionResult {
  const keepRecent = options.keepRecent ?? 6;
  const maxChars = options.maxChars ?? 600;

  // Results the model has not yet seen (after the last assistant message)
  // are never shrunk: it would re-run the tools to get them back.
  let lastAssistant = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.message.role === 'assistant') {
      lastAssistant = i;
      break;
    }
  }

  const toolIndices = entries
    .map((entry, index) => ({ entry, index }))
    .filter(
      ({ entry, index }) =>
        entry.message.role === 'tool' && !entry.compressed && index < lastAssistant,
    );

  const compressible = toolIndices.slice(0, Math.max(0, toolIndices.length - keepRecent));
  if (compressible.length === 0) {
    return { entries, savedTokens: 0, compressedCount: 0 };
  }

  const next = [...entries];
  let saved = 0;
  let count = 0;

  for (const { entry, index } of compressible) {
    const content = typeof entry.message.content === 'string' ? entry.message.content : '';
    if (content.length <= maxChars) continue;

    const clamped = clampChars(content, maxChars);
    // Tell the model the rest is recoverable, and how, so it recalls the
    // exact text instead of re-running the tool or guessing.
    const text = options.archived
      ? `${clamped.text}\n[Shortened to save context. Full output archived as id ${entry.id}; use the recall tool with that id to read it.]`
      : clamped.text;
    const replacement: ContextEntry = {
      ...entry,
      message: { ...entry.message, content: text },
      tokens: estimateTokens(text) + 4,
      compressed: true,
    };
    saved += entry.tokens - replacement.tokens;
    next[index] = replacement;
    count += 1;
  }

  return {
    entries: next,
    savedTokens: Math.max(0, saved),
    compressedCount: count,
  };
}

export type Summarizer = (transcript: string, signal?: AbortSignal) => Promise<string>;

export interface SummarizeOptions {
  /** Number of trailing entries kept verbatim. */
  keepRecent?: number;
  summarizer?: Summarizer;
  signal?: AbortSignal;
  /**
   * Budget for user instructions carried through the summary word-for-word.
   * Set to 0 to summarise everything, which is what the agent used to do.
   */
  instructionTokens?: number;
  /** The summarised messages are kept word-for-word in the history archive. */
  archived?: boolean;
}

export interface SummarizeResult {
  entries: ContextEntry[];
  summary: string | null;
  removedCount: number;
  savedTokens: number;
}

/** Text of a message, whatever shape its content takes. */
function messageText(message: Message): string {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * The user's own words, pulled out of the turns about to be summarised.
 *
 * A summariser writes down what *happened*; it does not reliably carry forward
 * what it was *told*. "Never touch the generated files", said once at the start
 * of a long session, is exactly the kind of standing instruction that gets
 * paraphrased into nothing — and the agent then breaks it and looks like it
 * forgot. So the instructions travel verbatim alongside the summary.
 *
 * Newest first within the budget: a later instruction usually supersedes an
 * earlier one, so if something has to be dropped it should be the oldest.
 */
export function preservedInstructions(
  entries: ContextEntry[],
  maxTokens: number,
): { kept: string[]; droppedCount: number } {
  if (maxTokens <= 0) return { kept: [], droppedCount: 0 };

  const candidates = entries.filter(
    (entry) => entry.message.role === 'user' && !entry.synthetic && !entry.generated,
  );

  // Instructions an earlier summary carried forward come first (oldest), so
  // a second compaction does not silently drop what the first one kept.
  const texts = [
    ...entries.flatMap((entry) => (entry.synthetic ? (entry.instructions ?? []) : [])),
    ...candidates.map((entry) => messageText(entry.message).trim()),
  ];

  const kept: string[] = [];
  let used = 0;
  let dropped = 0;

  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i]!;
    if (!text) continue;

    // A single enormous paste is not an instruction worth quoting in full.
    const clipped = text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text;
    const cost = estimateTokens(clipped) + 4;

    if (used + cost > maxTokens) {
      dropped += 1;
      continue;
    }
    kept.unshift(clipped);
    used += cost;
  }

  return { kept, droppedCount: dropped };
}

/**
 * Second compaction stage: fold the older part of the conversation into a
 * written summary. When no model summarizer is available, fall back to a
 * deterministic outline so the agent never silently loses history.
 */
export async function summarizeOlderTurns(
  entries: ContextEntry[],
  options: SummarizeOptions = {},
): Promise<SummarizeResult> {
  const keepRecent = options.keepRecent ?? 8;
  if (entries.length <= keepRecent + 2) {
    return { entries, summary: null, removedCount: 0, savedTokens: 0 };
  }

  const boundary = findSafeBoundary(entries, entries.length - keepRecent);
  if (boundary <= 1) {
    return { entries, summary: null, removedCount: 0, savedTokens: 0 };
  }

  const older = entries.slice(0, boundary);
  const recent = entries.slice(boundary);
  const droppedTokens = older.reduce((sum, entry) => sum + entry.tokens, 0);

  // Folding only a previous summary plus a couple of entries costs a model
  // call and degrades the summary further for almost no gain.
  if (older.filter((entry) => !entry.synthetic).length < 3) {
    return { entries, summary: null, removedCount: 0, savedTokens: 0 };
  }

  const unchanged = { entries, summary: null, removedCount: 0, savedTokens: 0 };
  const transcript = renderTranscript(older);
  let summary: string;
  if (options.summarizer) {
    try {
      summary = (await options.summarizer(transcript, options.signal)).trim();
    } catch {
      // A cancelled turn must not irreversibly swap history for an outline.
      if (options.signal?.aborted) return unchanged;
      summary = '';
    }
    // An empty reply (a reasoning model that spent its budget thinking) is a
    // failure, not a summary.
    if (!summary) summary = outlineTranscript(older);
  } else {
    summary = outlineTranscript(older);
  }
  if (options.signal?.aborted) return unchanged;

  // The summary says what happened; these say what was asked for. Losing the
  // second is what makes a long session look like the agent forgot.
  const instructions = preservedInstructions(older, options.instructionTokens ?? 1_500);

  const sections = [
    '[Summary of earlier conversation, generated automatically to free context space]',
    '',
    summary,
  ];
  if (options.archived) {
    sections.push(
      '',
      '[The earlier messages themselves are archived word-for-word. When an exact detail matters — a decision, an error message, a file\'s old contents — search them with the recall tool rather than guessing from this summary.]',
    );
  }

  if (instructions.kept.length > 0) {
    sections.push(
      '',
      '[Your earlier instructions, kept word-for-word. These are still in force',
      'unless something later in this conversation overrides them.]',
      '',
      ...instructions.kept.map((text, index) => `${index + 1}. ${text}`),
    );
    if (instructions.droppedCount > 0) {
      sections.push(
        '',
        `(${instructions.droppedCount} older message(s) are covered by the summary above rather than quoted.)`,
      );
    }
  }

  const summaryMessage: Message = {
    role: 'user',
    content: sections.join('\n'),
  };
  const summaryEntry: ContextEntry = {
    id: `summary-${Date.now().toString(36)}`,
    message: summaryMessage,
    tokens: estimateMessageTokens(summaryMessage),
    synthetic: true,
    instructions: instructions.kept,
    timestamp: new Date().toISOString(),
  };

  return {
    entries: [summaryEntry, ...recent],
    summary,
    removedCount: older.length,
    savedTokens: Math.max(0, droppedTokens - summaryEntry.tokens),
  };
}

/**
 * Never split an assistant tool-call from its tool results: providers reject a
 * tool result whose call is missing, and vice versa.
 */
export function findSafeBoundary(entries: ContextEntry[], desired: number): number {
  let index = Math.min(Math.max(desired, 0), entries.length);

  // Move forward past any orphaned tool results.
  const start = index;
  while (index < entries.length && entries[index]?.message.role === 'tool') index++;

  // Reaching the end would summarise the batch the model is working on;
  // step back before the call that produced those results instead.
  if (index >= entries.length && start < entries.length) {
    index = start;
    while (index > 0 && entries[index - 1]?.message.role === 'tool') index--;
  }

  // If the entry just before the boundary requested tools, keep it with them.
  const previous = entries[index - 1];
  if (previous?.message.role === 'assistant' && (previous.message.toolCalls?.length ?? 0) > 0) {
    index -= 1;
  }
  return Math.max(0, index);
}

export function renderTranscript(entries: ContextEntry[]): string {
  return entries
    .map((entry) => {
      const { message } = entry;
      const content = typeof message.content === 'string' ? message.content : '[multimodal content]';
      if (message.role === 'tool') {
        return `TOOL RESULT (${message.name ?? 'tool'}): ${clampChars(content, 500).text}`;
      }
      if (message.role === 'assistant' && message.toolCalls?.length) {
        const calls = message.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.arguments).slice(0, 200)})`).join(', ');
        return `ASSISTANT: ${content}\nCALLED: ${calls}`;
      }
      // A previous summary is already dense; clipping it loses the history it holds.
      if (entry.synthetic) return `EARLIER SUMMARY:
${content}`;
      return `${message.role.toUpperCase()}: ${clampChars(content, 1500).text}`;
    })
    .join('\n\n');
}

/** Deterministic fallback summary: what was asked, what ran, what changed. */
export function outlineTranscript(entries: ContextEntry[]): string {
  const requests: string[] = [];
  const toolUses = new Map<string, number>();
  const filesTouched = new Set<string>();

  const earlier: string[] = [];
  for (const entry of entries) {
    const { message } = entry;
    if (entry.synthetic && typeof message.content === 'string') {
      // Carry the previous summary forward rather than discarding it.
      earlier.push(clampChars(message.content, 4_000).text);
      continue;
    }
    if (message.role === 'user' && typeof message.content === 'string') {
      const first = message.content.split('\n').find((line) => line.trim());
      if (first && !first.startsWith('[Summary of earlier')) requests.push(clampChars(first, 200).text);
    }
    for (const call of message.toolCalls ?? []) {
      toolUses.set(call.name, (toolUses.get(call.name) ?? 0) + 1);
      const target = call.arguments?.path ?? call.arguments?.source ?? call.arguments?.destination;
      if (typeof target === 'string') filesTouched.add(target);
    }
  }

  const lines: string[] = [];
  if (earlier.length) lines.push('Earlier summary:', ...earlier, '');
  if (requests.length) {
    lines.push('User requests in this period:');
    lines.push(...requests.slice(-8).map((r) => `- ${r}`));
  }
  if (toolUses.size) {
    lines.push('', 'Tools used:');
    lines.push(
      ...[...toolUses.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name, count]) => `- ${name} ×${count}`),
    );
  }
  if (filesTouched.size) {
    lines.push('', 'Files referenced:');
    lines.push(...[...filesTouched].slice(0, 20).map((f) => `- ${f}`));
  }
  lines.push(
    '',
    'Detail from this period was dropped to free context. Re-read any file before relying on its contents.',
  );
  return lines.join('\n');
}

export const SUMMARIZER_PROMPT = `Summarize the conversation below for an AI coding agent that will keep working on the same task.

Include, in this order:
1. What the user asked for, including any constraints or preferences they stated.
2. What has already been done: files created, edited or deleted, and commands run with their outcomes.
3. Findings that still matter: root causes identified, decisions made, and things ruled out.
4. What remains to be done.

Be specific about file paths and command names. Do not invent anything that is not in the transcript. Write it as compact notes, not prose.`;
