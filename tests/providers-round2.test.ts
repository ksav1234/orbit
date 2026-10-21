import { describe, expect, it } from 'vitest';
import { DeepSeekProvider } from '../src/providers/deepseek.js';
import { OpenAIProvider } from '../src/providers/openai.js';
import type { ChatRequest, Message } from '../src/providers/provider.js';

class InspectDeepSeek extends DeepSeekProvider {
  body(request: ChatRequest): Record<string, unknown> {
    return this.buildBody(request, false);
  }
}

class InspectOpenAI extends OpenAIProvider {
  body(request: ChatRequest): Record<string, unknown> {
    return this.buildBody(request, false);
  }
}

const turn: Message[] = [
  { role: 'user', content: 'first' },
  {
    role: 'assistant',
    content: '',
    reasoning: 'old thinking',
    toolCalls: [{ id: 'a', name: 'read_file', arguments: {} }],
  },
  { role: 'tool', content: 'ok', toolCallId: 'a', name: 'read_file' },
  { role: 'user', content: 'second' },
  {
    role: 'assistant',
    content: '',
    reasoning: 'current thinking',
    toolCalls: [{ id: 'b', name: 'read_file', arguments: {} }],
  },
  { role: 'tool', content: 'ok', toolCallId: 'b', name: 'read_file' },
];

describe('provider subclasses', () => {
  it('keeps defaults when an option is explicitly undefined', () => {
    const provider = new OpenAIProvider({ model: 'gpt-4o', baseURL: undefined, id: undefined });
    expect(provider.id).toBe('openai');
    const deepseek = new DeepSeekProvider({ model: 'deepseek-chat', supportsVision: undefined });
    expect(deepseek.supportsVision('deepseek-chat')).toBe(false);
  });
});

describe('DeepSeek reasoning replay', () => {
  it('sends reasoning back only for the current tool turn', () => {
    const body = new InspectDeepSeek({ model: 'deepseek-reasoner' }).body({
      model: 'deepseek-reasoner',
      messages: turn,
    });
    const assistants = (body.messages as Array<Record<string, unknown>>).filter(
      (m) => m.role === 'assistant',
    );
    expect(assistants[0]!.reasoning_content).toBeUndefined();
    expect(assistants[1]!.reasoning_content).toBe('current thinking');
  });

  it('never sends reasoning to other providers', () => {
    const body = new InspectOpenAI({ model: 'gpt-4o' }).body({ model: 'gpt-4o', messages: turn });
    const sent = JSON.stringify(body);
    expect(sent).not.toContain('reasoning_content');
  });
});
