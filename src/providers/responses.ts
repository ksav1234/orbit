import { OrbitError } from '../util/errors.js';
import { OpenAICompatibleProvider } from './compatible.js';
import { httpErrorFor, parseSSE, rawRequest } from './http.js';
import { collectStream, contentToText, type ChatRequest, type ChatResponse, type StreamEvent, type ToolCall } from './provider.js';

function responseInput(request: ChatRequest): unknown[] {
  const input: unknown[] = [];
  for (const message of request.messages) {
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.toolCallId, output: contentToText(message.content) });
      continue;
    }
    const content = message.role === 'user' && Array.isArray(message.content)
      ? message.content.map(part => part.type === 'text' ? { type: 'input_text', text: part.text }
        : { type: 'input_image', image_url: 'data:' + part.mediaType + ';base64,' + part.data })
      : contentToText(message.content);
    if (content.length) input.push({ role: message.role, content });
    for (const call of message.toolCalls ?? []) {
      input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) });
    }
  }
  return input;
}

/** Stateless Responses requests. Keep Orbit's own history and approval loop. */
export class ResponsesProvider extends OpenAICompatibleProvider {
  override async probeContextWindow(): Promise<undefined> { return undefined; }

  override chat(request: ChatRequest): Promise<ChatResponse> {
    return collectStream(this.stream(request), request.model);
  }

  override async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const response = await rawRequest({
      providerName: this.name, url: this.baseURL + '/responses', headers: this.headers(), signal: request.signal,
      body: {
        model: request.model, store: false, stream: true, input: responseInput(request),
        max_output_tokens: request.maxTokens,
        tools: request.tools?.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })),
        tool_choice: request.toolChoice,
      },
    });
    if (!response.ok) throw await httpErrorFor(response, this.name);
    let text = '';
    for await (const event of parseSSE(response, request.signal)) {
      if (event.data === '[DONE]') break;
      const data = JSON.parse(event.data);
      if (data.type === 'response.output_text.delta' || data.type === 'response.refusal.delta') {
        text += data.delta;
        yield { type: 'text', delta: data.delta };
      }
      if (data.type === 'response.failed' || data.type === 'error') {
        throw new OrbitError('Responses API failed to complete the turn.', { kind: 'provider' });
      }
      if (!['response.completed','response.incomplete'].includes(data.type)) continue;
      const result = data.response;
      const calls: ToolCall[] = [];
      const incomplete = data.type === 'response.incomplete';
      let finalText = '';
      for (const item of result.output ?? []) {
        if (item.type === 'message') {
          for (const part of item.content ?? []) finalText += part.text ?? part.refusal ?? '';
        }
        if (!incomplete && item.type === 'function_call') {
          let args: Record<string, unknown>;
          try {
            args = JSON.parse(item.arguments);
            if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error();
          } catch { args = { __orbit_unparsed_arguments: true }; }
          calls.push({ id: item.call_id, name: item.name, arguments: args });
        }
      }
      const u = result.usage;
      const finishReason = incomplete ? result.incomplete_details?.reason === 'max_output_tokens' ? 'length' : 'content_filter'
        : calls.length ? 'tool_calls' : 'stop';
      yield { type: 'done', finishReason, response: {
        model: request.model, text: finalText || text, finishReason, toolCalls: calls,
        usage: u ? { promptTokens: u.input_tokens, completionTokens: u.output_tokens, totalTokens: u.total_tokens,
          reasoningTokens: u.output_tokens_details?.reasoning_tokens, cachedTokens: u.input_tokens_details?.cached_tokens } : undefined,
      } };
      return;
    }
    throw new OrbitError('Responses stream ended prematurely.', { kind: 'provider', retryable: true });
  }
}
