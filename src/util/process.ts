import { spawn, type SpawnOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { childEnv } from './env.js';
import { CancelledError } from './errors.js';
import { createLogger } from './logger.js';

const log = createLogger('process');

/**
 * Find an executable on PATH, honouring PATHEXT on Windows.
 *
 * Node's `spawn` without a shell resolves only real executables, so a bare
 * `npx` or `rg` — which ship as `.cmd` shims on Windows — fails with ENOENT.
 */
function findOnPath(command: string): string | null {
  if (command.includes('/') || command.includes('\\')) return command;

  let extensions = [''];
  if (process.platform === 'win32') {
    const pathExt = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    // Windows needs an extension to execute anything. Trying the bare name
    // first would match the extensionless shell script that tools like npm
    // ship for Git Bash, which CreateProcess cannot run.
    const alreadyHasOne = pathExt.some((extension) =>
      command.toLowerCase().endsWith(extension.toLowerCase()),
    );
    extensions = alreadyHasOne ? [''] : pathExt;
  }

  const directories = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);

  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Not here; keep looking.
      }
    }
  }
  return null;
}

/** Characters cmd.exe acts on; escaped with `^`, quotes included. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Quote an argument for a program launched through `cmd.exe /d /s /c`.
 *
 * Two parsers see it: cmd.exe, then the program's own argv parser. The value
 * is first quoted for the program (backslashes before a quote doubled, quote
 * as `\"`), then every cmd metacharacter — the quotes too — is caret-escaped.
 * cmd.exe does not honour `\"`, so without that a `"` in the value would end
 * the quoted region and leave `&` or `%VAR%` live. Batch shims (npx, rg, …)
 * forward their arguments through `%*`, which cmd parses a second time, so
 * the caret escaping is applied twice.
 */
function quoteForCmd(value: string): string {
  const forProgram = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  const quoted = `"${forProgram}"`.replace(CMD_META, '^$1');
  return quoted.replace(CMD_META, '^$1');
}

export interface PreparedSpawn {
  command: string;
  args: string[];
  verbatim: boolean;
}

/**
 * Make a command runnable by `spawn` without a shell on every platform.
 *
 * On Windows a `.cmd`/`.bat` shim cannot be executed directly, so it is routed
 * through `cmd.exe /d /s /c` with each argument quoted. Everywhere else the
 * command is passed through untouched.
 */
export function prepareSpawn(command: string, args: string[] = []): PreparedSpawn {
  if (process.platform !== 'win32') return { command, args, verbatim: false };

  const resolved = findOnPath(command);
  if (!resolved) return { command, args, verbatim: false };

  if (/\.(cmd|bat)$/i.test(resolved)) {
    const line = [
      resolved.replace(CMD_META, '^$1'),
      ...args.map(quoteForCmd),
    ].join(' ');
    return {
      command: process.env.ComSpec ?? 'cmd.exe',
      // The outer quotes are required: when the string after /c both starts and
      // ends with a quote, cmd.exe strips that outer pair and runs the rest as
      // written. Without them it splits "C:\Program Files\..." at the space.
      args: ['/d', '/s', '/c', `"${line}"`],
      // Node would re-quote the assembled line and break it.
      verbatim: true,
    };
  }

  return { command: resolved, args, verbatim: false };
}

export interface RunOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Hard cap on captured output; the rest is dropped and reported. */
  maxOutputChars?: number;
  /** Run through the platform shell (needed for pipes, globs, &&). */
  shell?: boolean;
  input?: string;
  /** Called with each chunk as it arrives, for live output rendering. */
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Interleaved stdout+stderr in arrival order. */
  output: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
}

/**
 * Spawn a child process with cancellation, a timeout, and bounded output.
 * Cancellation and timeouts terminate the whole process tree where possible.
 */
/**
 * POSIX process groups of commands still running.
 *
 * Each command runs in its own group so a cancel reaches its whole tree — but
 * that also takes it out of the terminal's foreground group, so it no longer
 * gets the Ctrl+C that ends Orbit. Without this, quitting Orbit mid-command
 * would leave the command (and everything it started) running as an orphan.
 */
const liveGroups = new Set<number>();
let exitHookInstalled = false;

function trackGroup(pid: number): void {
  liveGroups.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const group of liveGroups) {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
}

export function runCommand(options: RunOptions): Promise<RunResult> {
  const {
    command,
    args = [],
    cwd,
    env,
    signal,
    timeoutMs = 120_000,
    maxOutputChars = 200_000,
    shell = false,
    input,
    onOutput,
  } = options;

  return new Promise<RunResult>((resolve, reject) => {
    const started = Date.now();

    // A shell command is handed to the shell verbatim; a direct invocation is
    // resolved so Windows batch shims still work.
    const prepared = shell
      ? { command, args, verbatim: false }
      : prepareSpawn(command, args);

    const posix = process.platform !== 'win32';
    const spawnOptions: SpawnOptions = {
      cwd,
      env: childEnv(env),
      shell,
      // Its own process group on POSIX, so a kill reaches everything the shell
      // started (`npm test` under `sh -c`), not just the shell.
      detached: posix,
      windowsHide: true,
      windowsVerbatimArguments: prepared.verbatim,
      stdio: ['pipe', 'pipe', 'pipe'],
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(prepared.command, prepared.args, spawnOptions);
    } catch (error) {
      reject(error);
      return;
    }

    const group = posix ? child.pid : undefined;
    if (group !== undefined) trackGroup(group);

    let stdout = '';
    let stderr = '';
    let output = '';
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const append = (chunk: string, stream: 'stdout' | 'stderr') => {
      onOutput?.(chunk, stream);
      if (output.length >= maxOutputChars) {
        truncated = true;
        return;
      }
      const room = maxOutputChars - output.length;
      const slice = chunk.length > room ? chunk.slice(0, room) : chunk;
      if (slice.length < chunk.length) truncated = true;
      output += slice;
      if (stream === 'stdout') stdout += slice;
      else stderr += slice;
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => append(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: string) => append(chunk, 'stderr'));

    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, sig);
      } catch {
        // The group is already gone, or was never created: signal the child.
        child.kill(sig);
      }
    };

    const kill = () => {
      if (child.pid === undefined) return;
      try {
        if (!posix) {
          // taskkill terminates the whole tree; npm/git spawn helper processes.
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
          killer.on('error', (error) => log.debug('taskkill failed', { error: String(error) }));
        } else {
          signalGroup('SIGTERM');
          setTimeout(() => {
            if (!settled) signalGroup('SIGKILL');
          }, 2000).unref();
        }
      } catch (error) {
        log.debug('failed to terminate child process', { error: String(error) });
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);

    const onAbort = () => {
      cancelled = true;
      kill();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    let drainTimer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      settled = true;
      if (group !== undefined) liveGroups.delete(group);
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (error) => {
      cleanup();
      if (cancelled) {
        reject(new CancelledError());
        return;
      }
      reject(error);
    });

    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      cleanup();
      resolve({
        code,
        signal: sig,
        stdout,
        stderr,
        output,
        durationMs: Date.now() - started,
        timedOut,
        cancelled,
        truncated,
      });
    };

    child.on('close', finish);
    // A process that left a background child holding stdout open never emits
    // 'close'. Once it has exited, give the pipes a moment to drain, then
    // report rather than hang.
    child.on('exit', (code, sig) => {
      drainTimer = setTimeout(() => finish(code, sig), 1000);
    });

    // A child that exits without reading its input raises EPIPE here, which
    // would otherwise crash Orbit as an unhandled 'error' event.
    child.stdin?.on('error', (error) => log.debug('child stdin closed early', { error: String(error) }));

    if (input !== undefined) {
      child.stdin?.write(input);
      child.stdin?.end();
    } else {
      child.stdin?.end();
    }
  });
}

const availability = new Map<string, boolean>();

/** Cache whether an external binary (rg, git, …) is on PATH. */
export async function isCommandAvailable(command: string): Promise<boolean> {
  const cached = availability.get(command);
  if (cached !== undefined) return cached;
  try {
    const result = await runCommand({
      command,
      args: ['--version'],
      timeoutMs: 5000,
      maxOutputChars: 2000,
    });
    const ok = result.code === 0;
    availability.set(command, ok);
    return ok;
  } catch {
    availability.set(command, false);
    return false;
  }
}

export function resetCommandAvailabilityCache(): void {
  availability.clear();
}
