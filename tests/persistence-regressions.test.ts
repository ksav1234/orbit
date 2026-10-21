import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { UsageTracker, type TurnUsage } from '../src/context/usage.js';
import { WindowCache } from '../src/context/window.js';
import { makeTempWorkspace, removeTempWorkspace } from './helpers.js';

let home = '';

beforeEach(async () => {
  home = await makeTempWorkspace('orbit-persist-home-');
  process.env.ORBIT_HOME = home;
});

afterEach(async () => {
  delete process.env.ORBIT_HOME;
  await removeTempWorkspace(home);
});

const turn = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  at: new Date().toISOString(),
  model: 'm',
  provider: 'p',
  promptTokens: 100,
  completionTokens: 10,
  ...over,
});

describe('lifetime usage', () => {
  it('two processes saving do not overwrite each other', async () => {
    const a = new UsageTracker();
    const b = new UsageTracker();
    await a.load();
    await b.load();
    a.record(turn());
    b.record(turn({ promptTokens: 50 }));
    await a.save();
    await b.save();

    const fresh = new UsageTracker();
    await fresh.load();
    expect(fresh.lifetimeTotals().promptTokens).toBe(150);
    expect(fresh.lifetimeTotals().requests).toBe(2);
  });

  it('does not count a saved delta twice', async () => {
    const a = new UsageTracker();
    await a.load();
    a.record(turn());
    await a.save();
    a.record(turn());
    await a.save();
    const fresh = new UsageTracker();
    await fresh.load();
    expect(fresh.lifetimeTotals().promptTokens).toBe(200);
  });

  it('reset clears the file instead of merging into it', async () => {
    const a = new UsageTracker();
    await a.load();
    a.record(turn());
    await a.save();
    await a.reset();
    const fresh = new UsageTracker();
    await fresh.load();
    expect(fresh.lifetimeTotals().requests).toBe(0);
  });
});

describe('session usage', () => {
  it('keeps counting past the 500-turn stats window', () => {
    const tracker = new UsageTracker();
    for (let i = 0; i < 600; i++) tracker.record(turn());
    expect(tracker.sessionTotals().requests).toBe(600);
    expect(tracker.estimateCost({ m: { inputPerMillion: 1_000_000, outputPerMillion: 0, currency: 'USD' } }, 'session').input).toBe(60_000);
  });
});

describe('pricing', () => {
  it('matches a model id that itself contains colons', () => {
    const tracker = new UsageTracker();
    tracker.record(turn({ provider: 'ollama', model: 'llama3:8b' }));
    const cost = tracker.estimateCost(
      { 'llama3:8b': { inputPerMillion: 1_000_000, outputPerMillion: 0, currency: 'USD' } },
      'session',
    );
    expect(cost.unpriced).toEqual([]);
    expect(cost.input).toBe(100);
  });

  it('bills cached input at its own rate when one is configured', () => {
    const tracker = new UsageTracker();
    tracker.record(turn({ promptTokens: 1_000_000, cachedTokens: 800_000, completionTokens: 0 }));
    const cost = tracker.estimateCost(
      { m: { inputPerMillion: 10, cachedInputPerMillion: 1, outputPerMillion: 0, currency: 'USD' } },
      'session',
    );
    expect(cost.input).toBeCloseTo(2 + 0.8);
  });
});

describe('context-window cache', () => {
  it('merges with entries another process saved', async () => {
    const file = path.join(home, 'cache', 'windows.json');
    const a = await WindowCache.load(file);
    const b = await WindowCache.load(file);
    a.record('p', 'one', { tokens: 100_000, source: 'reported' });
    b.record('p', 'two', { tokens: 200_000, source: 'reported' });
    await a.save();
    await b.save();
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { entries: Record<string, unknown> };
    expect(Object.keys(saved.entries).sort()).toEqual(['p:one', 'p:two']);
  });
});
