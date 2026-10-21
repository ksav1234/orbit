import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { orbitPaths } from '../util/paths.js';
import { createLogger } from '../util/logger.js';
import { estimateTokens } from '../context/tokenizer.js';
import { relevance, terms } from '../util/terms.js';

const log = createLogger('lessons');

export const LessonSchema = z.object({
  text: z.string().min(1),
  at: z.string(),
  /** How it was learned: you said it outright, or you rejected something. */
  source: z.enum(['manual', 'correction']).default('manual'),
  /** What was being attempted when the correction happened. */
  about: z.string().optional(),
});
export type Lesson = z.infer<typeof LessonSchema>;

const LessonFileSchema = z.object({
  version: z.literal(1).default(1),
  workspace: z.string().default(''),
  lessons: z.array(LessonSchema).default([]),
});

/** Beyond this the prompt cost outweighs the value, and old advice goes stale. */
const MAX_LESSONS = 50;
const MAX_TEXT = 500;

/**
 * What Orbit has been told to do differently, remembered between sessions.
 *
 * The agent already reads a turn's worth of corrections — this is for the ones
 * worth keeping. When you reject an operation and say what you wanted instead,
 * that instruction is the most valuable sentence in the session: it is a rule,
 * not a request. Without somewhere to put it, the same mistake returns next
 * week.
 *
 * Kept per workspace. Advice about one repository is usually wrong about
 * another, and a rule like "deploy with make, never npm" should not follow you
 * somewhere it does not apply.
 *
 * Stored under `~/.orbit`, not in the repository, because Orbit should not
 * write files into a project nobody asked it to write to.
 */
export class LessonStore {
  private lessons: Lesson[] = [];
  private dirty = false;
  private loaded = false;
  /** Saves run one at a time; overlapping writes could interleave on disk. */
  private saving: Promise<void> = Promise.resolve();
  /** Lessons forgotten here, so a merge with the file does not bring them back. */
  private removed = new Set<string>();

  private constructor(
    private readonly file: string,
    private readonly workspace: string,
  ) {}

  static fileFor(workspace: string): string {
    const key = createHash('sha256').update(path.resolve(workspace)).digest('hex').slice(0, 16);
    return path.join(orbitPaths.root, 'lessons', `${key}.json`);
  }

  static create(workspace: string, file?: string): LessonStore {
    return new LessonStore(file ?? LessonStore.fileFor(workspace), workspace);
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch {
      // Missing or unreadable. Lessons are an optimisation, never a dependency.
      return;
    }
    let parsed: ReturnType<typeof LessonFileSchema.safeParse> | null = null;
    try {
      parsed = LessonFileSchema.safeParse(JSON.parse(raw));
    } catch {
      parsed = null;
    }
    if (parsed?.success) {
      this.lessons = parsed.data.lessons;
      return;
    }
    // A damaged file is kept aside rather than silently replaced by the next
    // save: it holds everything this workspace was ever taught.
    const backup = `${this.file}.corrupt-${Date.now()}`;
    await fs.copyFile(this.file, backup).catch(() => {});
    log.warn('lessons file was unreadable; kept a copy', { backup });
  }

  list(): readonly Lesson[] {
    return this.lessons;
  }

  get count(): number {
    return this.lessons.length;
  }

  /**
   * Record something to do differently next time.
   *
   * Near-duplicates are folded into the existing entry rather than stacking up:
   * being told the same thing twice is a signal it matters, not a reason to
   * spend twice the prompt on it.
   */
  add(text: string, source: Lesson['source'], about?: string): Lesson | null {
    const trimmed = text.trim().replace(/\s+/g, ' ');
    if (trimmed.length < 4) return null;

    const clipped = trimmed.length > MAX_TEXT ? `${trimmed.slice(0, MAX_TEXT)}…` : trimmed;
    const key = normalize(clipped);

    // An empty key (nothing but punctuation) must not match every other one.
    const existing = key ? this.lessons.findIndex((lesson) => normalize(lesson.text) === key) : -1;

    // "Use npm" after "never use npm" is a change of mind, not a second rule:
    // keeping both would hand the model a contradiction on every turn.
    if (existing === -1 && key) {
      const { core, negated } = polarity(clipped);
      const contradicted = core
        ? this.lessons.findIndex((lesson) => {
            const other = polarity(lesson.text);
            return other.core === core && other.negated !== negated;
          })
        : -1;
      if (contradicted !== -1) {
        const [old] = this.lessons.splice(contradicted, 1);
        if (old) this.removed.add(normalize(old.text));
      }
    }

    if (existing !== -1) {
      // Move it to the end so the most recently reinforced advice survives
      // trimming, and refresh when it was last heard.
      const [lesson] = this.lessons.splice(existing, 1);
      const refreshed: Lesson = { ...lesson!, at: new Date().toISOString() };
      this.lessons.push(refreshed);
      this.dirty = true;
      return refreshed;
    }

    const lesson: Lesson = {
      text: clipped,
      at: new Date().toISOString(),
      source,
      ...(about ? { about } : {}),
    };
    this.lessons.push(lesson);
    if (this.lessons.length > MAX_LESSONS) this.lessons = this.lessons.slice(-MAX_LESSONS);
    this.dirty = true;
    return lesson;
  }

  /** Remove by 1-based position, as `orbit lessons` displays them. */
  remove(position: number): Lesson | null {
    const index = position - 1;
    if (index < 0 || index >= this.lessons.length) return null;
    const [removed] = this.lessons.splice(index, 1);
    if (removed) this.removed.add(normalize(removed.text));
    this.dirty = true;
    return removed ?? null;
  }

  clear(): number {
    const count = this.lessons.length;
    for (const lesson of this.lessons) this.removed.add(normalize(lesson.text));
    this.lessons = [];
    this.dirty = count > 0;
    return count;
  }

  save(): Promise<void> {
    this.saving = this.saving.then(() => this.writeNow());
    return this.saving;
  }

  private async writeNow(): Promise<void> {
    if (!this.dirty) return;
    // Cleared before the write so a lesson added mid-write marks it dirty again.
    this.dirty = false;
    await this.mergeFromDisk();
    const payload = { version: 1 as const, workspace: this.workspace, lessons: this.lessons };
    // Write-then-rename: a crash mid-write leaves the old file, never half of one.
    const temp = `${this.file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await fs.rename(temp, this.file);
    } catch (error) {
      this.dirty = true;
      await fs.rm(temp, { force: true }).catch(() => {});
      log.warn('could not save lessons', { error: String(error) });
    }
  }

  /**
   * Another Orbit window on the same workspace may have saved lessons since
   * this one loaded. Keep theirs too, rather than the last writer winning.
   */
  private async mergeFromDisk(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch {
      return;
    }
    let parsed: ReturnType<typeof LessonFileSchema.safeParse>;
    try {
      parsed = LessonFileSchema.safeParse(JSON.parse(raw));
    } catch {
      return;
    }
    if (!parsed.success) return;
    const known = new Set(this.lessons.map((lesson) => normalize(lesson.text)));
    const theirs = parsed.data.lessons.filter((lesson) => {
      const key = normalize(lesson.text);
      return !known.has(key) && !this.removed.has(key);
    });
    if (theirs.length === 0) return;
    this.lessons = [...this.lessons, ...theirs]
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-MAX_LESSONS);
  }

  /** Whether every lesson fits the budget, so the choice cannot depend on the request. */
  fitsIn(maxTokens = 600): boolean {
    return this.lessons.reduce((sum, lesson) => sum + estimateTokens(`- ${lesson.text}`), 0) <= maxTokens;
  }

  /**
   * The block added to the system prompt, or empty when there is nothing to
   * say, within a token budget.
   *
   * While everything fits, everything is included and the block is the same
   * on every turn, which keeps the prompt cache warm. Once it does not, the
   * lessons that bear on `query` (the current request) are chosen first and
   * the rest of the room goes to the most recent ones: with fifty lessons
   * stored, the rule about deploying matters when deploying, not because it
   * happened to be said last week.
   */
  render(maxTokens = 600, query?: string): string {
    if (this.lessons.length === 0) return '';

    const cost = (lesson: Lesson) => estimateTokens(`- ${lesson.text}`);
    const picked = new Set<number>();
    let used = 0;
    const take = (index: number): void => {
      const lesson = this.lessons[index]!;
      if (picked.has(index) || used + cost(lesson) > maxTokens) return;
      picked.add(index);
      used += cost(lesson);
    };

    if (!this.fitsIn(maxTokens) && query?.trim()) {
      const queryTerms = terms(query);
      const ranked = this.lessons
        .map((lesson, index) => ({
          index,
          score: relevance(queryTerms, `${lesson.text} ${lesson.about ?? ''}`),
        }))
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || b.index - a.index);
      for (const item of ranked) take(item.index);
    }
    for (let i = this.lessons.length - 1; i >= 0; i--) take(i);

    const chosen = [...picked].sort((a, b) => a - b).map((index) => `- ${this.lessons[index]!.text}`);
    if (chosen.length === 0) return '';

    return [
      'What this user has told you before',
      '',
      'These came from earlier sessions in this workspace — things you were',
      'corrected on, or asked to remember. Follow them unless the current',
      'conversation says otherwise, and say so if one of them conflicts with',
      'what you are being asked to do now.',
      '',
      ...chosen,
    ].join('\n');
  }
}

/** Compare lessons on meaning, not punctuation or casing. */
function normalize(text: string): string {
  // Letters and digits in any script: an ASCII-only filter reduced every
  // Hindi or Chinese lesson to the same empty key.
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const NEGATIONS = new Set(['never', 'dont', 'not', 'no', 'avoid', 'stop', 'without']);
const FILLER = new Set(['always', 'do', 'please', 'should', 'must', 'you', 'ever', 'from', 'now', 'on', 'in', 'future']);

/** A lesson's subject without its yes/no, to spot a reversal of an earlier rule. */
function polarity(text: string): { core: string; negated: boolean } {
  const words = normalize(text).split(' ').filter(Boolean);
  let negated = false;
  const core: string[] = [];
  for (const word of words) {
    if (NEGATIONS.has(word)) negated = !negated;
    else if (!FILLER.has(word)) core.push(word);
  }
  // Too little left to be sure two lessons are about the same thing.
  return { core: core.length >= 2 ? core.join(' ') : '', negated };
}

/**
 * Whether a message reads as a correction worth keeping.
 *
 * Most corrections are not a rejected tool call — they are the next thing you
 * type: "no, use the other file". Capturing those makes lessons useful rather
 * than rare, but capturing too eagerly fills the prompt with noise, so this is
 * deliberately narrow.
 *
 * It looks for two things together: a corrective opener, and language that
 * generalises. "no, fix that typo" is about this moment and is not a rule;
 * "no, never edit the lockfile by hand" is.
 */
const CORRECTIVE_OPENER = /^(no|nope|don'?t|do not|stop|actually|wrong|not like that)\b/i;

const GENERALISING =
  /\b(always|never|from now on|in future|going forward|prefer|instead of|rather than|remember to|make sure to|by default)\b/i;

export function looksLikeStandingCorrection(text: string): boolean {
  const trimmed = text.trim();
  // Long messages are tasks that happen to start with "no", not rules.
  if (trimmed.length < 8 || trimmed.length > 300) return false;
  if (trimmed.split(/\s+/).length > 40) return false;

  // A rule needs to generalise. Without that it is about this moment only.
  if (!GENERALISING.test(trimmed)) return false;

  // Either phrased as a correction, or stated outright as a standing rule.
  return CORRECTIVE_OPENER.test(trimmed) || /^(always|never|from now on)\b/i.test(trimmed);
}
