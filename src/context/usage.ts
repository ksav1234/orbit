import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orbitPaths, ensureOrbitHome } from '../util/paths.js';
import { writeFileAtomic } from '../config/manager.js';
import { createLogger } from '../util/logger.js';
import type { Usage } from '../providers/provider.js';
import type { PricingConfig } from '../config/schema.js';

const log = createLogger('usage');

/** One model request: what went in, what came out, and how long it took. */
export interface TurnUsage {
  at: string;
  model: string;
  provider: string;
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens served from the provider's cache, where reported. */
  cachedTokens?: number;
  /** Completion tokens spent thinking, where the provider separates them. */
  reasoningTokens?: number;
  /** Response budget the optimizer granted for this request. */
  budgetTokens?: number;
  /**
   * The provider stopped because the output budget ran out, not because the
   * model was finished. Recorded because such a completion is not evidence of
   * how long a reply *wants* to be — it is evidence of the cap.
   */
  truncated?: boolean;
  durationMs?: number;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** Part of completionTokens that the model spent thinking. */
  reasoningTokens: number;
  requests: number;
  firstUsed: string;
  lastUsed: string;
}

const ModelUsageSchema = z.object({
  promptTokens: z.number().default(0),
  completionTokens: z.number().default(0),
  cachedTokens: z.number().default(0),
  // Defaulted, so usage files written before this existed still load.
  reasoningTokens: z.number().default(0),
  requests: z.number().default(0),
  firstUsed: z.string().default(() => new Date().toISOString()),
  lastUsed: z.string().default(() => new Date().toISOString()),
});

const UsageFileSchema = z.object({
  version: z.literal(1).default(1),
  models: z.record(ModelUsageSchema).default({}),
});

export type UsageFile = z.infer<typeof UsageFileSchema>;

export interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens served from cache, included in promptTokens. */
  cachedTokens: number;
  /** Completion tokens spent thinking, included in completionTokens. */
  reasoningTokens: number;
  totalTokens: number;
  requests: number;
}

/** Money spent, for models the user has priced. */
export interface CostEstimate {
  byCurrency?: Array<{ currency: string; input: number; output: number; total: number }>;
  currency: string;
  input: number;
  output: number;
  total: number;
  /** Models with no configured price, so the total is a floor not a bill. */
  unpriced: string[];
}

/**
 * Tracks token consumption for the current session and, across sessions, per
 * model in `~/.orbit/usage.json`. Counts only; never any content.
 */
export class UsageTracker {
  private file: UsageFile = { version: 1, models: {} };
  private turns: TurnUsage[] = [];
  private loaded = false;
  private dirty = false;
  /**
   * What this process added since the file was last read. Saving merges these
   * into whatever is on disk now, so two Orbit processes do not overwrite each
   * other's lifetime totals.
   */
  private deltas: Record<string, ModelUsage> = {};
  /** Set by reset(): the next save replaces the file rather than merging. */
  private replaceOnSave = false;
  /** Running totals, kept separately: `turns` is capped for the stats window. */
  private session: UsageTotals = {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      requests: 0,
    };
  /** Per-model session usage, for session cost; also uncapped. */
  private sessionByKey = new Map<string, { prompt: number; completion: number; cached: number }>();

  get path(): string {
    return path.join(orbitPaths.root, 'usage.json');
  }

  async load(): Promise<void> {
    const disk = await this.readDisk();
    if (disk) this.file = disk;
    this.loaded = true;
  }

  private async readDisk(): Promise<UsageFile | null> {
    try {
      const raw = await fs.readFile(this.path, 'utf8');
      const parsed = UsageFileSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      // A missing or unreadable usage file is not an error worth surfacing.
      return null;
    }
  }

  /**
   * Record one model request. Providers report cumulative usage per response,
   * so callers pass the delta they observed for this request.
   */
  record(turn: TurnUsage): void {
    this.turns.push(turn);
    if (this.turns.length > 500) this.turns.shift();

    const key = `${turn.provider}:${turn.model}`;
    const now = new Date().toISOString();
    const delta: ModelUsage = {
      promptTokens: turn.promptTokens,
      completionTokens: turn.completionTokens,
      cachedTokens: turn.cachedTokens ?? 0,
      reasoningTokens: turn.reasoningTokens ?? 0,
      requests: 1,
      firstUsed: now,
      lastUsed: now,
    };
    this.file.models[key] = addUsage(this.file.models[key], delta);
    this.deltas[key] = addUsage(this.deltas[key], delta);
    this.dirty = true;

    this.session = {
      promptTokens: this.session.promptTokens + turn.promptTokens,
      completionTokens: this.session.completionTokens + turn.completionTokens,
      cachedTokens: this.session.cachedTokens + (turn.cachedTokens ?? 0),
      reasoningTokens: this.session.reasoningTokens + (turn.reasoningTokens ?? 0),
      totalTokens: this.session.totalTokens + turn.promptTokens + turn.completionTokens,
      requests: this.session.requests + 1,
    };
    const byKey = this.sessionByKey.get(key) ?? { prompt: 0, completion: 0, cached: 0 };
    byKey.prompt += turn.promptTokens;
    byKey.completion += turn.completionTokens;
    byKey.cached += turn.cachedTokens ?? 0;
    this.sessionByKey.set(key, byKey);
  }

  /** Usage for this process only. */
  sessionTotals(): UsageTotals {
    return { ...this.session };
  }

  lifetimeTotals(): UsageTotals {
    return Object.values(this.file.models).reduce<UsageTotals>(
      (totals, model) => ({
        promptTokens: totals.promptTokens + model.promptTokens,
        completionTokens: totals.completionTokens + model.completionTokens,
        cachedTokens: totals.cachedTokens + (model.cachedTokens ?? 0),
        reasoningTokens: totals.reasoningTokens + (model.reasoningTokens ?? 0),
        totalTokens: totals.totalTokens + model.promptTokens + model.completionTokens,
        requests: totals.requests + model.requests,
      }),
      {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        requests: 0,
      },
    );
  }

  byModel(): Array<{ key: string; usage: ModelUsage }> {
    return Object.entries(this.file.models)
      .map(([key, usage]) => ({ key, usage }))
      .sort(
        (a, b) =>
          b.usage.promptTokens + b.usage.completionTokens -
          (a.usage.promptTokens + a.usage.completionTokens),
      );
  }

  recentTurns(limit = 10): TurnUsage[] {
    return this.turns.slice(-limit);
  }

  /** Average completion size, used by the optimizer to size the next request. */
  averageCompletion(samples = 8): number {
    const recent = this.turns.slice(-samples).filter((turn) => turn.completionTokens > 0);
    if (recent.length === 0) return 0;
    return Math.round(
      recent.reduce((sum, turn) => sum + turn.completionTokens, 0) / recent.length,
    );
  }

  /** Largest recent completion, so the budget leaves room for an outlier. */
  peakCompletion(samples = 8): number {
    const recent = this.turns.slice(-samples);
    return recent.reduce((peak, turn) => Math.max(peak, turn.completionTokens), 0);
  }

  /**
   * How much of a recent reply went on thinking.
   *
   * The budget has to cover thinking *and* the answer, so this is what tells
   * the optimizer how much of a grant a reasoning model will spend before it
   * writes anything at all.
   */
  peakReasoning(samples = 8): number {
    const recent = this.turns.slice(-samples);
    return recent.reduce((peak, turn) => Math.max(peak, turn.reasoningTokens ?? 0), 0);
  }

  averageReasoning(samples = 8): number {
    const recent = this.turns.slice(-samples).filter((turn) => (turn.reasoningTokens ?? 0) > 0);
    if (recent.length === 0) return 0;
    return Math.round(
      recent.reduce((sum, turn) => sum + (turn.reasoningTokens ?? 0), 0) / recent.length,
    );
  }

  /** True when the most recent request was cut off by its output budget. */
  lastWasTruncated(): boolean {
    return this.turns[this.turns.length - 1]?.truncated === true;
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    try {
      await ensureOrbitHome();
      let next: UsageFile;
      if (this.replaceOnSave) {
        next = this.file;
      } else {
        // Re-read and add only what this process contributed, so totals
        // another process saved in the meantime survive.
        const disk = (await this.readDisk()) ?? { version: 1 as const, models: {} };
        for (const [key, delta] of Object.entries(this.deltas)) {
          disk.models[key] = addUsage(disk.models[key], delta);
        }
        next = disk;
      }
      await writeFileAtomic(this.path, JSON.stringify(next, null, 2) + '\n', 0o600);
      this.file = next;
      this.deltas = {};
      this.replaceOnSave = false;
      this.dirty = false;
    } catch (error) {
      log.warn('could not persist usage totals', { error: String(error) });
    }
  }

  async reset(): Promise<void> {
    this.file = { version: 1, models: {} };
    this.turns = [];
    this.deltas = {};
    this.session = {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    requests: 0,
  };
    this.sessionByKey.clear();
    this.replaceOnSave = true;
    this.dirty = true;
    await this.save();
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  /**
   * Estimate spend from user-supplied prices. Orbit ships no rate table:
   * prices change, and a confidently wrong number is worse than none.
   * Models without a configured price are listed instead of guessed at.
   */
  estimateCost(pricing: PricingConfig, scope: 'session' | 'lifetime' = 'lifetime'): CostEstimate {
    const entries: Array<{ key: string; prompt: number; completion: number; cached: number }> =
      scope === 'lifetime'
        ? this.byModel().map(({ key, usage }) => ({
            key,
            prompt: usage.promptTokens,
            completion: usage.completionTokens,
            cached: usage.cachedTokens ?? 0,
          }))
        : [...this.sessionByKey.entries()].map(([key, value]) => ({ key, ...value }));

    const groups = new Map<string, { currency: string; input: number; output: number; total: number }>();
    const unpriced: string[] = [];

    for (const entry of entries) {
      // Keys are `provider:model`, and model ids may contain colons themselves
      // (`ollama:llama3:8b`), so only the first segment is the provider.
      const colon = entry.key.indexOf(':');
      const bareModel = colon === -1 ? entry.key : entry.key.slice(colon + 1);
      const price = pricing[entry.key] ?? pricing[bareModel];
      if (!price) {
        if (entry.prompt + entry.completion > 0) unpriced.push(entry.key);
        continue;
      }
      const currency = price.currency.toUpperCase();
      const group = groups.get(currency) ?? { currency, input: 0, output: 0, total: 0 };
      groups.set(currency, group);
      // Cached input is billed at its own rate where one is configured;
      // otherwise at the full input rate, as before.
      const cached =
        price.cachedInputPerMillion !== undefined ? Math.min(entry.cached, entry.prompt) : 0;
      group.input += ((entry.prompt - cached) / 1_000_000) * price.inputPerMillion;
      group.input += (cached / 1_000_000) * (price.cachedInputPerMillion ?? 0);
      group.output += (entry.completion / 1_000_000) * price.outputPerMillion;
    }

    const byCurrency = [...groups.values()].sort((a, b) => a.currency.localeCompare(b.currency));
    for (const group of byCurrency) group.total = group.input + group.output;
    if (byCurrency.length === 1) return { ...byCurrency[0]!, unpriced };
    return { currency: byCurrency.length ? 'mixed' : 'USD', input: 0, output: 0, total: 0,
      ...(byCurrency.length ? { byCurrency } : {}), unpriced };
  }
}

function addUsage(existing: ModelUsage | undefined, delta: ModelUsage): ModelUsage {
  if (!existing) return { ...delta };
  return {
    promptTokens: existing.promptTokens + delta.promptTokens,
    completionTokens: existing.completionTokens + delta.completionTokens,
    cachedTokens: (existing.cachedTokens ?? 0) + delta.cachedTokens,
    reasoningTokens: (existing.reasoningTokens ?? 0) + delta.reasoningTokens,
    requests: existing.requests + delta.requests,
    firstUsed: existing.firstUsed < delta.firstUsed ? existing.firstUsed : delta.firstUsed,
    lastUsed: existing.lastUsed > delta.lastUsed ? existing.lastUsed : delta.lastUsed,
  };
}

export function formatCost(estimate: CostEstimate): string {
  if (estimate.byCurrency) {
    return estimate.byCurrency.map(g => formatCost({ ...g, unpriced: [] })).join(' + ')
      + (estimate.unpriced.length ? ` (+${estimate.unpriced.length} unpriced)` : '');
  }
  if (estimate.total === 0 && estimate.unpriced.length > 0) {
    return `not priced (${estimate.unpriced.length} model${estimate.unpriced.length === 1 ? '' : 's'} without a configured rate)`;
  }
  const amount = estimate.total < 0.01 ? estimate.total.toFixed(4) : estimate.total.toFixed(2);
  const suffix = estimate.unpriced.length > 0 ? ` (+${estimate.unpriced.length} unpriced)` : '';
  return `${amount} ${estimate.currency}${suffix}`;
}

/** Delta between two cumulative usage readings, clamped at zero. */
export function usageDelta(previous: Usage | undefined, current: Usage): Usage {
  if (!previous) return current;
  const promptTokens = Math.max(0, current.promptTokens - previous.promptTokens);
  const completionTokens = Math.max(0, current.completionTokens - previous.completionTokens);
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}
