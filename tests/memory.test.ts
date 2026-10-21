import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { ContextManager } from '../src/context/manager.js';
import { HistoryArchive } from '../src/context/archive.js';
import { LessonStore } from '../src/agent/lessons.js';
import { PinnedInstructions, SessionMemory, createMemoryTools } from '../src/agent/memory.js';
import { SessionManager, newSessionRecord } from '../src/sessions/manager.js';
import { Agent } from '../src/agent/agent.js';
import { Planner } from '../src/agent/planner.js';
import { buildToolRegistry } from '../src/tools/index.js';
import { PermissionManager } from '../src/permissions/manager.js';
import { Sandbox } from '../src/permissions/sandbox.js';
import { ConfigSchema } from '../src/config/schema.js';
import { createProvider } from '../src/providers/factory.js';
import { detectWorkspace } from '../src/tools/project.js';
import { startMockProvider } from './mock-provider.js';
import { relevance, terms } from '../src/util/terms.js';
import type { ToolContext } from '../src/tools/registry.js';
import { makeTempWorkspace, removeTempWorkspace } from './helpers.js';

let home = '';
beforeEach(async () => {
  home = await makeTempWorkspace('orbit-memory-home-');
  process.env.ORBIT_HOME = home;
});
afterEach(async () => {
  delete process.env.ORBIT_HOME;
  await removeTempWorkspace(home);
});

const toolContext = { config: { maxFileReadChars: 50_000 } } as unknown as ToolContext;

/** A long session whose early decision gets compacted away. */
async function compactedSession(archive: HistoryArchive): Promise<ContextManager> {
  const context = new ContextManager({ contextWindow: 1_000_000 });
  context.setArchiver(archive);
  context.addUserMessage('We decided the cache key must include the tenant id, not the user id.');
  for (let i = 0; i < 20; i++) {
    context.addUserMessage(`step ${i}`);
    context.addAssistantMessage(`done ${i}`);
  }
  await context.compact({ tools: [], force: true, summarizer: async () => 'Worked on caching.' });
  return context;
}

describe('searchable history', () => {
  it('archives what compaction summarises, and finds it again', async () => {
    const archive = new HistoryArchive(path.join(home, 'a.archive.jsonl'));
    const context = await compactedSession(archive);
    // The decision is gone from the live context except as verbatim instruction…
    expect(context.length).toBeLessThan(41);
    // …and the archive has it word for word.
    const hits = await archive.search('cache key tenant');
    expect(hits[0]?.snippet).toContain('tenant id');
    const entry = await archive.get(hits[0]!.id);
    expect(entry?.text).toBe('We decided the cache key must include the tenant id, not the user id.');
  });

  it('survives a restart: a new archive object reads the same file', async () => {
    const file = path.join(home, 'b.archive.jsonl');
    const first = new HistoryArchive(file);
    await compactedSession(first);
    await first.flush();
    const second = new HistoryArchive(file);
    expect((await second.search('tenant')).length).toBeGreaterThan(0);
  });

  it('keeps the full tool output, and points the shortened result at it', async () => {
    const archive = new HistoryArchive(null);
    const context = new ContextManager({ contextWindow: 1_000_000 });
    context.setArchiver(archive);
    const big = `BEGIN ${'line of output\n'.repeat(400)} SECRET_MARKER END`;
    for (let i = 0; i < 10; i++) {
      context.addUserMessage(`read ${i}`);
      const call = { id: `c${i}`, name: 'read_file', arguments: { path: `f${i}` } };
      context.addAssistantMessage('', [call]);
      context.addToolResult(call, i === 0 ? big : 'small');
    }
    context.addAssistantMessage('ok');
    await context.compact({ tools: [], force: true });

    const stub = context
      .entries()
      .find((entry) => entry.message.toolCallId === 'c0' && entry.compressed);
    if (stub) expect(stub.message.content).toContain('use the recall tool');
    const [hit] = await archive.search('SECRET_MARKER');
    expect((await archive.get(hit!.id))?.text).toBe(big);
  });

  it('serves search and read through the recall tool', async () => {
    const memory = new SessionMemory();
    await compactedSession(memory.archive);
    const recall = createMemoryTools(memory).find((tool) => tool.name === 'recall')!;
    const found = await recall.execute(recall.parse({ query: 'tenant id' }), toolContext);
    expect(found.ok).toBe(true);
    const id = /id (\S+) —/.exec(found.content)?.[1];
    const read = await recall.execute(recall.parse({ id }), toolContext);
    expect(read.content).toContain('must include the tenant id');
  });

  it('does not lose entries archived while the first search is reading the file', async () => {
    const archive = new HistoryArchive(path.join(home, 'race.archive.jsonl'));
    const entry = (id: string, text: string) => ({
      id,
      message: { role: 'user' as const, content: text },
      tokens: 10,
      timestamp: new Date().toISOString(),
    });
    archive.append([entry('one', 'first archived message about kiwis')], 'summarized');
    const pending = archive.search('kiwis');
    archive.append([entry('two', 'second archived message about mangoes')], 'summarized');
    await pending;
    expect((await archive.search('mangoes')).map((hit) => hit.id)).toEqual(['two']);
  });

  it('removes the archive with its session', async () => {
    const sessions = new SessionManager();
    const record = newSessionRecord({ workspace: home, provider: { id: 'p', label: 'P', model: 'm' } });
    await sessions.save(record);
    const archive = new HistoryArchive(sessions.archiveFile(record.id));
    await compactedSession(archive);
    await archive.flush();
    await sessions.delete(record.id);
    expect(await new HistoryArchive(sessions.archiveFile(record.id)).count()).toBe(0);
  });
});

describe('pinned instructions', () => {
  it('hold through compaction and a resume, end to end', async () => {
    const workspace = await makeTempWorkspace('orbit-memory-ws-');
    const server = await startMockProvider(Array.from({ length: 12 }, (_, i) => ({ text: `ok ${i}` })));
    try {
      const config = ConfigSchema.parse({ optimizer: { enabled: false } });
      const sandbox = new Sandbox({ root: workspace });
      const sessions = new SessionManager();
      const info = await detectWorkspace(workspace);
      const make = (session?: Awaited<ReturnType<SessionManager['load']>>) =>
        new Agent({
          provider: createProvider({
            config: {
              id: 'mock', label: 'Mock', kind: 'openai-compatible', baseURL: server.baseURL,
              model: 'mock-model', models: ['mock-model'], headers: {}, supportsTools: true, supportsVision: false,
            },
            apiKey: 'sk-mock-key-1234567890',
            model: 'mock-model',
          }),
          model: 'mock-model',
          config,
          sandbox,
          permissions: new PermissionManager({ policy: config.permissions }),
          registry: buildToolRegistry(),
          planner: new Planner(),
          workspace: info,
          sessions,
          ...(session ? { session } : {}),
          providerLabel: 'Mock',
        });

      const agent = make();
      await agent.initialize();
      // Stated as a rule, so it is pinned without being asked.
      await agent.send('From now on, never edit the lockfile by hand.');
      for (let i = 0; i < 8; i++) await agent.send(`task number ${i}`);
      await agent.context.compact({ tools: [], force: true, summarizer: async () => 'summary' });
      expect(agent.context.getSystemPrompt()).toContain('never edit the lockfile by hand');
      await agent.persist();

      const resumed = make((await sessions.load(agent.sessionRecord.id))!);
      await resumed.initialize();
      expect(resumed.context.getSystemPrompt()).toContain('never edit the lockfile by hand');
    } finally {
      await server.close();
      await removeTempWorkspace(workspace);
    }
  });

  it('are saved and restored with the session', async () => {
    const sessions = new SessionManager();
    const pins = new PinnedInstructions();
    pins.add('Always run the linter', 'user');
    const record = {
      ...newSessionRecord({ workspace: home, provider: { id: 'p', label: 'P', model: 'm' } }),
      pinned: [...pins.list()],
    };
    await sessions.save(record);
    const restored = new PinnedInstructions();
    restored.restore((await sessions.load(record.id))?.pinned);
    expect(restored.list().map((pin) => pin.text)).toEqual(['Always run the linter']);
  });

  it('keeps the user’s own pins ahead of automatic ones when space runs out', () => {
    const pins = new PinnedInstructions();
    pins.add('USER RULE keep this one', 'user');
    for (let i = 0; i < 20; i++) pins.add(`automatic rule number ${i} ${'padding '.repeat(10)}`, 'auto');
    expect(pins.render(120)).toContain('USER RULE keep this one');
  });

  it('do not let the model crowd out the list', () => {
    const pins = new PinnedInstructions();
    for (let i = 0; i < 30; i++) pins.add(`user rule ${i}`, 'user');
    expect('refused' in pins.add('model rule', 'model')).toBe(true);
  });
});

describe('lessons chosen by relevance', () => {
  it('shows every lesson while they all fit', () => {
    const store = LessonStore.create('/w/a');
    store.add('Always use pnpm', 'manual');
    store.add('Deploy with make release', 'manual');
    expect(store.render(600, 'anything')).toContain('pnpm');
    expect(store.render(600, 'anything')).toContain('make release');
  });

  it('picks the lessons that bear on the request when they do not', () => {
    const store = LessonStore.create('/w/b');
    store.add('Deploy only with make release, never with npm publish', 'manual');
    for (let i = 0; i < 30; i++) store.add(`Unrelated styling rule number ${i} about indentation widths`, 'manual');
    const block = store.render(80, 'please deploy the release');
    expect(block).toContain('make release');
  });

  it('replaces a lesson the user has reversed', () => {
    const store = LessonStore.create('/w/c');
    store.add('Never use npm', 'manual');
    store.add('Use npm', 'manual');
    expect(store.list().map((lesson) => lesson.text)).toEqual(['Use npm']);
  });

  it('scores across scripts', () => {
    expect(relevance(terms('缓存键'), '我们决定缓存键必须包含租户')).toBeGreaterThan(0);
  });
});
