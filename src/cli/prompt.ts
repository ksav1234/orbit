import readline from 'node:readline';
import { Writable } from 'node:stream';
import { Chalk } from 'chalk';
import { CancelledError } from '../util/errors.js';
import { detectColorSupport } from '../ui/theme.js';

const paint = new Chalk({ level: detectColorSupport() ? 1 : 0 });

export const ui = {
  title: (text: string) => paint.cyan.bold(text),
  label: (text: string) => paint.gray(text),
  value: (text: string) => paint.white(text),
  ok: (text: string) => paint.green(text),
  warn: (text: string) => paint.yellow(text),
  error: (text: string) => paint.red(text),
  dim: (text: string) => paint.gray(text),
  accent: (text: string) => paint.magenta(text),
};

export function print(line = ''): void {
  process.stdout.write(`${line}\n`);
}

export function printError(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * Every question in a run reads through one line reader.
 *
 * A fresh readline per question loses piped answers: the first interface reads
 * the whole buffered chunk (`printf '1\nkey\n' | orbit provider add`), answers
 * its one question and closes, and the remaining lines go with it. One shared
 * reader with a queue keeps every line for the question that wants it.
 *
 * On a terminal the reader is closed after each answer, as before, so nothing
 * holds stdin in line mode when the interactive UI takes over.
 */
class LineReader {
  private rl: readline.Interface | null = null;
  private readonly lines: string[] = [];
  private waiting: { resolve: (line: string) => void; reject: (error: unknown) => void } | null = null;
  private ended = false;
  /** Suppresses readline's echo while a secret is typed. */
  muted = false;

  private open(): readline.Interface {
    if (this.rl) return this.rl;
    const output = new Writable({
      write: (chunk, _encoding, callback) => {
        if (!this.muted) process.stdout.write(chunk);
        callback();
      },
    });
    const rl = readline.createInterface({
      input: process.stdin,
      output,
      terminal: Boolean(process.stdin.isTTY),
    });
    rl.on('line', (line) => {
      if (this.waiting) {
        const { resolve } = this.waiting;
        this.waiting = null;
        resolve(line);
      } else {
        this.lines.push(line);
      }
    });
    rl.on('SIGINT', () => {
      process.stdout.write('\n');
      this.fail();
      rl.close();
    });
    rl.on('close', () => {
      this.rl = null;
      // End of piped input; a terminal close is our own doing after an answer.
      if (!process.stdin.isTTY) this.ended = true;
      this.fail();
    });
    this.rl = rl;
    return rl;
  }

  private fail(): void {
    if (!this.waiting) return;
    const { reject } = this.waiting;
    this.waiting = null;
    reject(new CancelledError('Input cancelled'));
  }

  /**
   * Write the prompt and wait for one line. Ctrl+C or end of input rejects
   * instead of leaving the promise pending forever, which would let the
   * process drain and exit 0.
   */
  async question(text: string): Promise<string> {
    const queued = this.lines.shift();
    if (queued !== undefined) {
      process.stdout.write(text);
      if (!process.stdin.isTTY) process.stdout.write('\n');
      return queued;
    }
    if (this.ended) throw new CancelledError('Input cancelled');

    const rl = this.open();
    rl.resume();
    rl.setPrompt(text);
    rl.prompt();
    try {
      return await new Promise<string>((resolve, reject) => {
        this.waiting = { resolve, reject };
      });
    } finally {
      if (process.stdin.isTTY) rl.close();
      else if (this.rl) rl.pause();
    }
  }
}

const reader = new LineReader();

export async function ask(prompt: string, defaultValue?: string): Promise<string> {
  const suffix = defaultValue ? ui.dim(` (${defaultValue})`) : '';
  const answer = await reader.question(`${prompt}${suffix}: `);
  return answer.trim() || defaultValue || '';
}

/**
 * Read a secret without echoing it. The key is never printed, logged, or
 * written to the shell history by Orbit.
 */
export async function askSecret(prompt: string): Promise<string> {
  process.stdout.write(`${prompt}: `);
  reader.muted = true;
  try {
    return (await reader.question('')).trim();
  } finally {
    reader.muted = false;
    process.stdout.write('\n');
  }
}

export interface Choice<T> {
  value: T;
  label: string;
  description?: string;
}

export async function select<T>(
  question: string,
  choices: Array<Choice<T>>,
  defaultIndex = 0,
): Promise<T> {
  print();
  print(ui.title(question));
  print();
  choices.forEach((choice, index) => {
    const marker = index === defaultIndex ? ui.accent('●') : ' ';
    const description = choice.description ? ui.dim(`  ${choice.description}`) : '';
    print(`  ${marker} ${String(index + 1).padStart(2)}. ${ui.value(choice.label)}${description}`);
  });
  print();

  for (;;) {
    const answer = await ask('Choose', String(defaultIndex + 1));
    const index = Number.parseInt(answer, 10) - 1;
    if (Number.isInteger(index) && index >= 0 && index < choices.length) {
      return choices[index]!.value;
    }
    const byLabel = choices.find(
      (choice) => choice.label.toLowerCase() === answer.toLowerCase().trim(),
    );
    if (byLabel) return byLabel.value;
    printError(ui.warn(`Enter a number between 1 and ${choices.length}.`));
  }
}

export async function confirm(question: string, defaultValue = true): Promise<boolean> {
  const suffix = defaultValue ? 'Y/n' : 'y/N';
  const answer = (await ask(`${question} [${suffix}]`)).toLowerCase();
  if (!answer) return defaultValue;
  return answer.startsWith('y');
}

export function table(rows: Array<[string, string]>, indent = '  '): void {
  if (rows.length === 0) return;
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) {
    print(`${indent}${ui.label(label.padEnd(width))}  ${ui.value(value)}`);
  }
}

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}
