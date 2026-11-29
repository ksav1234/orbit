import { describe, expect, it } from 'vitest';
import { AutoMode } from '../src/agent/autopilot.js';
import { AutoModeConfigSchema, RedModeConfigSchema } from '../src/config/schema.js';
import { buildSystemPrompt, RED_TEAM_SECTION } from '../src/agent/prompts.js';
import type { PermissionRequest } from '../src/permissions/manager.js';

const req = (category: PermissionRequest['category'], extra: Partial<PermissionRequest> = {}): PermissionRequest => ({
  category,
  tool: category,
  title: category,
  ...extra,
});

function redAutoMode(redOverrides = {}) {
  return new AutoMode(
    AutoModeConfigSchema.parse({}),
    RedModeConfigSchema.parse(redOverrides),
  );
}

describe('red-team mode envelope', () => {
  it('auto-approves the full in-workspace envelope once on', () => {
    const auto = redAutoMode();
    expect(auto.setRed(true)).toBe(true);
    expect(auto.isRed).toBe(true);
    for (const category of ['read', 'search', 'write', 'shell', 'network'] as const) {
      expect(auto.approver(req(category))).toBe(true);
    }
    expect(auto.approver(req('delete', { destructive: true }))).toBe(true);
    expect(auto.approver(req('read', { sensitive: true }))).toBe(true);
  });

  it('does nothing while off, even with the red config present', () => {
    const auto = redAutoMode();
    expect(auto.approver(req('shell'))).toBe(false);
    expect(auto.approver(req('network'))).toBe(false);
  });

  it('plain auto mode still asks for network and deletes', () => {
    const auto = redAutoMode();
    auto.set(true); // ordinary auto, not red
    expect(auto.approver(req('shell'))).toBe(true);
    expect(auto.approver(req('network'))).toBe(false);
    expect(auto.approver(req('delete', { destructive: true }))).toBe(false);
  });

  it('turning auto off also drops the red profile', () => {
    const auto = redAutoMode();
    auto.setRed(true);
    expect(auto.isRed).toBe(true);
    auto.set(false);
    expect(auto.isRed).toBe(false);
    expect(auto.approver(req('shell'))).toBe(false);
  });

  it('reports the red profile in its status', () => {
    const auto = redAutoMode();
    auto.setRed(true);
    const status = auto.status();
    expect(status.profile).toBe('red');
    expect(status.approves).toContain('network');
    expect(status.approves).toContain('delete');
  });

  it('respects a narrowed red config', () => {
    const auto = redAutoMode({ approveDeletes: false, approveSensitive: false });
    auto.setRed(true);
    expect(auto.approver(req('shell'))).toBe(true);
    expect(auto.approver(req('delete', { destructive: true }))).toBe(false);
    expect(auto.approver(req('read', { sensitive: true }))).toBe(false);
  });

  it('notifies profile listeners on the switch', () => {
    const auto = redAutoMode();
    const seen: Array<'auto' | 'red'> = [];
    auto.onProfileChange((profile) => seen.push(profile));
    auto.setRed(true);
    auto.setRed(false);
    expect(seen).toEqual(['red', 'auto']);
  });
});

describe('red-team prompt section', () => {
  it('is added to the system prompt only when security mode is on', () => {
    const base = {
      workspace: {
        root: '/ws', name: 'ws', languages: [], frameworks: [], manifests: [],
        scripts: {}, git: false, topLevel: [],
      },
      permissions: { read: 'allow', search: 'allow', write: 'ask', delete: 'ask', shell: 'ask', network: 'ask' } as never,
      toolNames: [],
      model: 'm',
      provider: 'p',
      visionAvailable: true,
      fallbackToolProtocol: false,
    };
    expect(buildSystemPrompt({ ...base })).not.toContain('Red-team mode');
    const withSection = buildSystemPrompt({ ...base, security: RED_TEAM_SECTION });
    expect(withSection).toContain('AUTHORIZED SECURITY RESEARCH');
    // The guardrails that make unattended running safe are stated in the prompt.
    expect(withSection).toContain('within the authorized scope');
    expect(withSection).toContain('Never fabricate');
  });
});
