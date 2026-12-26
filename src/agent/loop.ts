import { BudgetExceeded, type TaskBudget } from './budget.js';
import { estimateMessagesTokens, estimateToolTokens } from '../context/tokenizer.js';
import type { AgentConfig, ToolsConfig } from '../config/schema.js';
import type { ContextManager } from '../context/manager.js';
import type { CompactionEvent } from '../context/manager.js';
import type { OptimizationDecision, TokenOptimizer } from '../context/optimizer.js';
import type { TurnUsage } from '../context/usage.js';
import type { PermissionManager, PermissionRequest } from '../permissions/manager.js';
import type {
  AIProvider,
  ChatResponse,
  ContentPart,
  ToolCall,
  Usage,
} from '../providers/provider.js';
import type { Tool, ToolContext, ToolRegistry, ToolResult } from '../tools/registry.js';
import { toolError } from '../tools/registry.js';
import { OrbitError, errorMessage, isCancellation, toFriendlyError } from '../util/errors.js';
import { formatCount } from '../util/format.js';
import { mapConcurrent, retry, withTimeout } from '../util/async.js';
import { createLogger } from '../util/logger.js';
import { parseToolProtocol, toProtocolHistory } from './protocol.js';
import type { PlanStep } from './planner.js';

const log = createLogger('agent:loop');

/** Ceiling for any single tool call, on top of each tool's own timeout. */
const TOOL_HARD_TIMEOUT_MS = 15 * 60_000;
const PARALLEL_READ_LIMIT = 4;

export type TurnEndReason = 'complete' | 'cancelled' | 'max-iterations' | 'error' | 'truncated' | 'verification-failed' | 'budget-exhausted' | 'incomplete';

export type AgentEvent =
  | { type: 'turn-start' }
  | { type: 'request-start'; iteration: number }
  | { type: 'reasoning-delta'; delta: string }
  | { type: 'text-delta'; delta: string }
  | { type: 'assistant-message'; text: string; reasoning?: string }
  | { type: 'tool-start'; call: ToolCall; readOnly: boolean }
  | { type: 'tool-progress'; callId: string; message: string }
  | { type: 'tool-end'; callId: string; name: string; result: ToolResult; durationMs: number }
  | { type: 'tool-denied'; callId: string; name: string; reason: string }
  | { type: 'plan'; steps: PlanStep[] }
  | { type: 'compaction'; event: CompactionEvent }
  | { type: 'usage'; usage: Usage }
  | { type: 'turn-usage'; turn: TurnUsage }
  | { type: 'optimization'; decision: OptimizationDecision }
  | { type: 'retry'; attempt: number; delayMs: number; reason: string }
  | { type: 'notice'; message: string }
  | { type: 'context-window'; tokens: number; source: string; detail: string }
  | { type: 'failover'; from: string; to: string; model: string; reason: string }
  | { type: 'checkpoint'; turn: number; files: number }
  | { type: 'error'; error: OrbitError }
  | { type: 'turn-end'; reason: TurnEndReason; iterations: number };

export interface TurnResult {
  reason: TurnEndReason;
  iterations: number;
  usage: Usage;
  error?: OrbitError;
  verification?: {
    status: 'disabled' | 'skipped' | 'unavailable' | 'passed' | 'failed' | 'cancelled';
    rounds: number;
    checks: Array<{ label: string; status: 'passed' | 'failed' | 'unavailable'; durationMs: number }>;
  };
  rollback?: { status: 'restored' | 'partial' | 'unavailable'; restored: string[]; skipped: Array<{ path: string; reason: string }> };
  changedFiles?: string[];
}

/** Where the loop turns when the active provider will not answer. */
export interface ProviderChoice {
  provider: AIProvider;
  model: string;
  label: string;
}

export interface FailoverGateway {
  /** The next provider to try, or undefined to give up and surface the error. */
  next(error: OrbitError): ProviderChoice | undefined;
  /** Called once a switch is decided, so the session can follow it. */
  onSwitch(to: ProviderChoice, reason: string): void;
}

export interface AgentLoopDeps {
  provider: AIProvider;
  model: string;
  /** Display name for the provider, used in failover messages. */
  providerLabel?: string;
  context: ContextManager;
  registry: ToolRegistry;
  permissions: PermissionManager;
  config: AgentConfig;
  budget?: TaskBudget;
  /** Adaptive token budgeting. Omit to use the configured limits as-is. */
  optimizer?: TokenOptimizer;
  /** Recent completion sizes, used to right-size the response budget. */
  usageStats?: {
    averageCompletion(): number;
    peakCompletion(): number;
    /** Thinking sizes, which share the output budget with the answer. */
    averageReasoning?(): number;
    peakReasoning?(): number;
    /** Whether the last request was cut off by its own budget. */
    lastWasTruncated?(): boolean;
    requests(): number;
  };
  /** Builds a fresh ToolContext for each call (carries the abort signal). */
  createToolContext(
    signal: AbortSignal,
    progress: (message: string) => void,
    limits?: Partial<ToolsConfig>,
  ): ToolContext;
  emit(event: AgentEvent): void;
  /** Used by context compaction to fold old turns into a written summary. */
  summarize?: (transcript: string, signal?: AbortSignal) => Promise<string>;
  onToolExecuted?(name: string, result: ToolResult, args?: unknown): void;
  /**
   * Lifecycle hooks around tool execution. `beforeTool` may veto the call by
   * returning a reason, which is reported to the model as a denial.
   */
  /**
   * Somewhere else to ask when the active provider will not answer. Consulted
   * only after retries are exhausted, and only for failures a different
   * provider could plausibly succeed at.
   */
  failover?: FailoverGateway;
  hooks?: {
    beforeTool(call: ToolCall, args: unknown, signal: AbortSignal): Promise<string | undefined>;
    afterTool(call: ToolCall, args: unknown, result: ToolResult, signal: AbortSignal): Promise<void>;
  };
}

/**
 * The controlled agent loop: model → tool calls → permission → execution →
 * results → model, until the model stops asking for tools.
 */
export class AgentLoop {
  private readonly deps: AgentLoopDeps;
  private readonly usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  /** Who is answering right now. Changes only through failover. */
  private active: { provider: AIProvider; model: string; label: string };
  /** Retries spent widening the output budget within this turn. */
  private outputLimitRetries = 0;
  /**
   * A budget the optimizer must not shrink below, set after a truncation. The
   * optimizer sizes from observation; this is the one case where the loop knows
   * better than the observation does.
   */
  private forcedBudget: number | undefined;
  /** Response budget granted for the request currently in flight. */
  private responseBudget: number;
  /** Whether this run emits its own turn-end. */
  private announceEnd = true;
  /**
   * Failed calls seen in this turn (including its repair rounds), by exact
   * call and by tool + error, to notice the agent going in circles.
   */
  private readonly failures = new Map<string, number>();
  private readonly failuresByTool = new Map<string, number>();

  constructor(deps: AgentLoopDeps) {
    this.deps = deps;
    this.responseBudget = deps.config.maxTokens;
    this.active = {
      provider: deps.provider,
      model: deps.model,
      label: deps.providerLabel ?? deps.provider.name,
    };
  }

  /** Who answered, which is not always who was asked. */
  activeProvider(): { provider: AIProvider; model: string; label: string } {
    return this.active;
  }

  /**
   * Run until the model stops calling tools.
   *
   * `announceEnd: false` lets a caller that does more work after the loop
   * (verify-and-repair) emit the one turn-end itself; otherwise the UI would
   * go idle while checks are still running. Repair rounds also pass
   * `announceStart: false`, so one user turn is one turn-start.
   */
  async run(
    signal: AbortSignal,
    options: { announceStart?: boolean; announceEnd?: boolean } = {},
  ): Promise<TurnResult> {
    const { emit, config } = this.deps;
    this.announceEnd = options.announceEnd ?? true;
    if (options.announceStart ?? true) emit({ type: 'turn-start' });

    let iterations = 0;

    try {
      while (iterations < config.maxIterations) {
        if (signal.aborted) return this.finish('cancelled', iterations);
        iterations++;

        const decision = this.optimize();
        const beforeCompaction = this.deps.context.length;
        await this.maybeCompact(signal, decision?.compactFirst ?? false);
        if (signal.aborted) return this.finish('cancelled', iterations);
        // The grant was sized against the window before compaction freed room;
        // sizing it again avoids a near-zero max_tokens after a squeeze.
        if (decision?.compactFirst || this.deps.context.length !== beforeCompaction) this.optimize();

        emit({ type: 'request-start', iteration: iterations });

        const startedAt = Date.now();
        const response = await this.requestModel(signal);
        if (signal.aborted || response.finishReason === 'cancelled') {
          if (response.text.trim()) {
            this.deps.context.addAssistantMessage(response.text, []);
            emit({ type: 'assistant-message', text: response.text });
          }
          return this.finish('cancelled', iterations);
        }

        if (response.usage) {
          this.accumulateUsage(response.usage);
          emit({
            type: 'turn-usage',
            turn: {
              at: new Date().toISOString(),
              model: this.active.model,
              provider: this.active.label,
              promptTokens: response.usage.promptTokens,
              completionTokens: response.usage.completionTokens,
              cachedTokens: response.usage.cachedTokens,
              reasoningTokens: response.usage.reasoningTokens,
              budgetTokens: this.responseBudget,
              truncated: response.finishReason === 'length',
              durationMs: Date.now() - startedAt,
            },
          });
          emit({ type: 'usage', usage: { ...this.usage } });
        }

        const { text, calls, protocolErrors } = this.extractToolCalls(response);

        if (calls.length === 0) {
          // Checked before the message is recorded: a think that consumed the
          // whole grant produced nothing worth keeping, and asking again with a
          // bigger budget beats handing back an empty turn for the user to prod
          // with "continue".
          if (response.finishReason === 'length' && this.shouldWidenAndRetry(text)) {
            const previous = this.responseBudget;
            this.outputLimitRetries += 1;
            this.forcedBudget = Math.max(previous * 2, previous + 4_096);
            emit({
              type: 'notice',
              message: `Output limit reached at ${formatCount(previous)} tokens with nothing but thinking to show. Retrying with ${formatCount(this.forcedBudget)}.`,
            });
            continue;
          }

          this.deps.context.addAssistantMessage(text, []);
          emit({ type: 'assistant-message', text, reasoning: response.reasoning });

          if (protocolErrors.length > 0) {
            // The model tried to call a tool and got the format wrong; tell it.
            this.deps.context.addSystemNote(
              `Your tool block could not be parsed: ${protocolErrors.join('; ')}. Re-send it using the exact protocol format.`,
            );
            continue;
          }

          if (response.finishReason === 'length') {
            emit({
              type: 'notice',
              message: 'The response hit the model output limit and may be incomplete.',
            });
            return this.finish('truncated', iterations);
          }
          if (response.finishReason === 'error' || response.finishReason === 'content_filter' || !text.trim()) {
            emit({ type: 'notice', message: 'Provider stopped without a complete answer.' });
            return this.finish('incomplete', iterations);
          }
          return this.finish('complete', iterations);
        }

        // Reasoning is kept only on tool-call turns, where some providers
        // (DeepSeek) require it replayed for the rest of the turn.
        this.deps.context.addAssistantMessage(text, calls, response.reasoning);
        if (text.trim()) emit({ type: 'assistant-message', text, reasoning: response.reasoning });

        const outcome = await this.executeCalls(calls, signal);
        if (outcome === 'cancelled') return this.finish('cancelled', iterations);
        if (protocolErrors.length > 0) {
          // Added after the results, so it cannot split them from their calls.
          this.deps.context.addSystemNote(
            `Some of your tool blocks could not be parsed and did not run: ${protocolErrors.join('; ')}. Re-send them using the exact protocol format.`,
          );
        }
      }

      this.deps.context.addSystemNote(
        `Stopped after ${config.maxIterations} tool iterations without completing. Summarize what you did and what remains.`,
      );
      emit({
        type: 'notice',
        message: `Reached the ${config.maxIterations}-step limit for one turn. Ask Orbit to continue if it should keep going.`,
      });
      return this.finish('max-iterations', iterations);
    } catch (error) {
      if (error instanceof BudgetExceeded) {
        emit({ type: 'notice', message: error.message });
        return this.finish('budget-exhausted', iterations);
      }
      if (isCancellation(error)) return this.finish('cancelled', iterations);
      const friendly = toFriendlyError(error, { provider: this.active.label });
      log.error('agent loop failed', { message: friendly.message, detail: friendly.detail });
      emit({ type: 'error', error: friendly });
      // The UI leaves its busy state on turn-end, error or not.
      if (this.announceEnd) emit({ type: 'turn-end', reason: 'error', iterations });
      return { reason: 'error', iterations, usage: { ...this.usage }, error: friendly };
    }
  }

  private finish(reason: TurnEndReason, iterations: number): TurnResult {
    if (this.announceEnd) this.deps.emit({ type: 'turn-end', reason, iterations });
    return { reason, iterations, usage: { ...this.usage } };
  }

  private accumulateUsage(usage: Usage): void {
    this.usage.promptTokens += usage.promptTokens;
    this.usage.completionTokens += usage.completionTokens;
    this.usage.totalTokens += usage.totalTokens;
  }

  private nativeToolsAvailable(): boolean {
    // The active provider, which after a failover is not the one in deps.
    return (
      this.active.provider.supportsTools(this.active.model) && this.deps.registry.list().length > 0
    );
  }

  /**
   * Size this request against the window that is actually left, rather than
   * sending the same max_tokens on turn 1 and turn 40.
   */
  private optimize(): OptimizationDecision | null {
    const { optimizer, usageStats, context, registry, config, emit } = this.deps;
    if (!optimizer) {
      this.responseBudget = this.forcedBudget ?? config.maxTokens;
      return null;
    }

    const tools = registry.definitions();
    const budget = context.budget(tools);

    const decision = optimizer.decide({
      window: budget.window,
      used: budget.used,
      configuredMaxTokens: config.maxTokens,
      averageCompletion: usageStats?.averageCompletion() ?? 0,
      peakCompletion: usageStats?.peakCompletion() ?? 0,
      averageReasoning: usageStats?.averageReasoning?.() ?? 0,
      peakReasoning: usageStats?.peakReasoning?.() ?? 0,
      lastTruncated: usageStats?.lastWasTruncated?.() ?? false,
      samples: usageStats?.requests() ?? 0,
    });

    this.responseBudget = this.forcedBudget
      ? Math.max(decision.responseTokens, Math.min(this.forcedBudget, budget.available))
      : decision.responseTokens;
    if (decision.changed) emit({ type: 'optimization', decision });
    return decision;
  }

  /**
   * Whether hitting the output limit is worth another, larger attempt.
   *
   * Only when the model produced nothing usable — a reply that was cut off
   * mid-sentence still has content worth keeping, and re-asking would throw
   * away work and bill for it twice. A think that ate the whole budget produced
   * no answer at all, which is the case worth retrying.
   */
  private shouldWidenAndRetry(text: string): boolean {
    const config = this.deps.optimizer?.getConfig();
    if (!config?.retryOnOutputLimit) return false;
    if (this.outputLimitRetries >= config.maxOutputLimitRetries) return false;
    if (text.trim().length > 0) return false;

    // Room to actually grant more, or there is no point asking again.
    const tools = this.deps.registry.definitions();
    const budget = this.deps.context.budget(tools);
    return budget.available > this.responseBudget + 1_024;
  }

  private async maybeCompact(signal: AbortSignal, force = false): Promise<void> {
    const { context, config, registry, emit } = this.deps;
    const tools = registry.definitions();
    const needed = force || context.needsCompaction(tools);
    if (!config.autoCompact || !needed) return;

    await context.compact({
      tools,
      signal,
      force,
      summarizer: this.deps.summarize,
      onEvent: (event) => emit({ type: 'compaction', event }),
    });
    context.enforceHardLimit(tools);
  }

  /**
   * One streamed model call: retries for transient faults, then a different
   * provider for faults that retrying cannot fix.
   *
   * The conversation itself is provider-agnostic, so a switch mid-turn keeps
   * every message and tool result already gathered. What does change is whether
   * native tool calling is available, so that is recomputed per candidate.
   */
  private async requestModel(signal: AbortSignal): Promise<ChatResponse> {
    for (;;) {
      try {
        return await this.requestOnce(signal);
      } catch (error) {
        if (isCancellation(error) || signal.aborted) throw error;
        if (!(error instanceof OrbitError)) throw error;

        const next = this.deps.failover?.next(error);
        if (!next) throw error;

        const from = this.active.label;
        this.active = next;
        this.deps.failover?.onSwitch(next, error.message);
        this.forcedBudget = undefined;
        this.outputLimitRetries = 0;
        const decision = this.optimize();
        await this.maybeCompact(signal, decision?.compactFirst ?? false);
        this.optimize();
        const budget = this.deps.context.budget(this.nativeToolsAvailable() ? this.deps.registry.definitions() : []);
        const remaining = budget.window - budget.used - (this.nativeToolsAvailable() ? 0
          : estimateToolTokens(this.deps.registry.definitions()));
        if (remaining <= 0) throw new OrbitError('The conversation does not fit the fallback model.', { kind: 'provider' });
        this.responseBudget = Math.min(this.responseBudget, remaining);
        this.deps.emit({
          type: 'failover',
          from,
          to: next.label,
          model: next.model,
          reason: error.message,
        });
      }
    }
  }

  private async requestOnce(signal: AbortSignal): Promise<ChatResponse> {
    const { context, registry, config, emit } = this.deps;
    const { provider, model } = this.active;
    const useNativeTools = this.nativeToolsAvailable();

    return retry(
      async () => {
        // A server that accepts the request and then goes silent (half-open
        // TCP, a hung gateway) would otherwise block the turn forever. The
        // timer is an idle timer: a long answer that keeps streaming is fine.
        const idleMs = config.requestTimeoutMs;
        const attempt = new AbortController();
        const onAbort = () => attempt.abort();
        let stalled = false;
        let waitedMs = idleMs;
        let timer: NodeJS.Timeout | undefined;
        // Reasoning models can think for minutes before their first token,
        // and keep-alive pings are not surfaced as events, so the wait for the
        // first event is longer than the gap allowed between later ones.
        const arm = (first = false) => {
          if (!idleMs) return;
          if (timer) clearTimeout(timer);
          waitedMs = first ? idleMs * 3 : idleMs;
          timer = setTimeout(() => {
            stalled = true;
            attempt.abort();
          }, waitedMs);
        };

        const messages = useNativeTools ? context.messages() : toProtocolHistory(context.messages());
        const tools = registry.definitions();
        if (!useNativeTools && tools.length) {
          const first = messages[0];
          const schemas = 'Orbit tool schemas: ' + JSON.stringify(tools);
          if (first?.role === 'system' && typeof first.content === 'string') {
            messages[0] = { ...first, content: first.content + '\n' + schemas };
          } else messages.unshift({ role: 'system', content: schemas });
        }
        const reservation = this.deps.budget?.reserve(provider.id, model,
          estimateMessagesTokens(messages) + (useNativeTools ? estimateToolTokens(tools) : 0), this.responseBudget);
        if (reservation) this.responseBudget = reservation.output;
        signal.addEventListener('abort', onAbort, { once: true });
        let final: ChatResponse | null = null;
        try {
          arm(true);
          const events = provider.stream({
            model,
            messages,
            tools: useNativeTools ? registry.definitions() : undefined,
            temperature: config.temperature,
            maxTokens: this.responseBudget,
            cachePrefix: this.deps.optimizer?.getConfig().promptCaching ?? false,
            signal: attempt.signal,
          });

          for await (const event of events) {
            arm();
            if (event.type === 'text') emit({ type: 'text-delta', delta: event.delta });
            else if (event.type === 'reasoning') emit({ type: 'reasoning-delta', delta: event.delta });
            else if (event.type === 'done') final = event.response;
          }
        } catch (error) {
          if (!stalled) {
            if (isCancellation(error) || signal.aborted) throw error;
            // Transport failures surface as raw TypeErrors; classify them so
            // they are retried and can trigger failover.
            throw toFriendlyError(error, { provider: this.active.label });
          }
        } finally {
          if (timer) clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
        }

        if (stalled && !signal.aborted) {
          throw new OrbitError(
            `${this.active.label} sent nothing for ${Math.round(waitedMs / 1000)}s.`,
            { kind: 'network', retryable: true },
          );
        }

        if (!final) {
          throw new OrbitError('The provider closed the stream without a response.', {
            kind: 'provider',
            retryable: true,
          });
        }
        reservation?.settle(final.usage);
        return final;
      },
      {
        attempts: config.maxRetries + 1,
        signal,
        shouldRetry: (error) => {
          if (isCancellation(error) || signal.aborted) return false;
          return error instanceof OrbitError ? error.retryable : false;
        },
        onRetry: (error, attempt, delayMs) => {
          emit({ type: 'retry', attempt, delayMs, reason: errorMessage(error) });
        },
      },
    );
  }

  /**
   * Add a note to a failed result when the agent is repeating itself.
   *
   * A model that gets the same error back for the same call tends to try it
   * once more, and again, each time spending a request. Saying so plainly —
   * with the count — is usually enough to make it change approach. Two
   * levels: the identical call failing again, and the same tool failing the
   * same way with different arguments (e.g. edits that keep missing).
   */
  private withRepeatNote(call: ToolCall, args: unknown, result: ToolResult): string {
    if (result.ok) return result.content;
    const error = errorKey(result);
    const exact = `${call.name}\u0000${stableStringify(args ?? {})}\u0000${error}`;
    const byTool = `${call.name}\u0000${error}`;
    const exactCount = (this.failures.get(exact) ?? 0) + 1;
    const toolCount = (this.failuresByTool.get(byTool) ?? 0) + 1;
    this.failures.set(exact, exactCount);
    this.failuresByTool.set(byTool, toolCount);

    if (exactCount >= 2) {
      if (exactCount === 3) {
        this.deps.emit({
          type: 'notice',
          message: `${call.name} has failed the same way ${exactCount} times this turn; Orbit told the model to change approach.`,
        });
      }
      return [
        result.content,
        '',
        `[Orbit] This exact ${call.name} call has now failed ${exactCount} times this turn with the same error. Running it again will fail again. Change something first: check your assumptions (re-read the file, list the directory, look at the actual error), use different arguments or a different tool, or ask the user if you are blocked.`,
      ].join('\n');
    }
    if (toolCount >= 3) {
      return [
        result.content,
        '',
        `[Orbit] ${call.name} has failed ${toolCount} times this turn with the same error, even with different arguments. Step back and find out why before trying again${call.name === 'edit_file' ? ' — re-read the file: its contents are probably not what you think' : ''}.`,
      ].join('\n');
    }
    return result.content;
  }

  /** Native tool calls when supported, parsed protocol blocks otherwise. */
  private extractToolCalls(response: ChatResponse): {
    text: string;
    calls: ToolCall[];
    protocolErrors: string[];
  } {
    if (this.nativeToolsAvailable()) {
      return { text: response.text, calls: response.toolCalls, protocolErrors: [] };
    }
    const parsed = parseToolProtocol(response.text);
    return {
      text: parsed.text,
      calls: parsed.calls,
      protocolErrors: parsed.errors.map((e) => `${e.name}: ${e.reason}`),
    };
  }

  /**
   * Resolve, authorize, then execute a batch of tool calls. Authorization is
   * strictly sequential because approval prompts are modal; execution of
   * consecutive read-only calls is parallelised.
   */
  private async executeCalls(calls: ToolCall[], signal: AbortSignal): Promise<'ok' | 'cancelled'> {
    try {
      return await this.executeCallsInner(calls, signal);
    } finally {
      // Every call needs a result, or the provider rejects the next request.
      // A cancel or a throw part-way through the batch must not leave gaps.
      // Only results after this batch's assistant message count; scanning the
      // whole history would be slow and could match an older call's id.
      const entries = this.deps.context.entries();
      let start = entries.length;
      while (start > 0 && entries[start - 1]!.message.role !== 'assistant') start--;
      const answered = new Set(
        entries
          .slice(start)
          .filter((entry) => entry.message.role === 'tool')
          .map((entry) => entry.message.toolCallId),
      );
      for (const call of calls) {
        if (!answered.has(call.id)) {
          this.deps.context.addToolResult(call, 'Not run: the turn was cancelled before this call executed.');
        }
      }
    }
  }

  private async executeCallsInner(calls: ToolCall[], signal: AbortSignal): Promise<'ok' | 'cancelled'> {
    const { registry, permissions, context, emit } = this.deps;

    interface Prepared {
      call: ToolCall;
      tool?: Tool;
      args?: unknown;
      readOnly: boolean;
      /** Set when the call cannot run: unknown tool, bad args, or denial. */
      failure?: ToolResult;
      denialReason?: string;
    }

    const prepared: Prepared[] = [];

    for (const call of calls) {
      if (signal.aborted) return 'cancelled';

      const tool = registry.get(call.name);
      if (!tool) {
        const suggestion = registry.suggest(call.name);
        prepared.push({
          call,
          readOnly: true,
          failure: toolError(
            `No tool named "${call.name}".${suggestion ? ` Did you mean "${suggestion}"?` : ''} Available tools: ${registry.names().join(', ')}.`,
          ),
        });
        continue;
      }

      if ('__orbit_unparsed_arguments' in (call.arguments ?? {})) {
        prepared.push({
          call,
          tool,
          readOnly: tool.readOnly,
          failure: toolError(
            `The arguments for ${call.name} were not valid JSON. Send the arguments again as a well-formed JSON object.`,
          ),
        });
        continue;
      }

      let args: unknown;
      try {
        args = tool.parse(call.arguments ?? {});
      } catch (error) {
        prepared.push({
          call,
          tool,
          readOnly: tool.readOnly,
          failure: toolError(
            error instanceof OrbitError && error.detail
              ? `${error.message} ${error.detail}`
              : errorMessage(error),
          ),
        });
        continue;
      }

      // Authorization happens here, before anything is executed.
      const toolContext = this.deps.createToolContext(signal, () => {});
      let request: PermissionRequest | null = null;
      try {
        request = await tool.authorize(args, toolContext);
      } catch (error) {
        prepared.push({
          call,
          tool,
          args,
          readOnly: tool.readOnly,
          failure: toolError(errorMessage(error)),
        });
        continue;
      }

      if (tool.permission && !request) {
        // Tools with a permission class but no custom prompt still get checked.
        request = {
          category: tool.permission,
          tool: tool.name,
          title: `${tool.name}`,
        };
      }

      let effectiveArgs = args;
      let partialNote: string | undefined;

      if (request) {
        const decision = await permissions.check(request, signal);
        if (!decision.granted) {
          const reason = decision.reason ?? 'The user denied this operation.';
          prepared.push({
            call,
            tool,
            args,
            readOnly: tool.readOnly,
            failure: toolError(`Permission denied. ${reason}`, { summary: 'denied by user' }),
            denialReason: reason,
          });
          continue;
        }

        // The user accepted some of the change. The tool rewrites its own
        // arguments to match, because only it knows how they map onto the file.
        if (decision.choice === 'partial' && decision.selectedHunks && tool.narrow) {
          let narrowed: unknown;
          try {
            narrowed = await tool.narrow(args, decision.selectedHunks, toolContext);
          } catch (error) {
            prepared.push({ call, tool, args, readOnly: tool.readOnly, failure: toolError(errorMessage(error)) });
            continue;
          }
          if (narrowed === null) {
            // Refuse rather than write something that is neither what the model
            // proposed nor what the user picked.
            const reason =
              'The selected changes could not be applied on their own — they overlap. Propose them separately.';
            prepared.push({
              call,
              tool,
              args,
              readOnly: tool.readOnly,
              failure: toolError(`Permission denied. ${reason}`, { summary: 'partial apply failed' }),
              denialReason: reason,
            });
            continue;
          }
          effectiveArgs = narrowed;
          partialNote = decision.reason;
        }
      }

      prepared.push({
        call,
        tool,
        args: effectiveArgs,
        readOnly: tool.readOnly,
        ...(partialNote ? { partialNote } : {}),
      });
    }

    if (signal.aborted) return 'cancelled';

    // Execute in the order the model requested, so tool results line up with
    // the calls. Only consecutive read-only calls are parallelised.
    // Read-only investigations may share a batch. Delegates with edit access run serially.
    const batches = groupConsecutive(
      prepared,
      (item) => item.readOnly && !item.failure && (item.call.name !== 'task' ||
        (item.args as { scope?: string })?.scope === 'read-only'),
    );

    // Images produced by tools are collected and attached *after* every tool
    // result: a user message in the middle would orphan the remaining results
    // from the assistant message that requested them.
    const attachments: ContentPart[] = [];
    const attachmentNames: string[] = [];

    for (const batch of batches) {
      if (signal.aborted) return 'cancelled';
      const parallel =
        this.deps.config.parallelReadTools &&
        batch.length > 1 &&
        batch[0]!.readOnly &&
        !batch[0]!.failure &&
        (batch[0]!.call.name !== 'task' || (batch[0]!.args as { scope?: string })?.scope === 'read-only');

      const collect = (parts: ContentPart[] | undefined, names: string[]): void => {
        if (!parts?.length) return;
        attachments.push(...parts);
        attachmentNames.push(...names);
      };

      if (parallel) {
        // Results finish in any order but are recorded in request order.
        const results = new Map<string, string>();
        const record = (call: ToolCall, content: string) => results.set(call.id, content);
        try {
          await mapConcurrent(batch, PARALLEL_READ_LIMIT, async (item) => {
            const produced = await this.dispatch(item, signal, record);
            collect(produced.images, produced.names);
          });
        } finally {
          for (const item of batch) {
            const content = results.get(item.call.id);
            if (content !== undefined) context.addToolResult(item.call, content);
          }
        }
      } else {
        for (const item of batch) {
          if (signal.aborted) return 'cancelled';
          const produced = await this.dispatch(item, signal);
          collect(produced.images, produced.names);
        }
      }
    }

    if (attachments.length > 0) {
      context.addAttachments(
        attachments,
        `Images attached by tools: ${attachmentNames.join(', ')}.`,
      );
    }

    return signal.aborted ? 'cancelled' : 'ok';
  }

  /** Emit and record a prepared call, whether it failed preparation or runs. */
  private async dispatch(
    item: {
      call: ToolCall;
      tool?: Tool;
      args?: unknown;
      readOnly: boolean;
      failure?: ToolResult;
      denialReason?: string;
      /** Told to the model when only part of a proposed change was accepted. */
      partialNote?: string;
    },
    signal: AbortSignal,
    record: (call: ToolCall, content: string) => void = (call, content) =>
      this.deps.context.addToolResult(call, content),
  ): Promise<{ images?: ContentPart[]; names: string[] }> {
    const { emit } = this.deps;

    if (item.failure) {
      emit({ type: 'tool-start', call: item.call, readOnly: item.readOnly });
      if (item.denialReason) {
        emit({
          type: 'tool-denied',
          callId: item.call.id,
          name: item.call.name,
          reason: item.denialReason,
        });
      } else {
        emit({
          type: 'tool-end',
          callId: item.call.id,
          name: item.call.name,
          result: item.failure,
          durationMs: 0,
        });
      }
      record(
        item.call,
        item.denialReason
          ? item.failure.content
          : this.withRepeatNote(item.call, item.args ?? item.call.arguments, item.failure),
      );
      return { names: [] };
    }

    return this.runOne(item.tool!, item.call, item.args, signal, item.partialNote, record);
  }

  private async runOne(
    tool: Tool,
    call: ToolCall,
    args: unknown,
    signal: AbortSignal,
    partialNote: string | undefined,
    record: (call: ToolCall, content: string) => void,
  ): Promise<{ images?: ContentPart[]; names: string[] }> {
    const { emit } = this.deps;
    emit({ type: 'tool-start', call, readOnly: tool.readOnly });

    const started = Date.now();
    // Per-call signal, so a hard timeout actually stops the tool rather than
    // leaving it (or a sub-agent) running in the background.
    const callController = new AbortController();
    const onAbort = () => callController.abort();
    if (signal.aborted) callController.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const toolContext = this.deps.createToolContext(
      callController.signal,
      (message) => emit({ type: 'tool-progress', callId: call.id, message }),
      this.deps.optimizer?.toolLimits(),
    );

    // A blocking pre-tool hook gets to refuse before anything runs. The model
    // is told why, so it can adapt rather than retrying the same call.
    if (this.deps.hooks) {
      const veto = await this.deps.hooks.beforeTool(call, args, signal);
      if (veto) {
        emit({ type: 'tool-denied', callId: call.id, name: tool.name, reason: veto });
        signal.removeEventListener('abort', onAbort);
        record(call, `Refused by a hook: ${veto}`);
        return { names: [] };
      }
    }

    let result: ToolResult;
    try {
      result = await withTimeout(
        tool.execute(args, toolContext),
        TOOL_HARD_TIMEOUT_MS,
        `${tool.name}`,
      );
    } catch (error) {
      if (isCancellation(error) || signal.aborted) {
        result = toolError(`${tool.name} was cancelled before it finished.`);
      } else {
        callController.abort();
        const friendly = toFriendlyError(error);
        log.warn('tool threw', { tool: tool.name, message: friendly.message });
        result = toolError(friendly.detail ? `${friendly.message} ${friendly.detail}` : friendly.message);
      }
    }

    signal.removeEventListener('abort', onAbort);
    const durationMs = Date.now() - started;
    emit({ type: 'tool-end', callId: call.id, name: tool.name, result, durationMs });
    this.deps.onToolExecuted?.(tool.name, result, args);
    // Runs before the result is handed back, so a formatter has finished with
    // the file by the time the model reads about it.
    if (this.deps.hooks) await this.deps.hooks.afterTool(call, args, result, signal);

    // The model has to know it got less than it asked for, or it will assume the
    // rest landed and build on it.
    const content = this.withRepeatNote(call, args, result);
    record(call, partialNote ? `${content}\n\n${partialNote}` : content);

    const images = result.images?.length ? result.images : undefined;
    return {
      images,
      names: images?.map((image) => image.name ?? image.mediaType) ?? [],
    };
  }
}

/** JSON with sorted keys, so the same arguments always give the same text. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${stableStringify(inner)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * An error reduced to what stays the same between attempts: no quoted text,
 * paths, numbers or spacing — so "not found: a.ts" and "not found: b.ts" are
 * the same failure for the per-tool count.
 */
function errorKey(result: ToolResult): string {
  return (result.error ?? result.content)
    .slice(0, 300)
    .toLowerCase()
    .replace(/(["'`]).*?\1/g, '<s>')
    .replace(/[\w.~-]*[/\\][\w./\\~-]*|\b[\w-]+\.[a-z0-9]{1,5}\b/g, '<path>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Split a list into runs of consecutive items sharing a predicate value. */
export function groupConsecutive<T>(items: T[], key: (item: T) => boolean): T[][] {
  const groups: T[][] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && key(last[0]!) === key(item)) last.push(item);
    else groups.push([item]);
  }
  return groups;
}
