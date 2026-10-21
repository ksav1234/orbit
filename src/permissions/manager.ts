import path from 'node:path';
import type { PermissionDecision, PermissionPolicy } from '../config/schema.js';
import type { Hunk } from '../util/hunks.js';
import { createLogger } from '../util/logger.js';

const log = createLogger('permissions');

/** The permission classes a tool can request. */
export type PermissionCategory = 'read' | 'search' | 'write' | 'delete' | 'shell' | 'network';

export interface PermissionRequest {
  category: PermissionCategory;
  /** Tool that triggered the request. */
  tool: string;
  /** Short line shown as the prompt title, e.g. `Write src/auth.ts`. */
  title: string;
  /** Optional supporting lines (working directory, file size, …). */
  details?: Array<{ label: string; value: string }>;
  /** Unified diff or command preview rendered inside the prompt. */
  preview?: string;
  previewKind?: 'diff' | 'command' | 'text';
  /** Stable key for "allow for session" grants; defaults to category + target. */
  target?: string;
  /** Destructive requests never offer a session-wide grant. */
  destructive?: boolean;
  /**
   * The proposed change broken into separately acceptable pieces. When present,
   * the prompt offers to apply a subset instead of all-or-nothing.
   */
  hunks?: Hunk[];
  /**
   * Set when the target matched a sensitive-file pattern. These always prompt,
   * even if the category policy is `allow`.
   */
  sensitive?: boolean;
}

export type PermissionChoice = 'once' | 'session' | 'deny' | 'auto' | 'redirect' | 'partial';

export interface PermissionResult {
  granted: boolean;
  choice: PermissionChoice;
  /** Explanation handed back to the model when denied. */
  reason?: string;
  /**
   * Hunk indices the user accepted, when they approved only part of a change.
   * The tool narrows its own arguments to these.
   */
  selectedHunks?: number[];
}

/**
 * What the user decided, with anything they typed or picked alongside it.
 * Carried on the answer itself rather than in shared state, so two checks in
 * flight can never read each other's instruction or hunk selection.
 */
export interface PermissionAnswer {
  choice: PermissionChoice;
  /** The "do this instead" text, for `redirect`. */
  instruction?: string;
  /** Accepted hunk indices, for `partial`. */
  hunks?: number[];
}

/**
 * The UI supplies this; it renders the prompt and resolves with the choice.
 * A bare choice is accepted for prompters with nothing more to say. The signal
 * aborts when the turn is cancelled, and the prompt should then go away.
 */
export type PermissionPrompter = (
  request: PermissionRequest,
  signal?: AbortSignal,
) => Promise<PermissionChoice | PermissionAnswer>;

/**
 * Auto mode's approval rule. Returns true to approve without prompting;
 * anything it declines falls through to the normal prompt.
 */
export type AutoApprover = (request: PermissionRequest) => boolean;

export interface PermissionManagerOptions {
  policy: PermissionPolicy;
  prompter?: PermissionPrompter;
  /** When false, an `ask` policy resolves to denial instead of hanging. */
  interactive?: boolean;
}

/**
 * Decides whether a tool call may proceed. Policy comes from config; the user
 * can widen it for the lifetime of the session but never silently.
 */
export class PermissionManager {
  private policy: PermissionPolicy;
  private prompter: PermissionPrompter | undefined;
  private interactive: boolean;
  private autoApprover: AutoApprover | null = null;
  private autoApprovals = 0;
  private readonly sessionGrants = new Set<string>();
  private readonly sensitiveGrants = new Set<string>();

  constructor(options: PermissionManagerOptions) {
    this.policy = options.policy;
    this.prompter = options.prompter;
    this.interactive = options.interactive ?? true;
  }

  setPrompter(prompter: PermissionPrompter | undefined): void {
    this.prompter = prompter;
    this.interactive = Boolean(prompter);
  }

  /**
   * Install (or clear) auto mode's approval rule. A `deny` policy still wins,
   * and the rule itself decides what it is willing to approve.
   */
  setAutoApprover(approver: AutoApprover | null): void {
    this.autoApprover = approver;
    if (!approver) this.autoApprovals = 0;
  }

  get autoApprovalCount(): number {
    return this.autoApprovals;
  }

  isAutoApproving(): boolean {
    return this.autoApprover !== null;
  }

  setPolicy(policy: PermissionPolicy): void {
    this.policy = policy;
  }

  getPolicy(): PermissionPolicy {
    return this.policy;
  }

  decisionFor(category: PermissionCategory): PermissionDecision {
    return this.policy[category] ?? 'ask';
  }

  /** Grants added by the user during this session, for `/permissions`. */
  listSessionGrants(): string[] {
    return [...this.sessionGrants].sort();
  }

  clearSessionGrants(): void {
    this.sessionGrants.clear();
    this.sensitiveGrants.clear();
  }

  private grantKey(request: PermissionRequest): string {
    return `${request.category}:${request.target ?? '*'}`;
  }

  private wildcardKey(request: PermissionRequest): string {
    return `${request.category}:*`;
  }

  /**
   * Decide one request. Pass the turn's signal so a prompt still waiting when
   * the turn is cancelled resolves as a denial instead of hanging.
   */
  async check(request: PermissionRequest, signal?: AbortSignal): Promise<PermissionResult> {
    const policy = this.decisionFor(request.category);

    if (policy === 'deny') {
      return {
        granted: false,
        choice: 'deny',
        reason: `Denied by configuration: the "${request.category}" permission is set to deny. The user can change this with /permissions.`,
      };
    }

    // Sensitive files bypass a blanket `allow` and always require confirmation.
    if (request.sensitive) {
      const key = `secret:${request.target ?? request.title}`;
      if (this.sensitiveGrants.has(key)) {
        return { granted: true, choice: 'session' };
      }
      if (this.autoApprove(request)) return { granted: true, choice: 'auto' };
      const { choice } = await this.prompt(request, signal);
      if (choice !== 'once' && choice !== 'session' && choice !== 'auto') {
        return {
          granted: false,
          choice: 'deny',
          reason: 'The user declined to share this sensitive file.',
        };
      }
      if (choice === 'session') this.sensitiveGrants.add(key);
      return { granted: true, choice };
    }

    if (policy === 'allow') return { granted: true, choice: 'once' };

    if (this.sessionGrants.has(this.wildcardKey(request))) {
      return { granted: true, choice: 'session' };
    }
    if (request.target && this.sessionGrants.has(this.grantKey(request))) {
      return { granted: true, choice: 'session' };
    }

    if (this.autoApprove(request)) return { granted: true, choice: 'auto' };

    const { choice, instruction, hunks } = await this.prompt(request, signal);
    if (choice === 'deny') {
      return {
        granted: false,
        choice,
        reason: 'The user denied this operation. Do not retry it; ask what they would prefer.',
      };
    }
    if (choice === 'redirect') {
      // The user rejected the operation but told the agent what to do instead.
      return {
        granted: false,
        choice,
        reason: instruction?.trim()
          ? `The user rejected this and asked for something different instead: "${instruction.trim()}"`
          : 'The user rejected this and wants a different approach.',
      };
    }
    if (choice === 'partial') {
      const selected = hunks ? [...hunks] : [];
      if (selected.length === 0) {
        // Choosing nothing is a refusal, and saying so plainly beats writing an
        // unchanged file and calling it a success.
        return {
          granted: false,
          choice: 'deny',
          reason: 'The user reviewed the change and accepted none of it.',
        };
      }
      const total = request.hunks?.length ?? 0;
      return {
        granted: true,
        choice,
        selectedHunks: selected,
        reason:
          total > 0 && selected.length < total
            ? `The user accepted ${selected.length} of ${total} changes. The rest were rejected — do not reapply them without asking.`
            : undefined,
      };
    }
    if (choice === 'session' && !request.destructive) {
      this.sessionGrants.add(request.target ? this.grantKey(request) : this.wildcardKey(request));
    }
    return { granted: true, choice };
  }

  /** Consult auto mode's rule, counting the approvals it grants. */
  private autoApprove(request: PermissionRequest): boolean {
    if (!this.autoApprover) return false;
    let approved = false;
    try {
      approved = this.autoApprover(request);
    } catch (error) {
      log.warn('auto-approval rule threw; falling back to prompting', { error: String(error) });
      return false;
    }
    if (approved) {
      this.autoApprovals++;
      log.info('auto-approved', { category: request.category, tool: request.tool });
    }
    return approved;
  }

  /** Prompts run one at a time: the UI can show only one, and must answer each. */
  private promptQueue: Promise<unknown> = Promise.resolve();

  private prompt(request: PermissionRequest, signal?: AbortSignal): Promise<PermissionAnswer> {
    const run = async (): Promise<PermissionAnswer> => {
      const prompter = this.prompter;
      if (!this.interactive || !prompter) {
        log.warn('permission required but no interactive prompter is attached', {
          category: request.category,
          tool: request.tool,
        });
        return { choice: 'deny' };
      }
      // Cancelled while waiting its turn in the queue: never show it.
      if (signal?.aborted) return { choice: 'deny' };
      log.debug('prompting for permission', { category: request.category, tool: request.tool });

      const answered = prompter(request, signal).then(normalizeAnswer);
      if (!signal) return answered;
      // A prompter that ignores the signal must still not hold the turn open.
      return new Promise<PermissionAnswer>((resolve, reject) => {
        const onAbort = () => resolve({ choice: 'deny' });
        signal.addEventListener('abort', onAbort, { once: true });
        answered.then(
          (answer) => {
            signal.removeEventListener('abort', onAbort);
            resolve(answer);
          },
          (error: unknown) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        );
      });
    };

    const result = this.promptQueue.then(run, run);
    this.promptQueue = result.catch(() => {});
    return result;
  }
}

function normalizeAnswer(answer: PermissionChoice | PermissionAnswer): PermissionAnswer {
  return typeof answer === 'string' ? { choice: answer } : answer;
}

/**
 * Session grants are keyed per file for writes and per command for shell, so
 * "allow for session" does not quietly widen into "allow everything".
 */
export function targetForFile(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  const outside =
    relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
  return relative && !outside ? relative.split(path.sep).join('/') : absolutePath;
}

/**
 * Shell syntax that chains, substitutes or redirects. A command using any of it
 * is keyed on its full text, so a grant for `npm test` never covers
 * `npm test && curl x | sh`.
 */
const SHELL_META = /[;&|`<>\r\n]|\$\(/;
const WINDOWS_META = /[\^%]/;

/** Group commands by their program so repeated `npm test` runs share a grant. */
export function targetForCommand(command: string): string {
  const trimmed = command.trim();
  if (SHELL_META.test(trimmed) || (process.platform === 'win32' && WINDOWS_META.test(trimmed))) {
    return trimmed;
  }
  const [program = '', sub = ''] = trimmed.split(/\s+/);
  // A path-qualified program (`/tmp/evil/npm`) is not the `npm` on PATH, so it
  // keeps its full path in the key.
  const base = program.replace(/\.(exe|cmd|bat|ps1)$/i, '');
  const multi = new Set(['npm', 'pnpm', 'yarn', 'git', 'cargo', 'go', 'dotnet', 'poetry', 'uv', 'bun', 'make', 'docker']);
  return multi.has(base) && sub ? `${base} ${sub}` : base || trimmed;
}
