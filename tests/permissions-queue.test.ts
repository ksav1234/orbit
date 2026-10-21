import { describe, expect, it } from 'vitest';
import { PermissionManager, type PermissionRequest } from '../src/permissions/manager.js';
import { matchesGlob } from '../src/util/glob.js';
import { dropLastCodePoint } from '../src/ui/input-buffer.js';
import { deferred } from '../src/util/async.js';

const policy = { read: 'allow', search: 'allow', write: 'ask', delete: 'ask', shell: 'ask', network: 'ask' } as const;

const request = (title: string): PermissionRequest => ({ category: 'write', tool: 'write_file', title });

describe('permission prompts', () => {
  it('shows one prompt at a time and keeps each answer with its own request', async () => {
    const manager = new PermissionManager({ policy: { ...policy } });
    const shown: string[] = [];
    const gates: Array<ReturnType<typeof deferred<{ choice: 'redirect'; instruction: string }>>> = [];
    manager.setPrompter(async (req) => {
      shown.push(req.title);
      const gate = deferred<{ choice: 'redirect'; instruction: string }>();
      gates.push(gate);
      return gate.promise;
    });

    const first = manager.check(request('A'));
    const second = manager.check(request('B'));
    await new Promise((r) => setTimeout(r, 10));
    // B waits until A is answered.
    expect(shown).toEqual(['A']);

    gates[0]!.resolve({ choice: 'redirect', instruction: 'do A differently' });
    await new Promise((r) => setTimeout(r, 10));
    expect(shown).toEqual(['A', 'B']);
    gates[1]!.resolve({ choice: 'redirect', instruction: 'do B differently' });

    expect((await first).reason).toContain('do A differently');
    expect((await second).reason).toContain('do B differently');
  });

  it('carries the hunk selection on the answer', async () => {
    const manager = new PermissionManager({ policy: { ...policy } });
    manager.setPrompter(async () => ({ choice: 'partial', hunks: [0, 2] }));
    const result = await manager.check({ ...request('A'), hunks: [] });
    expect(result).toMatchObject({ granted: true, choice: 'partial', selectedHunks: [0, 2] });
  });

  it('denies a prompt whose turn was cancelled, even if the prompter never answers', async () => {
    const manager = new PermissionManager({ policy: { ...policy } });
    manager.setPrompter(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = manager.check(request('A'), controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({ granted: false, choice: 'deny' });
  });

  it('still accepts a bare choice from simple prompters', async () => {
    const manager = new PermissionManager({ policy: { ...policy } });
    manager.setPrompter(async () => 'once');
    expect((await manager.check(request('A'))).granted).toBe(true);
  });

  it('never treats "redirect" on a sensitive file as consent', async () => {
    const manager = new PermissionManager({ policy: { ...policy, read: 'allow' } });
    manager.setPrompter(async () => ({ choice: 'redirect', instruction: 'no' }));
    const result = await manager.check({ category: 'read', tool: 'read_file', title: '.env', sensitive: true });
    expect(result.granted).toBe(false);
  });
});

describe('glob', () => {
  it('keeps a negated class inside one path segment', () => {
    expect(matchesGlob('a/b', 'a[!x]b')).toBe(false);
    expect(matchesGlob('ayb', 'a[!x]b')).toBe(true);
  });

  it.runIf(process.platform === 'win32')('accepts backslash patterns on Windows', () => {
    expect(matchesGlob('src/x/y.ts', 'src\\**\\*.ts')).toBe(true);
  });
});

describe('text input', () => {
  it('backspace removes a whole emoji', () => {
    expect(dropLastCodePoint('ok 🚀')).toBe('ok ');
    expect(dropLastCodePoint('abc')).toBe('ab');
    expect(dropLastCodePoint('')).toBe('');
  });
});
