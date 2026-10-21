import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import { ContextManager, repairToolPairs } from '../src/context/manager.js';
import { findSafeBoundary, summarizeOlderTurns } from '../src/context/compaction.js';
import { estimateTokens } from '../src/context/tokenizer.js';
import { LessonStore } from '../src/agent/lessons.js';
import { ToolCallAccumulator } from '../src/providers/compatible.js';
import { sanitizeSchema } from '../src/providers/gemini.js';
import { parseRetryAfter } from '../src/providers/http.js';
import { retry } from '../src/util/async.js';
import { OrbitError } from '../src/util/errors.js';
import type { ContextEntry } from '../src/context/compaction.js';
import type { Message } from '../src/providers/provider.js';
import { makeTempWorkspace, removeTempWorkspace } from './helpers.js';

const call = (id: string) => ({ id, name: 'read_file', arguments: {} });

describe('tool call / result pairing', () => {
  it('fills in a result for every call a cancelled turn left unanswered', () => {
    const messages: Message[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', toolCalls: [call('a'), call('b'), call('c')] },
      { role: 'tool', content: 'ok', toolCallId: 'a', name: 'read_file' },
      { role: 'user', content: 'next' },
    ];
    const repaired = repairToolPairs(messages);
    const results = repaired.filter((m) => m.role === 'tool').map((m) => m.toolCallId);
    expect(results).toEqual(['a', 'b', 'c']);
    // The filled-in results sit before the next user message, not after it.
    expect(repaired[5]?.role).toBe('user');
  });

  it('drops results whose call is gone', () => {
    const repaired = repairToolPairs([
      { role: 'tool', content: 'orphan', toolCallId: 'x', name: 'read_file' },
      { role: 'user', content: 'hi' },
    ]);
    expect(repaired).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('is applied to what the context manager sends', () => {
    const context = new ContextManager({ contextWindow: 100_000 });
    context.addUserMessage('go');
    context.addAssistantMessage('', [call('a')]);
    expect(context.messages().at(-1)?.role).toBe('tool');
  });
});

describe('compaction', () => {
  const entry = (message: Message, i: number): ContextEntry => ({
    id: `e${i}`,
    message,
    tokens: 100,
    timestamp: '',
  });

  it('never puts the batch the model is working on into the summary', () => {
    const entries: ContextEntry[] = [
      entry({ role: 'user', content: 'task' }, 0),
      entry({ role: 'assistant', content: 'ok' }, 1),
      entry({ role: 'user', content: 'more' }, 2),
      entry(
        { role: 'assistant', content: '', toolCalls: Array.from({ length: 9 }, (_, i) => call(`c${i}`)) },
        3,
      ),
      ...Array.from({ length: 9 }, (_, i) =>
        entry({ role: 'tool', content: 'r', toolCallId: `c${i}`, name: 'read_file' }, 4 + i),
      ),
    ];
    const boundary = findSafeBoundary(entries, entries.length - 8);
    expect(boundary).toBe(3);
  });

  it('keeps history unchanged when the summariser is cancelled', async () => {
    const controller = new AbortController();
    const entries = Array.from({ length: 20 }, (_, i) =>
      entry({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }, i),
    );
    const result = await summarizeOlderTurns(entries, {
      signal: controller.signal,
      summarizer: async () => {
        controller.abort();
        throw new Error('aborted');
      },
    });
    expect(result.summary).toBeNull();
    expect(result.entries).toBe(entries);
  });

  it('carries earlier preserved instructions through a second compaction', async () => {
    const first = await summarizeOlderTurns(
      [
        entry({ role: 'user', content: 'Never touch the generated files' }, 0),
        ...Array.from({ length: 14 }, (_, i) =>
          entry({ role: i % 2 ? 'user' : 'assistant', content: `step ${i}` }, i + 1),
        ),
      ],
      { summarizer: async () => 'first summary' },
    );
    const more = Array.from({ length: 14 }, (_, i) =>
      entry({ role: i % 2 ? 'user' : 'assistant', content: `later ${i}` }, i + 100),
    );
    const second = await summarizeOlderTurns([...first.entries, ...more], {
      summarizer: async () => 'second summary',
    });
    const text = second.entries[0]!.message.content as string;
    expect(text).toContain('Never touch the generated files');
  });

  it('/compact summarises when forced, even below the threshold', async () => {
    const context = new ContextManager({ contextWindow: 1_000_000 });
    for (let i = 0; i < 20; i++) {
      context.addUserMessage(`question ${i}`);
      context.addAssistantMessage(`answer ${i}`);
    }
    await context.compact({ tools: [], force: true, summarizer: async () => 'summary' });
    expect(context.length).toBeLessThan(40);
  });
});

describe('token estimates', () => {
  it('counts CJK at about a token per character', () => {
    expect(estimateTokens('你好世界这是一个测试')).toBeGreaterThanOrEqual(10);
  });
});

describe('lessons', () => {
  let home = '';
  beforeEach(async () => {
    home = await makeTempWorkspace('orbit-regress-home-');
    process.env.ORBIT_HOME = home;
  });
  afterEach(async () => {
    delete process.env.ORBIT_HOME;
    await removeTempWorkspace(home);
  });

  it('keeps two different lessons written in a non-Latin script', async () => {
    const store = LessonStore.create('/work/repo');
    await store.load();
    store.add('हमेशा pnpm का उपयोग करें', 'manual');
    store.add('कभी भी lockfile न बदलें', 'manual');
    expect(store.count).toBe(2);
  });

  it('keeps a damaged lessons file aside instead of overwriting it', async () => {
    const file = LessonStore.fileFor('/work/repo');
    await fs.mkdir((await import('node:path')).dirname(file), { recursive: true });
    await fs.writeFile(file, '{ not json');
    const store = LessonStore.create('/work/repo');
    await store.load();
    store.add('Always run the linter', 'manual');
    await Promise.all([store.save(), store.save()]);
    const siblings = await fs.readdir((await import('node:path')).dirname(file));
    expect(siblings.some((name) => name.includes('.corrupt-'))).toBe(true);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).lessons).toHaveLength(1);
  });
});

describe('round two', () => {
  let home = '';
  beforeEach(async () => {
    home = await makeTempWorkspace('orbit-regress2-home-');
    process.env.ORBIT_HOME = home;
  });
  afterEach(async () => {
    delete process.env.ORBIT_HOME;
    await removeTempWorkspace(home);
  });

  it('does not let a plan from an earlier task drive auto mode', async () => {
    const { AutoMode } = await import('../src/agent/autopilot.js');
    const { Planner } = await import('../src/agent/planner.js');
    const { AutoModeConfigSchema } = await import('../src/config/schema.js');
    const planner = new Planner();
    const auto = new AutoMode(AutoModeConfigSchema.parse({}));
    auto.set(true);
    planner.set([{ title: 'old step', status: 'pending' }]);
    auto.nextContinuation(planner, 'complete'); // the earlier task's chain
    auto.resetContinuations(); // a new, unrelated request
    expect(auto.nextContinuation(planner, 'complete')).toBeNull();
    planner.set([{ title: 'new step', status: 'pending' }]); // this task's plan
    expect(auto.nextContinuation(planner, 'complete')).not.toBeNull();
  });

  it('sends protocol-mode history as protocol blocks, not native tool messages', async () => {
    const { toProtocolHistory, parseToolProtocol } = await import('../src/agent/protocol.js');
    const history = toProtocolHistory([
      { role: 'assistant', content: 'Reading.', toolCalls: [{ id: 'p0', name: 'read_file', arguments: { path: 'a' } }] },
      { role: 'tool', content: 'contents', toolCallId: 'p0', name: 'read_file' },
    ]);
    expect(history.every((m) => m.role !== 'tool' && !m.toolCalls)).toBe(true);
    expect(parseToolProtocol(history[0]!.content as string).calls[0]?.arguments).toEqual({ path: 'a' });
  });

  it('merges lessons saved by another window instead of overwriting them', async () => {
    const a = LessonStore.create('/work/shared');
    const b = LessonStore.create('/work/shared');
    await a.load();
    await b.load();
    a.add('Always use pnpm', 'manual');
    await a.save();
    b.add('Never edit the lockfile', 'manual');
    await b.save();
    const fresh = LessonStore.create('/work/shared');
    await fresh.load();
    expect(fresh.count).toBe(2);
  });
});

describe('providers', () => {
  it('does not merge parallel tool calls that arrive without an index', () => {
    const accumulator = new ToolCallAccumulator();
    accumulator.push({ id: 'one', function: { name: 'a', arguments: '{"x":1}' } });
    accumulator.push({ id: 'two', function: { name: 'b', arguments: '{"y":2}' } });
    const calls = accumulator.finish();
    expect(calls.map((c) => c.name)).toEqual(['a', 'b']);
    expect(calls[1]?.arguments).toEqual({ y: 2 });
  });

  it('keeps a Gemini parameter named like a dropped keyword', () => {
    const cleaned = sanitizeSchema({
      type: 'object',
      properties: { default: { type: 'string' }, maybe: { type: ['string', 'null'] } },
      required: ['default'],
    }) as { properties: Record<string, Record<string, unknown>> };
    expect(cleaned.properties.default).toEqual({ type: 'string' });
    expect(cleaned.properties.maybe).toEqual({ type: 'string', nullable: true });
  });

  it('honours Retry-After when retrying', async () => {
    expect(parseRetryAfter('2')).toBe(2000);
    let attempts = 0;
    const started = Date.now();
    await retry(
      async () => {
        if (attempts++ === 0) {
          throw new OrbitError('slow down', { kind: 'rate-limit', retryable: true, retryAfterMs: 300 });
        }
        return 'ok';
      },
      { baseDelayMs: 1, shouldRetry: () => true },
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
  });
});
