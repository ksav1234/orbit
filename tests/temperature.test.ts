import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { Agent } from '../src/agent/agent.js';
import { Planner } from '../src/agent/planner.js';
import type { AgentEvent } from '../src/agent/loop.js';
import { allowedTemperature } from '../src/providers/compatible.js';
import { buildToolRegistry } from '../src/tools/index.js';
import { PermissionManager } from '../src/permissions/manager.js';
import { Sandbox } from '../src/permissions/sandbox.js';
import { SessionManager } from '../src/sessions/manager.js';
import { ConfigSchema } from '../src/config/schema.js';
import { createProvider } from '../src/providers/factory.js';
import { detectWorkspace } from '../src/tools/project.js';
import { makeTempWorkspace, removeTempWorkspace } from './helpers.js';
import { startMockProvider, type MockProviderServer, type ScriptedTurn } from './mock-provider.js';

let workspace = '';
let home = '';
let server: MockProviderServer | null = null;

beforeEach(async () => {
  workspace = await makeTempWorkspace('orbit-temp-ws-');
  home = await makeTempWorkspace('orbit-temp-home-');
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
  const config = ConfigSchema.parse({ optimizer: { enabled: false }, agent: { maxRetries: 0 } });
  const agent = new Agent({
    provider: createProvider({
      config: {
        id: 'kimi', label: 'Kimi', kind: 'openai-compatible', baseURL: server.baseURL,
        model: 'kimi-k3', models: ['kimi-k3'], headers: {}, supportsTools: true, supportsVision: false,
      },
      apiKey: 'sk-mock-key-1234567890',
      model: 'kimi-k3',
    }),
    model: 'kimi-k3',
    config,
    sandbox: new Sandbox({ root: workspace }),
    permissions: new PermissionManager({ policy: config.permissions }),
    registry: buildToolRegistry(),
    planner: new Planner(),
    workspace: await detectWorkspace(workspace),
    sessions: new SessionManager(),
    providerLabel: 'Kimi',
  });
  await agent.initialize();
  const events: AgentEvent[] = [];
  agent.subscribe((event) => events.push(event));
  return { agent, events };
}

const kimiRefusal: ScriptedTurn = {
  httpStatus: 400,
  body: JSON.stringify({
    error: { message: 'invalid temperature: only 1 is allowed for this model', type: 'invalid_request_error' },
  }),
};

describe('models that only accept one temperature', () => {
  it('reads what the error allows', () => {
    expect(allowedTemperature('invalid temperature: only 1 is allowed for this model', 0.2)).toBe(1);
    expect(allowedTemperature('temperature must be between 0 and 1', 1.5)).toBe(1);
    expect(allowedTemperature("Unsupported parameter: 'temperature' is not supported with this model.", 0.2)).toBeNull();
    expect(allowedTemperature('context length exceeded', 0.2)).toBeUndefined();
  });

  it('retries with the allowed value, then keeps using it', async () => {
    const { agent } = await makeAgent([kimiRefusal, { text: 'Hello!' }, { text: 'Again.' }]);
    await agent.send('hi');
    await agent.send('hi again');

    const temperatures = server!.requests.map((request) => request.temperature);
    // Refused once, then 1 for the retry and for every later request.
    expect(temperatures).toEqual([0.2, 1, 1]);
    expect(agent.context.messages().at(-1)?.content).toBe('Again.');
  });
});

describe('a request the provider refuses', () => {
  it('ends the turn, so the UI does not stay on "Thinking"', async () => {
    const { agent, events } = await makeAgent([
      { httpStatus: 400, body: JSON.stringify({ error: { message: 'something else is wrong' } }) },
    ]);
    await agent.send('hi');
    const types = events.map((event) => event.type);
    expect(types).toContain('error');
    expect(types.at(-1)).toBe('turn-end');
  });
});
