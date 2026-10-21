import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ShellSession, escapeBatchPercents, parseEnvDump } from '../src/tools/shell-session.js';
import { Sandbox } from '../src/permissions/sandbox.js';
import { executeCommandTool } from '../src/tools/terminal.js';
import { ToolsConfigSchema, PermissionPolicySchema } from '../src/config/schema.js';
import { PermissionManager } from '../src/permissions/manager.js';
import { detectWorkspace } from '../src/tools/project.js';
import type { ToolContext } from '../src/tools/registry.js';
import { makeTempWorkspace, removeTempWorkspace } from './helpers.js';

const isWindows = process.platform === 'win32';

describe('escaping % for a batch file', () => {
  const defined = (name: string) => ['PATH', 'USERPROFILE'].includes(name.toUpperCase());

  it('doubles a lone percent sign', () => {
    expect(escapeBatchPercents('echo 100%', defined)).toBe('echo 100%%');
  });

  it('doubles format placeholders that are not variables', () => {
    expect(escapeBatchPercents('git log --format="%H %s"', defined)).toBe('git log --format="%%H %%s"');
    // %h%n looks like a variable reference, but h is not defined.
    expect(escapeBatchPercents('git log --format=%h%n', defined)).toBe('git log --format=%%h%%n');
  });

  it('turns a prompt-style for variable into the batch form', () => {
    expect(escapeBatchPercents('for %f in (*) do echo %f', defined)).toBe('for %%f in (*) do echo %%f');
  });

  it('leaves real variable references alone, with or without modifiers', () => {
    expect(escapeBatchPercents('echo %PATH%', defined)).toBe('echo %PATH%');
    expect(escapeBatchPercents('echo %PATH:~0,3%', defined)).toBe('echo %PATH:~0,3%');
    expect(escapeBatchPercents('echo %USERPROFILE:\\=/%', defined)).toBe('echo %USERPROFILE:\\=/%');
  });
});

describe('reading an environment dump', () => {
  it('parses NUL-separated output, including values with newlines', () => {
    const dump = '\nA=1\0B=two\nlines\0C=x=y\0';
    expect(parseEnvDump(dump)).toEqual([
      ['A', '1'],
      ['B', 'two\nlines'],
      ['C', 'x=y'],
    ]);
  });

  it('keeps going past a blank line and folds continuation lines', () => {
    const dump = '\nA=1\nB=first\nsecond\n\nC=3\n';
    expect(parseEnvDump(dump)).toEqual([
      ['A', '1'],
      ['B', 'first\nsecond'],
      ['C', '3'],
    ]);
  });
});

describe('a shell session on the real shell', () => {
  let workspace = '';

  beforeEach(async () => {
    workspace = await makeTempWorkspace('orbit-sh-batch-');
  });

  afterEach(async () => {
    delete process.env.ORBIT_INHERITED_TEST;
    await removeTempWorkspace(workspace);
  });

  async function makeContext(session: ShellSession): Promise<ToolContext> {
    return {
      sandbox: new Sandbox({ root: workspace }),
      permissions: new PermissionManager({ policy: PermissionPolicySchema.parse({}), interactive: false }),
      config: ToolsConfigSchema.parse({}),
      cwd: workspace,
      signal: new AbortController().signal,
      progress: () => {},
      workspace: await detectWorkspace(workspace),
      visionAvailable: false,
      shellSession: session,
    } as ToolContext;
  }

  it('keeps an inherited variable unset once a command unsets it', async () => {
    process.env.ORBIT_INHERITED_TEST = 'present';
    const session = new ShellSession(new Sandbox({ root: workspace }));
    const context = await makeContext(session);

    await executeCommandTool.execute(
      { command: isWindows ? 'set ORBIT_INHERITED_TEST=' : 'unset ORBIT_INHERITED_TEST' },
      context,
    );
    const result = await executeCommandTool.execute(
      { command: isWindows ? 'if defined ORBIT_INHERITED_TEST (echo still-set) else (echo gone)' : 'echo "${ORBIT_INHERITED_TEST:-gone}"' },
      context,
    );
    // The first line echoes the command itself.
    const output = result.content.split('\n').slice(1).join('\n');
    expect(output).toContain('gone');
    expect(output).not.toContain('still-set');
  });

  it.runIf(isWindows)('treats % the way the cmd prompt does', async () => {
    const session = new ShellSession(new Sandbox({ root: workspace }));
    const context = await makeContext(session);

    const percent = await executeCommandTool.execute({ command: 'echo 100%' }, context);
    expect(percent.content).toContain('100%');

    const loop = await executeCommandTool.execute({ command: 'for %f in (a b) do @echo item-%f' }, context);
    expect(loop.ok).toBe(true);
    expect(loop.content).toContain('item-a');
    expect(loop.content).toContain('item-b');

    const variable = await executeCommandTool.execute({ command: 'echo [%OS%]' }, context);
    expect(variable.content).toContain('[Windows_NT]');
  });

  it.runIf(isWindows)('follows cd into a directory with a non-ASCII name', async () => {
    const name = 'Документы';
    await fs.mkdir(path.join(workspace, name));
    const session = new ShellSession(new Sandbox({ root: workspace }));
    const context = await makeContext(session);

    await executeCommandTool.execute({ command: `cd ${name}` }, context);
    expect(session.currentCwd()).toBe(path.join(workspace, name));
    const after = await executeCommandTool.execute({ command: 'cd' }, context);
    expect(after.ok).toBe(true);
  });
});
