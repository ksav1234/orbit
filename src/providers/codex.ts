import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../util/process.js';
import { CancelledError, OrbitError } from '../util/errors.js';
import { contentToText, type AIProvider, type ChatRequest, type ChatResponse, type StreamEvent, type Usage } from './provider.js';

export function codexResponse(stdout: string, model: string): ChatResponse {
  let text = '';
  let usage: Usage | undefined;
  let complete = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); }
    catch { throw new OrbitError('Unexpected output from Codex CLI.', { kind: 'provider' }); }
    if (event.type === 'turn.failed' || event.type === 'error') {
      throw new OrbitError('Codex request failed. Check codex login status and your model selection.', { kind: 'provider' });
    }
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text;
    if (event.type === 'turn.completed') {
      complete = true;
      const u = event.usage;
      if (u) usage = { promptTokens: u.input_tokens, completionTokens: u.output_tokens,
        totalTokens: u.input_tokens + u.output_tokens, cachedTokens: u.cached_input_tokens,
        reasoningTokens: u.reasoning_output_tokens };
    }
  }
  if (!complete || !text?.trim()) throw new OrbitError('Codex ended without a complete response.', { kind: 'provider' });
  return { text, usage, finishReason: 'stop', toolCalls: [], model };
}

export class CodexProvider implements AIProvider {
  readonly name = 'Codex (ChatGPT)';
  constructor(readonly id: string, readonly model: string, private readonly window = 64_000) {}
  supportsTools() { return false; }
  supportsVision() { return false; }
  contextWindow() { return this.window; }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (request.signal?.aborted) throw new CancelledError();
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-codex-'));
    try {
      // Each call receives only the conversation Orbit selected. Leave workspace actions to Orbit.
      const prompt = [
        'Respond as the assistant in this conversation. Use only the Orbit text tool protocol for tools. Do not invoke local tools.',
        JSON.stringify(request.messages.map(m => ({role: m.role, content: contentToText(m.content)}))),
      ].join('\n');
      const args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config',
        '--sandbox', 'read-only', '--web-search', 'disabled', '--disable', 'shell_tool', '--disable', 'multi_agent'];
      if (request.model !== 'default') args.push('--model', request.model);
      const env = { ...process.env };
      delete env.OPENAI_API_KEY;
      delete env.CODEX_API_KEY;
      const result = await runCommand({ command: 'codex', args: [...args, '-'], cwd, env,
        input: prompt, signal: request.signal, timeoutMs: 600_000, maxOutputChars: 4_000_000 });
      if (result.cancelled) throw new CancelledError();
      if (result.code !== 0 || result.truncated || result.timedOut) {
        throw new OrbitError('Codex CLI failed. Check the CLI version, model and orbit login codex.', { kind: 'provider' });
      }
      return codexResponse(result.stdout, request.model);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  async *stream(request: ChatRequest): AsyncIterable<StreamEvent> {
    const response = await this.chat(request);
    yield { type: 'text', delta: response.text };
    yield { type: 'done', finishReason: response.finishReason, response };
  }
}
