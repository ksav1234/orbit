import { spawn } from 'node:child_process';
import type { ConfigManager } from '../config/manager.js';
import type { ProviderConfig } from '../config/schema.js';
import { prepareSpawn } from '../util/process.js';
import { OrbitError } from '../util/errors.js';
import { print } from './prompt.js';

type Client = 'codex' | 'claude';
type Launch = (client: Client, args: string[]) => Promise<number>;

// Keep the browser, callback, device code and token store entirely in the official client.
export const launch: Launch = async (client, args) => {
  const command = prepareSpawn(client, args);
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      stdio: 'inherit', windowsVerbatimArguments: command.verbatim,
    });
    child.once('error', () => reject(new OrbitError(
      `Could not start ${client}. Install its official CLI and check your PATH.`, { kind: 'config' })));
    child.once('close', code => resolve(code ?? 130));
  });
};

export async function login(config: ConfigManager, client: Client, device = false, run: Launch = launch): Promise<ProviderConfig | 'handoff'> {
  const existing = config.getProvider('codex');
  if (client === 'codex' && existing && existing.kind !== 'codex-cli') {
    throw new OrbitError('Provider ID codex is already used. Rename that provider before connecting.', { kind: 'config' });
  }
  print(`Follow the browser link shown by ${client}. Return here after signing in.`);
  const args = client === 'claude' ? ['auth', 'login'] : device ? ['login', '--device-auth'] : ['login'];
  if (await run(client, args) !== 0) throw new OrbitError('Sign-in cancelled or unsuccessful.', { kind: 'auth' });
  if (client === 'claude') {
    print('Signed in to Claude Code. Run orbit claude to work in Claude Code. Orbit uses an Anthropic API key for its own tools.');
    return 'handoff';
  }
  if (await run('codex', ['login', 'status']) !== 0) {
    throw new OrbitError('Codex could not confirm the login. Run orbit login codex again.', { kind: 'auth' });
  }
  const provider: ProviderConfig = existing ?? {
    id: 'codex', label: 'Codex (ChatGPT)', kind: 'codex-cli',
    baseURL: 'codex://local', model: 'default', models: ['default'], headers: {},
  };
  await config.addProvider(provider);
  await config.useProvider(provider.id);
  print('Connected to Codex. Run orbit to start.');
  return provider;
}
