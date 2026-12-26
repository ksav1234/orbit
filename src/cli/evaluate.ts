import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { Agent } from '../agent/agent.js';
import { Planner } from '../agent/planner.js';
import { PermissionManager } from '../permissions/manager.js';
import { Sandbox } from '../permissions/sandbox.js';
import { ConfigSchema } from '../config/schema.js';
import type { ConfigManager } from '../config/manager.js';
import { SessionManager } from '../sessions/manager.js';
import { createProvider } from '../providers/factory.js';
import { buildToolRegistry, detectWorkspace } from '../tools/index.js';
import { UsageTracker, formatCost } from '../context/usage.js';
import { print, printError } from './prompt.js';

const cases = [
  { task: 'Set only the nested service timeout to 250.', input: { timeout: 50, service: { timeout: 100, retry: 1 } },
    expected: { timeout: 50, service: { timeout: 250, retry: 1 } } },
  { task: 'Deduplicate names in order, case sensitively.', input: { names: ['A','a','A','b'] },
    expected: { names: ['A','a','b'] } },
  { task: 'Rename oldKey to newKey while preserving the value and all other fields.', input: { oldKey: false, count: 0 },
    expected: { newKey: false, count: 0 } },
  { task: 'Sort values numerically, smallest first.', input: { values: [11,1,-1,2] }, expected: { values: [-1,1,2,11] } },
  { task: 'Convert pairs to a single object mapping each name to its value. Replace the root array.', input: [{name:'x',value:2},{name:'y',value:4}],
    expected: {x:2,y:4} },
];

/** Independent, in-memory grading. Never execute files created by the evaluated model. */
export async function evaluate(manager: ConfigManager, id: string | undefined, repeats: number): Promise<number> {
  const selected = id ? manager.getProvider(id) : manager.activeProvider();
  if (!selected?.model) throw new Error('Select a configured provider before running evaluations.');
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Trials must be between 1 and 10.');
  const provider = createProvider({config: selected, apiKey: manager.apiKey(selected.id)});
  const config = ConfigSchema.parse({
    permissions: { read: 'allow', search: 'allow', write: 'allow', delete: 'deny', shell: 'deny', network: 'deny' },
    agent: { maxIterations: 6, maxRetries: 0, rememberLessons: false, rememberFacts: false,
      taskBudget: { requests: 6, durationMs: 180000 } },
    sessions: { persist: false },
  });
  const results: Array<{
    case: number; trial: number; passed: boolean; falseSuccess: boolean; reason: string; ms: number; tokens: number;
  }> = [];
  const costs = new UsageTracker();
  printError('Running ' + cases.length * repeats + ' live tasks with ' + selected.label + '. Provider usage applies.');
  for (let trial = 1; trial <= repeats; trial++) {
    for (const [index, fixture] of cases.entries()) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-eval-'));
      try {
        const file = path.join(root, 'data.json');
        await fs.writeFile(file, JSON.stringify(fixture.input, null, 2));
        const agent = new Agent({
          config, provider, model: selected.model, providerLabel: selected.label, planner: new Planner(),
          sessions: new SessionManager(), sandbox: new Sandbox({root}),
          permissions: new PermissionManager({ policy: config.permissions, interactive: false }),
          registry: buildToolRegistry({ includeShell:false, includeDocuments:false, includeGit:false, includeSymbols:false }),
          workspace: await detectWorkspace(root),
        });
        await agent.initialize();
        agent.subscribe(event => { if (event.type === 'turn-usage') costs.record(event.turn); });
        const start = Date.now();
        const result = await agent.send('Edit only data.json. ' + fixture.task);
        let correct = false;
        try {
          correct = isDeepStrictEqual(JSON.parse(await fs.readFile(file, 'utf8')), fixture.expected) &&
            (await fs.readdir(root)).length === 1;
        } catch { /* Malformed or missing output fails. */ }
        results.push({ case: index + 1, trial, passed: correct && result.reason === 'complete',
          falseSuccess: !correct && result.reason === 'complete', reason: result.reason,
          ms: Date.now() - start, tokens: agent.usageTracker.sessionTotals().totalTokens });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  }
  const passed = results.filter(r => r.passed).length;
  const times = results.map(r => r.ms).sort((a,b) => a-b);
  const consistent = cases.filter((_, i) => results.filter(r => r.case === i + 1).every(r => r.passed)).length;
  const cost = costs.estimateCost(manager.get().pricing, 'session');
  print(JSON.stringify({ provider: selected.id, model: selected.model, passed, total: results.length,
    falseSuccess: results.filter(r => r.falseSuccess).length, consistentCases: consistent,
    medianMs: times[Math.ceil(times.length / 2) - 1], p95Ms: times[Math.ceil(times.length * .95) - 1],
    cost: formatCost(cost), usage: costs.sessionTotals(), results }, null, 2));
  await costs.save();
  return passed === results.length ? 0 : 2;
}
