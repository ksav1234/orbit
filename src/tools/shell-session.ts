import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../util/logger.js';
import type { Sandbox } from '../permissions/sandbox.js';

const log = createLogger('shell-session');

const ENV_MARKER = '---ORBIT-ENV---';
const CRLF = '\r\n';
/** Guard against a runaway environment being carried between commands. */
const MAX_ENV_VARS = 400;
const MAX_ENV_VALUE = 8_000;

/**
 * Variables that describe the machine or the current process rather than
 * anything the user set, and so must not be carried forward. `PWD` in
 * particular would fight with the tracked working directory.
 */
const NOT_INHERITED = new Set([
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  '=EXITCODE',
  'PROMPT',
  'ERRORLEVEL',
  'CD',
  'RANDOM',
  'SECONDS',
]);

export interface PreparedShellRun {
  /** What to spawn, replacing the raw command string. */
  command: string;
  args: string[];
  /**
   * Environment overrides accumulated so far. An `undefined` value is a
   * variable the session unset; spawn leaves undefined entries out.
   */
  env: Record<string, string | undefined>;
  cwd: string;
  /** Call once the command has finished, whatever its exit code. */
  finish(): Promise<void>;
}

/**
 * Carries shell state between commands, so `cd` and `export` mean something.
 *
 * Each command still runs in its own process — that is what keeps exit codes,
 * timeouts and cancellation exact. What persists is the *state*: after a command
 * finishes, the shell writes its working directory and environment to a file,
 * and the next command starts from those. A long-lived interactive shell would
 * be the other approach, and would mean parsing prompts to guess where one
 * command's output ends, which is not something to build a timeout on.
 *
 * The command is written to a script file rather than passed as a shell string.
 * That sidesteps quoting differences between `cmd.exe` and `sh`, and lets a
 * multi-line command work unchanged.
 */
export class ShellSession {
  private cwd: string;
  private env: Record<string, string> = {};
  /** Inherited variables a command unset, so they stay unset. */
  private removed = new Set<string>();
  private readonly root: string;

  constructor(private readonly sandbox: Sandbox) {
    this.root = sandbox.root;
    this.cwd = sandbox.root;
  }

  /** Where the next command will run. */
  currentCwd(): string {
    return this.cwd;
  }

  /**
   * Variables carried over from earlier commands, to spread over the parent
   * environment. Unset variables appear as `undefined`.
   */
  currentEnv(): Readonly<Record<string, string | undefined>> {
    const env: Record<string, string | undefined> = {};
    for (const name of this.removed) env[name] = undefined;
    return Object.assign(env, this.env);
  }

  /** Forget everything, back to a fresh shell in the workspace root. */
  reset(): void {
    this.cwd = this.root;
    this.env = {};
    this.removed = new Set();
  }

  /** Point the session at a directory explicitly (the `cwd` tool argument). */
  useCwd(dir: string): void {
    this.cwd = dir;
  }

  /**
   * Wrap a command so its resulting directory and environment can be read back.
   *
   * The trailing capture only runs if the command lets the script continue — a
   * command ending in `exit` skips it, and the session simply keeps the state it
   * already had. That is the right failure mode: stale state beats invented
   * state.
   */
  async prepare(command: string): Promise<PreparedShellRun> {
    // A directory removed since the last `cd` would make every spawn fail
    // with an ENOENT that reads like "command not found".
    const cwdStat = await fs.stat(this.cwd).catch(() => null);
    if (!cwdStat?.isDirectory()) {
      log.debug('session directory is gone; back to the workspace root', { cwd: this.cwd });
      this.cwd = this.root;
    }

    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-shell-'));
    const statePath = path.join(scratch, 'state');
    const windows = process.platform === 'win32';
    const scriptPath = path.join(scratch, windows ? 'run.cmd' : 'run.sh');
    const commandPath = path.join(scratch, 'command.cmd');

    if (windows) {
      // Invoking a `.cmd` shim (npm, npx, tsc…) from a batch file without
      // `call` transfers control for good, so the state capture below would
      // never run. Running the command from its own file via `call` brings
      // control back, in the same cmd process, so `cd` still carries.
      //
      // Inside a batch file `%` means something else than at the prompt
      // (`echo 100%` loses its sign, `for %f` is a syntax error), so it is
      // escaped back to command-line meaning first.
      const body = escapeBatchPercents(command, (name) => this.isDefined(name, command));
      await fs.writeFile(commandPath, ['@echo off', body, ''].join(CRLF), 'utf8');
    }

    const script = windows
      ? [
          '@echo off',
          // UTF-8 for the rest of this script and the state file it writes:
          // under the OEM code page a non-ASCII directory or variable came
          // back garbled. The original page is restored afterwards, because
          // the console is shared with Orbit's own terminal.
          'for /f "tokens=2 delims=:." %%p in (\'chcp\') do set /a __ORBIT_CP=%%p >nul 2>nul',
          'chcp 65001 >nul 2>nul',
          `call "${commandPath}"`,
          'set __ORBIT_RC=%ERRORLEVEL%',
          `> "${statePath}" (cd & echo ${ENV_MARKER} & set)`,
          'if defined __ORBIT_CP chcp %__ORBIT_CP% >nul 2>nul',
          'exit /b %__ORBIT_RC%',
          '',
        ].join('\r\n')
      : [
          command,
          '__ORBIT_RC=$?',
          // NUL-separated where supported, so a value containing a newline
          // cannot be misread as another variable.
          `{ pwd; printf '%s\\n' '${ENV_MARKER}'; env -0 2>/dev/null || env; } > '${statePath}' 2>/dev/null`,
          'exit $__ORBIT_RC',
          '',
        ].join('\n');

    await fs.writeFile(scriptPath, script, 'utf8');
    if (!windows) await fs.chmod(scriptPath, 0o700).catch(() => {});

    const prepared: PreparedShellRun = {
      // On Windows the `.cmd` goes through the spawn preparation that already
      // knows how to quote a batch shim for `cmd.exe`; hand-rolling the outer
      // quotes here produced a mangled path.
      //
      // On POSIX the wrapper is written in POSIX shell — `$?`, `{ }`, `exit` —
      // so it has to run under `sh`. Honouring `$SHELL` would hand it to fish
      // or csh, where none of that parses.
      command: windows ? scriptPath : '/bin/sh',
      args: windows ? [] : [scriptPath],
      env: { ...this.currentEnv() },
      cwd: this.cwd,
      finish: async () => {
        await this.absorb(statePath);
        await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
      },
    };
    return prepared;
  }

  /** Read the state the wrapper wrote, if it got that far. */
  private async absorb(statePath: string): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(statePath, 'utf8');
    } catch {
      return; // The command exited the script early. Keep what we had.
    }

    const marker = raw.indexOf(ENV_MARKER);
    if (marker === -1) return;

    const reportedCwd = raw.slice(0, marker).trim().split(/\r?\n/)[0]?.trim();
    if (reportedCwd) this.adoptCwd(reportedCwd);

    const envText = raw.slice(marker + ENV_MARKER.length);
    this.adoptEnv(envText);
  }

  /**
   * Follow the command into its new directory, but only inside the workspace.
   *
   * A `cd /` must not silently move every later command outside the sandbox —
   * the boundary is the whole point, and a persistent shell is exactly the
   * feature that could erode it by accident.
   */
  private adoptCwd(reported: string): void {
    const resolved = path.resolve(reported);
    try {
      const inside = this.sandbox.resolve(resolved);
      this.cwd = inside.absolute;
    } catch {
      log.debug('command left the workspace; keeping the previous directory', {
        reported: resolved,
      });
    }
  }

  private adoptEnv(text: string): void {
    const reported = parseEnvDump(text);
    const next: Record<string, string> = {};
    const seen = new Set<string>();
    const windows = process.platform === 'win32';
    const key = (name: string) => (windows ? name.toUpperCase() : name);
    let count = 0;
    let complete = true;

    for (const [name, value] of reported) {
      seen.add(key(name));
      if (NOT_INHERITED.has(name) || name.startsWith('__ORBIT_')) continue;
      if (value.length > MAX_ENV_VALUE) continue;
      // Only carry what differs from the parent process, so the overrides stay
      // a small, inspectable set rather than a copy of the whole environment.
      if (process.env[name] === value) continue;
      if (count >= MAX_ENV_VARS) {
        complete = false;
        break;
      }
      next[name] = value;
      count += 1;
    }

    // An inherited variable missing from the dump was unset by the command.
    // Only trusted when the dump was read whole; a truncated one would make
    // everything after the cut look unset.
    const removed = new Set<string>();
    if (complete && reported.length > 0) {
      for (const name of Object.keys(process.env)) {
        if (seen.has(key(name)) || NOT_INHERITED.has(name) || name.startsWith('=')) continue;
        // Orbit itself strips this from children; that is not the user's unset.
        if (name === 'NODE_ENV') continue;
        removed.add(name);
      }
    }

    this.env = next;
    this.removed = removed;
  }

  /** Whether `%name%` would expand at the prompt, for the batch escaper. */
  private isDefined(name: string, command: string): boolean {
    const upper = name.toUpperCase();
    if (DYNAMIC_CMD_VARIABLES.has(upper)) return true;
    const inEnv = (env: Record<string, string | undefined>) =>
      Object.keys(env).some((key) => key.toUpperCase() === upper && env[key] !== undefined);
    if (inEnv(this.env)) return !this.removed.has(name);
    if ([...this.removed].some((key) => key.toUpperCase() === upper)) return false;
    if (inEnv(process.env)) return true;
    // Set by an earlier line of the same (multi-line) command.
    return new RegExp(`\\bset\\s+"?${escapeRegExp(name)}=`, 'i').test(command);
  }
}

/** Variables cmd.exe computes on the fly; they are never in the environment. */
const DYNAMIC_CMD_VARIABLES = new Set([
  'CD',
  'DATE',
  'TIME',
  'RANDOM',
  'ERRORLEVEL',
  'CMDEXTVERSION',
  'CMDCMDLINE',
  'HIGHESTNUMANODENUMBER',
  '__CD__',
  '__APPDIR__',
]);

const BATCH_VARIABLE =
  /^%([A-Za-z_][A-Za-z0-9_#$'()*+,\-.?@[\]`{}~]*)(:~-?\d+(?:,-?\d+)?|:[^%=\r\n]+=[^%\r\n]*)?%/;

/**
 * Rewrite a command typed for the cmd prompt so it means the same inside a
 * batch file.
 *
 * At the prompt `%NAME%` expands only when NAME is defined, and every other
 * `%` is literal. In a batch file an undefined `%NAME%` becomes empty, a lone
 * `%` is dropped, and `%f` is a batch parameter — so all of those are
 * doubled, and only references that would really expand are left alone.
 */
export function escapeBatchPercents(command: string, isDefined: (name: string) => boolean): string {
  let out = '';
  let i = 0;
  while (i < command.length) {
    const char = command[i]!;
    if (char !== '%') {
      out += char;
      i += 1;
      continue;
    }
    const match = BATCH_VARIABLE.exec(command.slice(i));
    if (match && isDefined(match[1]!)) {
      out += match[0];
      i += match[0].length;
    } else {
      out += '%%';
      i += 1;
    }
  }
  return out;
}

/**
 * Parse `env -0` output (NUL-separated) or, where that is unsupported, plain
 * `env`/`set` output. In the line form, a line that does not start with a
 * plausible name is the continuation of a multi-line value.
 */
export function parseEnvDump(text: string): Array<[string, string]> {
  const body = text.replace(/^[^\S\r\n]*\r?\n/, '');
  const entries: Array<[string, string]> = [];

  if (body.includes('\0')) {
    for (const record of body.split('\0')) {
      const split = record.indexOf('=');
      if (split <= 0) continue;
      entries.push([record.slice(0, split), record.slice(split + 1)]);
    }
    return entries;
  }

  for (const line of body.split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_.()-]*)=/.exec(line);
    if (match) {
      entries.push([match[1]!, line.slice(match[0].length)]);
    } else if (entries.length > 0 && line !== '') {
      const last = entries[entries.length - 1]!;
      last[1] += `\n${line}`;
    }
  }
  return entries;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
