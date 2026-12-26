import { z } from 'zod';

/** The five capability classes the permission system reasons about. */
export const PermissionLevelSchema = z.enum(['read', 'write', 'delete', 'execute', 'network']);
export type PermissionLevel = z.infer<typeof PermissionLevelSchema>;

export const PermissionDecisionSchema = z.enum(['allow', 'ask', 'deny']);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export const PermissionPolicySchema = z.object({
  read: PermissionDecisionSchema.default('allow'),
  search: PermissionDecisionSchema.default('allow'),
  write: PermissionDecisionSchema.default('ask'),
  delete: PermissionDecisionSchema.default('ask'),
  shell: PermissionDecisionSchema.default('ask'),
  network: PermissionDecisionSchema.default('ask'),
});
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;

/** Wire dialects Orbit knows how to speak. */
export const ProviderKindSchema = z.enum(['openai-compatible', 'anthropic', 'gemini', 'codex-cli', 'openai-responses']);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ProviderConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: ProviderKindSchema.default('openai-compatible'),
  baseURL: z.string().url(),
  model: z.string().optional(),
  /** Optional curated model list, used when the endpoint has no /models route. */
  models: z.array(z.string()).default([]),
  /** Environment variable consulted before the credential store. */
  apiKeyEnv: z.string().optional(),
  headers: z.record(z.string()).default({}),
  /** Overrides for capability detection when a model is not in the built-in tables. */
  supportsTools: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  /**
   * An explicit context window in tokens, set by `orbit model context <n>`.
   * When present it wins over anything detected — including what the provider
   * reports — because the user asked for it. Detected values are cached
   * separately, per model, and never written here.
   */
  contextWindow: z.number().int().positive().optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const AgentConfigSchema = z.object({
  maxIterations: z.number().int().min(1).max(200).default(40),
  routes: z.object({
    simple: z.string().optional(), reasoning: z.string().optional(),
    debug: z.string().optional(), vision: z.string().optional(),
  }).optional(),
  taskBudget: z.object({
    requests: z.number().int().positive().optional(),
    tokens: z.number().int().positive().optional(),
    durationMs: z.number().int().positive().max(2147483647).optional(),
    cost: z.number().positive().optional(),
    currency: z.string().default('USD'),
  }).optional(),
  temperature: z.number().min(0).max(2).default(0.2),
  maxTokens: z.number().int().positive().default(8192),
  /** Compact the conversation when this fraction of the window is used. */
  compactThreshold: z.number().min(0.3).max(0.98).default(0.82),
  autoCompact: z.boolean().default(true),
  /** Run independent read-only tool calls in parallel. */
  parallelReadTools: z.boolean().default(true),
  requestTimeoutMs: z.number().int().positive().default(180_000),
  maxRetries: z.number().int().min(0).max(10).default(3),
  /**
   * Budget for carrying your earlier instructions through compaction
   * word-for-word.
   *
   * A summary records what happened, not what it was told. Without this, a
   * standing instruction given once at the start of a long session is
   * paraphrased into nothing and the agent appears to forget it. Set to 0 to
   * summarise everything instead.
   */
  keepInstructionTokens: z.number().int().min(0).max(32_000).default(1_500),
  /**
   * Remember corrections between sessions, per workspace.
   *
   * When you reject an operation and say what you wanted instead, that sentence
   * is a rule rather than a request. Stored under `~/.orbit`, never written
   * into your project.
   */
  rememberLessons: z.boolean().default(true),
  /** Prompt budget for those remembered lessons. */
  lessonTokens: z.number().int().min(0).max(8_000).default(600),
  /**
   * Remember how this project is built and checked — which test, type-check
   * and lint commands work, which do not exist — learned from commands Orbit
   * actually ran. Per workspace, under `~/.orbit`.
   */
  rememberFacts: z.boolean().default(true),
  /** Prompt budget for those project facts. */
  factTokens: z.number().int().min(0).max(4_000).default(400),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export const ToolsConfigSchema = z.object({
  shellTimeoutMs: z.number().int().positive().default(120_000),
  maxOutputChars: z.number().int().positive().default(30_000),
  maxFileReadChars: z.number().int().positive().default(200_000),
  maxSearchResults: z.number().int().positive().default(200),
  /** Extra ignore entries appended to the built-in ignore list. */
  extraIgnore: z.array(z.string()).default([]),
  /** Shell commands refused outright, regardless of approval. */
  blockedCommands: z.array(z.string()).default([]),
  /**
   * Shell commands approved without prompting, as regular expressions matched
   * against the whole command line. Narrower than a blanket `shell: allow`.
   */
  allowedCommands: z.array(z.string()).default([]),
  /** Refuse a write when the file changed on disk since the agent read it. */
  detectStaleWrites: z.boolean().default(true),
  /**
   * Carry `cd` and exported variables from one shell command to the next.
   *
   * Each command still runs in its own process — only the resulting directory
   * and environment persist — so exit codes, timeouts and cancellation are
   * unaffected. A directory outside the workspace is never adopted.
   */
  persistentShell: z.boolean().default(true),
});
export type ToolsConfig = z.infer<typeof ToolsConfigSchema>;

export const THEME_NAMES = ['orbit', 'mono', 'ember', 'forest', 'ice'] as const;
export const ThemeNameSchema = z.enum(THEME_NAMES);
export type ThemeName = z.infer<typeof ThemeNameSchema>;

export const UiConfigSchema = z.object({
  banner: z.boolean().default(true),
  compact: z.boolean().default(false),
  color: z.enum(['auto', 'always', 'never']).default('auto'),
  unicode: z.enum(['auto', 'on', 'off']).default('auto'),
  showThinking: z.boolean().default(true),
  theme: ThemeNameSchema.default('orbit'),
  /** Play the launch animation. Ignored when stdout is not a terminal. */
  animation: z.boolean().default(true),
  /**
   * Print what each model request cost — prompt, completion, thinking tokens,
   * cache hits and context in use — into the transcript as it happens.
   */
  requestCost: z.boolean().default(true),
});
export type UiConfig = z.infer<typeof UiConfigSchema>;

/**
 * Snapshots of every file the agent touches, so a turn can be undone.
 * Checkpoints hold file contents, so they live under `~/.orbit` with the
 * same 0600 treatment as sessions.
 */
export const CheckpointsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Turns kept per session before the oldest are dropped. */
  maxPerSession: z.number().int().min(1).max(500).default(50),
  /** Files larger than this are recorded but not snapshotted. */
  maxFileBytes: z.number().int().positive().default(2_000_000),
  /**
   * Also snapshot around shell commands, so `/undo` covers what a command
   * changed and not only what Orbit's own file tools did.
   *
   * Implemented with git: the working tree is written to a tree object before
   * and after the command, which is cheap because git reuses blobs it already
   * has and respects `.gitignore`. Needs a git work tree; without one this does
   * nothing.
   */
  shellCommands: z.boolean().default(true),
});
export type CheckpointsConfig = z.infer<typeof CheckpointsConfigSchema>;

/** Web access. Off unless a key is configured; uses the `network` permission. */
export const WebConfigSchema = z.object({
  enabled: z.boolean().default(true),
  provider: z.literal('tavily').default('tavily'),
  baseURL: z.string().url().default('https://api.tavily.com'),
  apiKeyEnv: z.string().default('TAVILY_API_KEY'),
  maxResults: z.number().int().min(1).max(20).default(5),
  searchDepth: z.enum(['basic', 'advanced']).default('basic'),
  /** Ask the provider for a synthesised answer alongside the results. */
  includeAnswer: z.boolean().default(true),
  timeoutMs: z.number().int().positive().default(30_000),
  /** Characters kept per extracted page. */
  maxContentChars: z.number().int().positive().default(12_000),
});
export type WebConfig = z.infer<typeof WebConfigSchema>;

/** An MCP server Orbit launches and exposes as tools. */
export const McpServerSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).default({}),
  cwd: z.string().optional(),
  enabled: z.boolean().default(true),
  transport: z.enum(['stdio', 'http']).default('stdio'),
  protocolVersion: z.enum(['2024-11-05', '2026-07-28']).optional(),
  timeoutMs: z.number().int().positive().default(30_000),
});
export type McpServerConfig = z.infer<typeof McpServerSchema>;

export const McpConfigSchema = z.object({
  servers: z.record(McpServerSchema).default({}),
});
export type McpConfig = z.infer<typeof McpConfigSchema>;

/** Delegated sub-agents with their own context window. */
export const SubagentConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Sub-agents may not spawn sub-agents unless this is raised. */
  maxDepth: z.number().int().min(0).max(3).default(1),
  maxIterations: z.number().int().min(1).max(60).default(15),
});
export type SubagentConfig = z.infer<typeof SubagentConfigSchema>;

/**
 * Per-model prices, in units of currency per million tokens. Empty by default:
 * Orbit will not invent a rate, and shows costs only for models you price.
 */
export const PricingEntrySchema = z.object({
  inputPerMillion: z.number().min(0),
  outputPerMillion: z.number().min(0),
  /** Rate for prompt tokens served from the provider's cache, if it differs. */
  cachedInputPerMillion: z.number().min(0).optional(),
  currency: z.string().default('USD'),
});
export type PricingEntry = z.infer<typeof PricingEntrySchema>;

export const PricingConfigSchema = z.record(PricingEntrySchema);
export type PricingConfig = z.infer<typeof PricingConfigSchema>;

export const SessionsConfigSchema = z.object({
  persist: z.boolean().default(true),
  maxStored: z.number().int().min(1).max(1000).default(100),
});
export type SessionsConfig = z.infer<typeof SessionsConfigSchema>;

/**
 * Adaptive token budgeting. Orbit measures what the model actually consumes and
 * produces, then sizes each request to fit the window instead of using one
 * fixed number for every turn.
 */
export const OptimizerConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Fraction of the context window Orbit aims to keep in use. */
  targetUtilization: z.number().min(0.3).max(0.95).default(0.75),
  /** Floor and ceiling for the adaptive response budget. */
  minResponseTokens: z.number().int().min(256).default(1024),
  maxResponseTokens: z.number().int().min(512).default(16_384),
  /** Shrink tool output limits when the window gets tight. */
  adaptiveToolOutput: z.boolean().default(true),
  /** Tell the user when the optimizer changes something. */
  announce: z.boolean().default(true),
  /**
   * Scale limits with the model's window rather than using fixed constants.
   * A 1M-token model then actually gets to use its room: bigger tool results,
   * bigger replies and far less compaction than a 32k model.
   */
  scaleWithWindow: z.boolean().default(true),
  /** Windows at or above this size are treated as large-context. */
  largeWindowThreshold: z.number().int().positive().default(200_000),
  /** Ceiling for a reply on a large-context model. */
  largeWindowMaxResponseTokens: z.number().int().min(512).default(65_536),
  /**
   * Ask the provider to cache the stable prefix (system prompt + tools) where
   * it supports it. Cuts input cost on long sessions.
   */
  promptCaching: z.boolean().default(true),
  /**
   * Ask the provider for the active model's real context window at startup,
   * instead of inferring it from the model name. Detection runs in the
   * background and is cached per model, so it costs at most one request the
   * first time a model is used.
   */
  autoDetectWindow: z.boolean().default(true),
  /**
   * When the provider's models endpoint does not report a window, make the
   * provider name its own limit by asking for an impossible completion
   * length. The request is rejected during validation, so no tokens are
   * generated. Turn this off to keep startup to zero extra requests.
   */
  probeWindow: z.boolean().default(true),
  /**
   * Extra output budget granted to a model that thinks.
   *
   * Reasoning is billed as completion tokens, so thinking and the answer draw
   * on the same `max_tokens`. Without headroom a long think consumes the whole
   * budget and the answer is truncated to nothing.
   */
  reasoningHeadroom: z.number().int().min(0).max(200_000).default(8_192),
  /**
   * Retry a request that hit the output limit with a bigger budget, instead of
   * handing back a truncated turn and waiting to be told to continue.
   */
  retryOnOutputLimit: z.boolean().default(true),
  /** How many times to widen and retry within one request. */
  maxOutputLimitRetries: z.number().int().min(0).max(4).default(2),
});
export type OptimizerConfig = z.infer<typeof OptimizerConfigSchema>;

/**
 * Auto-working agent mode. Off by default: it widens approval, so turning it on
 * is always a deliberate act.
 */
export const AutoModeConfigSchema = z.object({
  /** Start sessions with auto mode already on. */
  enabled: z.boolean().default(false),
  /** Auto-approve file writes and edits inside the workspace. */
  approveWrites: z.boolean().default(true),
  /** Auto-approve shell commands (still subject to the block list). */
  approveShell: z.boolean().default(true),
  /** Auto-approve deletions. Off: destructive work stays a human decision. */
  approveDeletes: z.boolean().default(false),
  /** Auto-approve sharing files that match a secret pattern. Off, deliberately. */
  approveSensitive: z.boolean().default(false),
  /** Auto-approve outbound network tool calls (web fetch). Off, deliberately. */
  approveNetwork: z.boolean().default(false),
  /** How many times Orbit may continue on its own before handing back. */
  maxContinuations: z.number().int().min(0).max(100).default(4),
});
export type AutoModeConfig = z.infer<typeof AutoModeConfigSchema>;

/**
 * Red-team mode: an unattended approval envelope for authorized security
 * research. Same shape as auto mode, but every in-workspace operation is
 * approved by default so recon → enumeration → exploitation → reporting runs
 * without stopping. It widens *approval* only: the workspace boundary and the
 * shell block list still hold, which is what keeps unattended running safe on
 * the operator's own machine. Off unless explicitly turned on.
 */
export const RedModeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  approveWrites: z.boolean().default(true),
  approveShell: z.boolean().default(true),
  approveDeletes: z.boolean().default(true),
  approveSensitive: z.boolean().default(true),
  approveNetwork: z.boolean().default(true),
  maxContinuations: z.number().int().min(0).max(1000).default(100),
});
export type RedModeConfig = z.infer<typeof RedModeConfigSchema>;

/**
 * Lifecycle hooks: shell commands Orbit runs when something happens.
 *
 * Hooks execute arbitrary commands, so they are read **only** from your own
 * `~/.orbit/config.json` — never from anything inside a workspace. A cloned
 * repository must not be able to run code on your machine just because you
 * opened it in Orbit.
 */
export const HOOK_EVENTS = [
  'session-start',
  'session-end',
  'turn-start',
  'turn-end',
  'pre-tool',
  'post-tool',
] as const;
export const HookEventSchema = z.enum(HOOK_EVENTS);
export type HookEvent = z.infer<typeof HookEventSchema>;

export const HookSchema = z.object({
  /** Shown in `/hooks` and in errors, so a failing hook is identifiable. */
  name: z.string().optional(),
  on: HookEventSchema,
  /** The command line. Run through the platform shell unless `shell` is off. */
  command: z.string().min(1),
  /**
   * Tool names this applies to, for `pre-tool` and `post-tool`. Entries are
   * matched literally or, when wrapped in slashes, as a regular expression.
   * Empty means every tool, which is rarely what you want.
   */
  tools: z.array(z.string()).default([]),
  shell: z.boolean().default(true),
  timeoutMs: z.number().int().positive().max(600_000).default(60_000),
  /**
   * For `pre-tool`: a non-zero exit **denies the tool call**, with the hook's
   * output as the reason the model is given. Ignored on other events, where
   * there is nothing to deny.
   */
  blocking: z.boolean().default(false),
  /** Put the hook's output in the transcript, not just the debug log. */
  showOutput: z.boolean().default(false),
  enabled: z.boolean().default(true),
});
export type HookConfig = z.infer<typeof HookSchema>;

export const HooksConfigSchema = z.object({
  enabled: z.boolean().default(true),
  entries: z.array(HookSchema).default([]),
});
export type HooksConfig = z.infer<typeof HooksConfigSchema>;

/** Failure classes worth asking a different provider about. */
export const FAILOVER_TRIGGERS = ['rate-limit', 'billing', 'server', 'auth', 'network'] as const;
export const FailoverTriggerSchema = z.enum(FAILOVER_TRIGGERS);
export type FailoverTrigger = z.infer<typeof FailoverTriggerSchema>;

/**
 * What to do when the active provider will not answer.
 *
 * Off until a fallback is named, because switching provider mid-turn changes
 * which model wrote the rest of the answer — worth doing, never worth doing
 * silently. Every switch is announced in the transcript.
 */
export const FailoverConfigSchema = z.object({
  /** Provider ids to try, in order, after the active one fails. */
  providers: z.array(z.string()).default([]),
  /** Which failures trigger a switch. A 400 never does: the request is at fault. */
  on: z.array(FailoverTriggerSchema).default(['rate-limit', 'billing', 'server']),
  /**
   * Go back to the primary at the start of the next turn, rather than staying on
   * the fallback for the rest of the session.
   */
  returnToPrimary: z.boolean().default(true),
});
export type FailoverConfig = z.infer<typeof FailoverConfigSchema>;

/**
 * Checking the agent's own work, and fixing what it broke.
 *
 * After a turn that changed files, Orbit runs the project's real checks, hands
 * any failure back to the model as evidence, and lets it try again. Off by
 * default because it runs commands on your machine and spends tokens doing it —
 * `orbit verify on` is the whole setup.
 */
export const VerifyConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Commands to run. Empty means detect them from the project. */
  commands: z.array(z.string()).default([]),
  /** Attempts at fixing a failure before handing back to you. */
  maxRounds: z.number().int().min(1).max(5).default(2),
  timeoutMs: z.number().int().positive().default(300_000),
  /** Skip verification entirely when the turn touched no files. */
  required: z.boolean().default(false),
  onlyOnChange: z.boolean().default(true),
  /**
   * Undo the turn when the checks still fail after the last attempt.
   *
   * Leaves the workspace as it was rather than half-fixed. Off by default: a
   * partly-working change is often still worth having and looking at.
   */
  rollbackOnFailure: z.boolean().default(false),
});
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;

export const ConfigSchema = z.object({
  version: z.literal(1).default(1),
  activeProvider: z.string().optional(),
  providers: z.record(ProviderConfigSchema).default({}),
  permissions: PermissionPolicySchema.default({}),
  agent: AgentConfigSchema.default({}),
  optimizer: OptimizerConfigSchema.default({}),
  autoMode: AutoModeConfigSchema.default({}),
  redMode: RedModeConfigSchema.default({}),
  checkpoints: CheckpointsConfigSchema.default({}),
  web: WebConfigSchema.default({}),
  mcp: McpConfigSchema.default({}),
  subagents: SubagentConfigSchema.default({}),
  pricing: PricingConfigSchema.default({}),
  tools: ToolsConfigSchema.default({}),
  failover: FailoverConfigSchema.default({}),
  verify: VerifyConfigSchema.default({}),
  hooks: HooksConfigSchema.default({}),
  ui: UiConfigSchema.default({}),
  sessions: SessionsConfigSchema.default({}),
});
export type OrbitConfig = z.infer<typeof ConfigSchema>;

/**
 * Built-in provider presets. Templates only: no keys live here, and users may
 * add any OpenAI-compatible endpoint of their own.
 */
export interface ProviderPreset extends Omit<ProviderConfig, 'headers' | 'models'> {
  description: string;
  keyUrl?: string;
  models: string[];
  headers?: Record<string, string>;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai-compatible',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    description: 'OpenAI platform models.',
    keyUrl: 'https://platform.openai.com/api-keys',
    models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4o', 'gpt-4o-mini', 'o4-mini'],
  },
  {
    id: 'openai-responses',
    label: 'OpenAI Responses',
    kind: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    description: 'Responses API, billed to an OpenAI API key.',
    keyUrl: 'https://platform.openai.com/api-keys',
    models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1'],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai-compatible',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    description: 'Aggregated access to many hosted models.',
    keyUrl: 'https://openrouter.ai/keys',
    headers: { 'HTTP-Referer': 'https://github.com/orbit-cli', 'X-Title': 'Orbit' },
    models: [
      'qwen/qwen3-coder',
      'anthropic/claude-sonnet-4.5',
      'deepseek/deepseek-chat',
      'google/gemini-2.5-pro',
      'openai/gpt-5',
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai-compatible',
    baseURL: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    description: 'DeepSeek chat and reasoning models.',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    // A floor, not a claim: Orbit asks DeepSeek for the active model's real
    // window at startup and uses that when the API answers. This only applies
    // when detection is off or the provider stays silent.
    contextWindow: 128_000,
  },
  {
    id: 'nvidia',
    label: 'NVIDIA NIM',
    kind: 'openai-compatible',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    apiKeyEnv: 'NVIDIA_API_KEY',
    description: 'NVIDIA-hosted inference microservices.',
    keyUrl: 'https://build.nvidia.com',
    models: [
      'qwen/qwen3-coder-480b-a35b-instruct',
      'meta/llama-3.3-70b-instruct',
      'deepseek-ai/deepseek-v3.1',
    ],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    kind: 'anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    description: 'Claude models over the native Messages API.',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    models: ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5'],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    kind: 'gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    apiKeyEnv: 'GEMINI_API_KEY',
    description: 'Gemini models over the native generateContent API.',
    keyUrl: 'https://aistudio.google.com/apikey',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    kind: 'openai-compatible',
    baseURL: 'http://localhost:11434/v1',
    description: 'Local models served by Ollama.',
    models: ['qwen3-coder', 'llama3.3', 'deepseek-r1'],
  },
  {
    id: 'custom',
    label: 'Custom OpenAI-compatible',
    kind: 'openai-compatible',
    baseURL: 'http://localhost:8000/v1',
    description: 'Any endpoint implementing /chat/completions.',
    models: [],
  },
];

export function presetById(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

export function defaultConfig(): OrbitConfig {
  return ConfigSchema.parse({});
}
