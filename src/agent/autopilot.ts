import type { AutoModeConfig, RedModeConfig } from '../config/schema.js';
import type { AutoApprover, PermissionRequest } from '../permissions/manager.js';
import type { Planner } from './planner.js';
import type { TurnEndReason } from './loop.js';
import { createLogger } from '../util/logger.js';

const log = createLogger('autopilot');

export interface AutoModeStatus {
  enabled: boolean;
  /** 'red' while the red-team envelope is active, else 'auto'. */
  profile: 'auto' | 'red';
  continuations: number;
  maxContinuations: number;
  approves: string[];
  requiresApproval: string[];
}

/**
 * Auto-working mode.
 *
 * Two behaviours, both off by default:
 *   1. approvals inside a declared envelope are granted without prompting;
 *   2. when the model's own plan still has open steps, Orbit continues by
 *      itself instead of waiting for the user to say "keep going".
 *
 * Deletions and secret files stay outside the envelope unless the user
 * explicitly widens it, and the shell block list still applies. Auto mode
 * widens *approval*, never the workspace boundary.
 */
export class AutoMode {
  private config: AutoModeConfig;
  /** Security-research envelope; active only while the red profile is on. */
  private readonly redConfig: AutoModeConfig;
  private profile: 'auto' | 'red' = 'auto';
  private on: boolean;
  private continuations = 0;
  /** The planner seen last, and its revision when the user last asked for something. */
  private planner: Planner | undefined;
  private planRevisionAtRequest: number | null = null;
  private listeners = new Set<(enabled: boolean) => void>();

  constructor(config: AutoModeConfig, redConfig?: RedModeConfig) {
    this.config = config;
    // The red envelope reuses the auto-mode shape; its `enabled` flag is read
    // separately by the caller, so it is dropped from the approval config here.
    this.redConfig = redConfig
      ? {
          approveWrites: redConfig.approveWrites,
          approveShell: redConfig.approveShell,
          approveDeletes: redConfig.approveDeletes,
          approveSensitive: redConfig.approveSensitive,
          approveNetwork: redConfig.approveNetwork,
          maxContinuations: redConfig.maxContinuations,
          enabled: false,
        }
      : { ...config };
    this.on = config.enabled;
  }

  /** The envelope the approver and continuation logic read right now. */
  private active(): AutoModeConfig {
    return this.profile === 'red' ? this.redConfig : this.config;
  }

  get isRed(): boolean {
    return this.on && this.profile === 'red';
  }

  get enabled(): boolean {
    return this.on;
  }

  setConfig(config: AutoModeConfig): void {
    this.config = config;
  }

  getConfig(): AutoModeConfig {
    return this.config;
  }

  onChange(listener: (enabled: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  set(enabled: boolean): boolean {
    if (!enabled) this.profile = 'auto';
    if (this.on === enabled) return this.on;
    this.on = enabled;
    this.continuations = 0;
    log.info(enabled ? 'auto mode enabled' : 'auto mode disabled');
    for (const listener of this.listeners) listener(this.on);
    return this.on;
  }

  /**
   * Turn the red-team envelope on or off. On implies auto mode on. The
   * approver reads the active envelope live, so an already-running auto session
   * switches envelope without re-installing anything; listeners are still
   * notified so the UI can repaint its badge.
   */
  setRed(enabled: boolean): boolean {
    this.profile = enabled ? 'red' : 'auto';
    this.continuations = 0;
    const wasOn = this.on;
    this.on = enabled ? true : this.on;
    log.info(enabled ? 'red-team mode enabled' : 'red-team mode disabled');
    if (this.on !== wasOn) for (const listener of this.listeners) listener(this.on);
    for (const listener of this.profileListeners) listener(this.profile);
    return this.on;
  }

  private readonly profileListeners = new Set<(profile: 'auto' | 'red') => void>();

  onProfileChange(listener: (profile: 'auto' | 'red') => void): () => void {
    this.profileListeners.add(listener);
    return () => this.profileListeners.delete(listener);
  }

  toggle(): boolean {
    return this.set(!this.on);
  }

  /** The approval rule handed to the PermissionManager while auto mode is on. */
  approver: AutoApprover = (request: PermissionRequest): boolean => {
    if (!this.on) return false;

    // Destructive and secret-sharing decisions stay with the human unless the
    // user has explicitly opted in.
    const config = this.active();
    if (request.destructive) return config.approveDeletes;
    if (request.sensitive) return config.approveSensitive;

    switch (request.category) {
      case 'read':
      case 'search':
        return true;
      case 'write':
        return config.approveWrites;
      case 'shell':
        return config.approveShell;
      case 'delete':
        return config.approveDeletes;
      case 'network':
        return config.approveNetwork;
      default:
        return false;
    }
  };

  resetContinuations(): void {
    this.continuations = 0;
    // A new request from the user: remember where the plan stood, so a plan
    // left over from an earlier task cannot drive continuations of this one.
    this.planRevisionAtRequest = this.planner?.revision ?? null;
  }

  get continuationCount(): number {
    return this.continuations;
  }

  get continuationsLeft(): number {
    return Math.max(0, this.active().maxContinuations - this.continuations);
  }

  /**
   * Decide whether to keep working after a turn ends. Continues only while the
   * model's own plan still has open steps, and only up to the configured limit.
   */
  nextContinuation(planner: Planner, reason: TurnEndReason): string | null {
    this.planner = planner;
    if (!this.on) return null;
    if (reason !== 'complete' && reason !== 'max-iterations') return null;
    if (this.continuations >= this.active().maxContinuations) return null;

    if (reason === 'max-iterations') {
      this.continuations++;
      return 'Continue from where you stopped. Keep going until the task is done.';
    }

    if (planner.isEmpty || planner.isComplete) return null;
    // Only a plan worked on since the user's latest request is this task's plan.
    if (this.planRevisionAtRequest !== null && planner.revision === this.planRevisionAtRequest) {
      return null;
    }

    const next = planner.current.find(
      (step) => step.status === 'active' || step.status === 'pending',
    );
    if (!next) return null;

    this.continuations++;
    return [
      'Continue with your plan without waiting for further input.',
      `The next open step is: ${next.title}`,
      'Work through the remaining steps, update the plan as you go, and stop when every step is done or you need a decision only the user can make.',
    ].join('\n');
  }

  status(): AutoModeStatus {
    const config = this.active();
    const approves: string[] = ['read', 'search'];
    const requires: string[] = [];

    (config.approveWrites ? approves : requires).push('write');
    (config.approveShell ? approves : requires).push('shell');
    (config.approveDeletes ? approves : requires).push('delete');
    (config.approveSensitive ? approves : requires).push('secrets');
    (config.approveNetwork ? approves : requires).push('network');

    return {
      enabled: this.on,
      profile: this.profile,
      continuations: this.continuations,
      maxContinuations: config.maxContinuations,
      approves,
      requiresApproval: requires,
    };
  }

  describe(): string {
    const status = this.status();
    if (!status.enabled) return 'off — every restricted operation asks first';
    return `on — auto-approves ${status.approves.join(', ')}; still asks for ${status.requiresApproval.join(', ')}; up to ${status.maxContinuations} self-continuations`;
  }
}
