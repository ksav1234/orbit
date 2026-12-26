import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FileReadTracker } from '../src/tools/tracker.js';
import { login } from '../src/cli/login.js';
import { ConfigManager } from '../src/config/manager.js';
import { McpServerSchema } from '../src/config/schema.js';
import { McpClient } from '../src/mcp/client.js';
import { CodexProvider, codexResponse } from '../src/providers/codex.js';
import { createProvider } from '../src/providers/factory.js';
import { UsageTracker, formatCost } from '../src/context/usage.js';
import { TaskBudget } from '../src/agent/budget.js';
import { semanticTool } from '../src/tools/semantic.js';
import { loadCustomCommands } from '../src/cli/custom-commands.js';
import { makeTempWorkspace, makeToolContext, removeTempWorkspace, writeFiles } from './helpers.js';

let root: string;
beforeEach(async () => {
  root = await makeTempWorkspace();
  vi.stubEnv('ORBIT_HOME', root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await removeTempWorkspace(root);
});

describe('official client authentication', () => {
  it('checks the Codex login before activating a keyless provider', async () => {
    const config = new ConfigManager();
    await config.load();
    const run = vi.fn(async () => 0);
    await login(config, 'codex', true, run);
    expect(run.mock.calls).toEqual([['codex', ['login', '--device-auth']], ['codex', ['login', 'status']]]);
    const restored = new ConfigManager();
    await restored.load();
    expect(restored.apiKey('codex')).toBeFalsy();
    expect(createProvider({ config: restored.activeProvider()! })).toBeInstanceOf(CodexProvider);
  });
  it('leaves settings untouched after cancellation and Claude handoff', async () => {
    const config = new ConfigManager();
    await config.load();
    await expect(login(config, 'codex', false, async () => 1)).rejects.toThrow(/unsuccessful/);
    const run = vi.fn(async () => 0);
    expect(await login(config, 'claude', false, run)).toBe('handoff');
    expect(run).toHaveBeenCalledWith('claude', ['auth', 'login']);
    expect(config.listProviders()).toEqual([]);
  });
  it('requires a completed turn and tracks token usage', () => {
    const output = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
    expect(() => codexResponse(output, 'default')).toThrow();
    const done = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 7 } });
    expect(codexResponse(output + '\n' + done, 'default')).toMatchObject({ text: 'done', usage: { totalTokens: 27 } });
  });
});

it('detects same-size changes with matching timestamps', async () => {
  const file = path.join(root,'x.ts');
  await fs.writeFile(file,'new');
  const tracker = new FileReadTracker();
  tracker.noteRead(file,(await fs.stat(file)).mtimeMs,3,'old');
  expect((await tracker.check(file)).verdict).toBe('stale');
});

it('accounts for shared request, token and currency limits', () => {
  const budget = new TaskBudget({ requests: 2, tokens: 120, currency: 'USD' }, {});
  const first = budget.reserve('a', 'm', 70, 60);
  expect(first.output).toBe(50);
  first.settle({ promptTokens: 70, completionTokens: 10, totalTokens: 80 });
  expect(budget.reserve('b', 'm', 30, 40).output).toBe(10);
  expect(() => budget.reserve('a', 'm', 1, 1)).toThrow(/request/);
  expect(() => new TaskBudget({cost: 1, currency: 'EUR'}, {}).reserve('a','m',1,1)).toThrow(/price/);
  const tracker = new UsageTracker();
  for (const model of ['a', 'b']) tracker.record({at: '', model, provider: 'test', promptTokens: 1e6, completionTokens: 0});
  const cost = tracker.estimateCost({
    a: { inputPerMillion: 1, outputPerMillion: 0, currency: 'USD' },
    b: { inputPerMillion: 2, outputPerMillion: 0, currency: 'EUR' },
  }, 'session');
  expect(formatCost(cost)).toBe('2.00 EUR + 1.00 USD');
});

it('streams Responses and submits function results with the matching call id', async () => {
  const fetcher = vi.fn(async (_url, options) => {
    const request = JSON.parse(options.body);
    expect(request.store).toBe(false);
    expect(request.input.at(-1)).toEqual({ type:'function_call_output',call_id:'call_x',output:'contents' });
    const event = {type:'response.completed',response:{
      output:[{type:'function_call', call_id:'call_y', name:'read_file', arguments:'{"path":"b.ts"}'}],
      usage:{input_tokens: 2,output_tokens:3,total_tokens:5},
    }};
    return new Response('data: ' + JSON.stringify(event) + '\n\n');
  });
  vi.stubGlobal('fetch',fetcher);
  const provider = createProvider({config:{id:'responses',kind:'openai-responses',model:'m',baseURL:'https://example.org/v1',label:'Demo',models:[],headers:{}},apiKey:'test'});
  const result = await provider.chat({model:'m',messages:[
    {role:'assistant',content:'',toolCalls:[{id:'call_x',name:'read_file',arguments:{path:'a.ts'}}]},
    {role:'tool',toolCallId:'call_x',content:'contents'},
  ]});
  expect(result.toolCalls[0]).toEqual({id:'call_y',name:'read_file',arguments:{path:'b.ts'}});
  expect(result.usage?.totalTokens).toBe(5);
});

it('follows HTTP MCP pagination and parses SSE tool results', async () => {
  const fetcher = vi.fn(async (_url, options) => {
    const rpc = JSON.parse(options.body);
    expect(rpc.params._meta['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28');
    const reply = (result: object) => JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
    if (rpc.method === 'tools/call') return new Response('data: ' + reply({ content: [{ type: 'text', text: 'ok' }] }) + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
    return new Response(reply(rpc.params.cursor ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: '2' }));
  });
  vi.stubGlobal('fetch', fetcher);
  const client = new McpClient('test', McpServerSchema.parse({ command: 'https://example.org/mcp', transport: 'http' }));
  expect((await client.start()).map(t => t.name)).toEqual(['a','b']);
  expect((await client.callTool('b', {})).content[0]?.text).toBe('ok');
  await client.stop();
  expect(client.isRunning).toBe(false);
});

it('finds cross-file references and syntax errors using the TS language service', async () => {
  await writeFiles(root, {
    'a.ts': 'export function hello() { return 1 }',
    'b.ts': "import {hello} from './a'; hello()",
    'bad.ts': 'const x = ;',
  });
  const context = makeToolContext({root});
  const refs = await semanticTool.execute(semanticTool.parse({path:'a.ts', action:'references', line:1, column:17}), context);
  expect(refs.content).toContain('b.ts');
  const errors = await semanticTool.execute(semanticTool.parse({path:'bad.ts', action:'diagnostics'}), context);
  expect(errors.content).toContain('Expression expected');
});

it('exposes user-invoked skills without adding their body to other prompts', async () => {
  await writeFiles(root, { '.orbit/skills/review/SKILL.md': '---\nname: review\ndescription: Check work\n---\nInspect changes' });
  expect(await loadCustomCommands([root])).toContainEqual(expect.objectContaining({name: 'skill-review', template:'Inspect changes'}));
});
