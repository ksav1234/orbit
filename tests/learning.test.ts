import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { Agent } from '../src/agent/agent.js';
import { Planner } from '../src/agent/planner.js';
import { ProjectFacts, classifyCommand, unavailableReason } from '../src/agent/facts.js';
import { buildToolRegistry } from '../src/tools/index.js';
import { PermissionManager } from '../src/permissions/manager.js';
import { Sandbox } from '../src/permissions/sandbox.js';
import { SessionManager } from '../src/sessions/manager.js';
import { ConfigSchema } from '../src/config/schema.js';
import { createProvider } from '../src/providers/factory.js';
import { detectWorkspace } from '../src/tools/project.js';
import { makeTempWorkspace, removeTempWorkspace, writeFiles } from './helpers.js';
import { startMockProvider, type MockProviderServer, type ScriptedTurn } from './mock-provider.js';

let workspace = '';
let home = '';
let server: MockProviderServer | null = null;

beforeEach(async () => {
  workspace = await makeTempWorkspace('orbit-learn-ws-');
  home = await makeTempWorkspace('orbit-learn-home-');
  process.env.ORBIT_HOME = home;
});
afterEach(async () => {
  await server?.close();
  server = null;
  delete process.env.ORBIT_HOME;
  await removeTempWorkspace(workspace);
  await removeTempWorkspace(home);
});

async function makeAgent(turns: ScriptedTurn[]) {
  server = await startMockProvider(turns);
  const config = ConfigSchema.parse({
    permissions: { write: 'allow', shell: 'allow' },
    optimizer: { enabled: false },
    verify: { enabled: false },
  });
  const agent = new Agent({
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
    sandbox: new Sandbox({ root: workspace }),
    permissions: new PermissionManager({ policy: config.permissions }),
    registry: buildToolRegistry({ extraTools: [] }),
    planner: new Planner(),
    workspace: await detectWorkspace(workspace),
    sessions: new SessionManager(),
    providerLabel: 'Mock',
  });
  await agent.initialize();
  return agent;
}

/** The tool results the model was sent, as text. */
function toolResultsSent(): string[] {
  return server!.requests.flatMap((request) =>
    (request.messages ?? []).filter((m: { role: string }) => m.role === 'tool').map((m: { content: string }) => m.content),
  );
}

describe('recognising workflow commands', () => {
  it('classifies test, type-check, lint, format and build commands', () => {
    expect(classifyCommand('npm test')).toBe('test');
    expect(classifyCommand('pnpm run typecheck')).toBe('typecheck');
    expect(classifyCommand('cd web && npm run lint')).toBe('lint');
    expect(classifyCommand('CI=1 npx vitest run')).toBe('test');
    expect(classifyCommand('ruff format .')).toBe('format');
    expect(classifyCommand('cargo build --release')).toBe('build');
  });

  it('ignores anything that is not plainly a workflow command', () => {
    expect(classifyCommand('echo npm test')).toBeNull();
    expect(classifyCommand('npm test | tee log.txt')).toBeNull();
    expect(classifyCommand('ls -la')).toBeNull();
  });

  it('tells a missing command from a failing one', () => {
    expect(unavailableReason('npm ERR! Missing script: "lint"')).toBe('no such script in package.json');
    expect(unavailableReason("'ruff' is not recognized as an internal or external command")).toBe('not installed');
    expect(unavailableReason('FAIL src/a.test.ts\n  expected 1 to be 2')).toBeNull();
  });
});

describe('project facts', () => {
  it('remember what works between sessions, and render it for the prompt', async () => {
    const first = ProjectFacts.create(workspace);
    await first.load();
    first.observe({ command: 'npm test', role: 'test', status: 'works', durationMs: 12_000, source: 'verify' });
    first.observe({ command: 'npm run lint', role: 'lint', status: 'unavailable', note: 'no such script in package.json', source: 'command' });
    await first.save();

    const second = ProjectFacts.create(workspace);
    await second.load();
    const block = second.render();
    expect(block).toContain('`npm test` works');
    expect(block).toContain('`npm run lint` does not work here');
  });

  it('only change the prompt when an outcome actually changes', () => {
    const facts = ProjectFacts.create(workspace);
    facts.observe({ command: 'npm test', role: 'test', status: 'works', source: 'command' });
    const revision = facts.revision;
    facts.observe({ command: 'npm test', role: 'test', status: 'works', source: 'command' });
    expect(facts.revision).toBe(revision);
    expect(facts.list()[0]?.confirmations).toBe(2);
  });

  it('merge what two windows learned', async () => {
    const a = ProjectFacts.create(workspace);
    const b = ProjectFacts.create(workspace);
    await a.load();
    await b.load();
    a.observe({ command: 'npm test', role: 'test', status: 'works', source: 'command' });
    await a.save();
    b.observe({ command: 'npm run build', role: 'build', status: 'works', source: 'command' });
    await b.save();
    const fresh = ProjectFacts.create(workspace);
    await fresh.load();
    expect(fresh.count).toBe(2);
  });

  it('are learned from a command the agent runs, and shown next session', async () => {
    await writeFiles(workspace, {
      'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }),
    });
    const agent = await makeAgent([
      { toolCalls: [{ name: 'execute_command', arguments: { command: 'npm test' } }] },
      { text: 'Tests pass.' },
    ]);
    await agent.send('run the tests');
    expect(agent.factStore?.list().map((fact) => [fact.command, fact.status])).toEqual([['npm test', 'works']]);
    // Rebuilt at the end of the turn, so the next request already knows.
    expect(agent.context.getSystemPrompt()).toContain('`npm test` works');

    await server!.close();
    const next = await makeAgent([{ text: 'hi' }]);
    expect(next.context.getSystemPrompt()).toContain('`npm test` works');
  }, 60_000);
});

describe('spotting the agent going in circles', () => {
  it('tells the model when the same call keeps failing the same way', async () => {
    const missing = { name: 'read_file', arguments: { path: 'does-not-exist.ts' } };
    const agent = await makeAgent([
      { toolCalls: [missing] },
      { toolCalls: [missing] },
      { toolCalls: [missing] },
      { text: 'Giving up on that file.' },
    ]);
    const notices: string[] = [];
    agent.subscribe((event) => {
      if (event.type === 'notice') notices.push(event.message);
    });
    await agent.send('read it');

    const results = toolResultsSent();
    const last = results.at(-1)!;
    expect(results[0]).not.toContain('[Orbit] This exact');
    expect(last).toContain('failed 3 times this turn');
    expect(notices.some((message) => message.includes('failed the same way 3 times'))).toBe(true);
  });

  it('notices the same tool failing the same way with different arguments', async () => {
    const agent = await makeAgent([
      { toolCalls: [{ name: 'read_file', arguments: { path: 'a.ts' } }] },
      { toolCalls: [{ name: 'read_file', arguments: { path: 'b.ts' } }] },
      { toolCalls: [{ name: 'read_file', arguments: { path: 'c.ts' } }] },
      { text: 'None of them exist.' },
    ]);
    await agent.send('read them');
    const results = toolResultsSent();
    // Different files, so not the exact same call…
    expect(results.every((content) => !content.includes('This exact read_file call'))).toBe(true);
    // …but the same failure three times over.
    expect(results.at(-1)).toContain('even with different arguments');
  });

  it('leaves a successful call alone', async () => {
    await writeFiles(workspace, { 'a.ts': 'export const a = 1;\n' });
    const read = { name: 'read_file', arguments: { path: 'a.ts' } };
    const agent = await makeAgent([{ toolCalls: [read] }, { toolCalls: [read] }, { text: 'done' }]);
    await agent.send('read twice');
    expect(toolResultsSent().every((content) => !content.includes('[Orbit]'))).toBe(true);
  });
});
