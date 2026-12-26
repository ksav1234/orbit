import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { orbitPaths } from '../util/paths.js';
import { createLogger } from '../util/logger.js';
import { estimateTokens } from '../context/tokenizer.js';
import { formatDuration } from '../util/format.js';

const log = createLogger('facts');

/** What a command is for, as far as a project's workflow goes. */
export type CommandRole = 'test' | 'typecheck' | 'build' | 'lint' | 'format';

export const FactSchema = z.object({
  command: z.string().min(1),
  role: z.enum(['test', 'typecheck', 'build', 'lint', 'format']),
  /**
   * Last observed outcome. A failing run is deliberately not a fact: it says
   * where the code is today, not how the project works, and recording it
   * would rewrite the prompt every time a test went red or green.
   */
  status: z.enum(['works', 'unavailable']),
  /** Typical wall time, for "this takes a while" judgement. */
  durationMs: z.number().optional(),
  /** Short reason for `unavailable` (missing binary, missing script). */
  note: z.string().optional(),
  /** Where it was learned: the verification run, or the agent's own command. */
  source: z.enum(['verify', 'command']).default('command'),
  at: z.string(),
  /** How many times it has been seen to work; a fact seen once is weaker. */
  confirmations: z.number().int().default(1),
});
export type ProjectFact = z.infer<typeof FactSchema>;

const FactFileSchema = z.object({
  version: z.literal(1).default(1),
  workspace: z.string().default(''),
  facts: z.array(FactSchema).default([]),
});

const MAX_FACTS = 40;

/**
 * Rules for recognising workflow commands. The first match wins, so the more
 * specific patterns come first. Anchored at the start of the command (after
 * an optional `cd x &&` or env assignments) so that `echo npm test` is not a
 * test command.
 */
const ROLE_PATTERNS: Array<[CommandRole, RegExp]> = [
  ['typecheck', /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:typecheck|type-check|tsc|check-types)\b|(?:npx\s+)?tsc\b|mypy\b|pyright\b|cargo\s+check\b|go\s+vet\b)/],
  ['test', /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|npm\s+t\b|(?:npx\s+)?(?:vitest|jest|mocha|ava|playwright\s+test)\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|cargo\s+test\b|go\s+test\b|make\s+test\b|dotnet\s+test\b|mvn\s+test\b|gradlew?\s+test\b|rspec\b|bundle\s+exec\s+rspec\b|phpunit\b)/],
  ['lint', /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?lint\b|(?:npx\s+)?(?:eslint|biome\s+(?:lint|check)|oxlint)\b|ruff\s+check\b|flake8\b|cargo\s+clippy\b|golangci-lint\b|make\s+lint\b|rubocop\b)/],
  ['format', /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:format|fmt)\b|(?:npx\s+)?prettier\b|black\b|ruff\s+format\b|cargo\s+fmt\b|gofmt\b|go\s+fmt\b)/],
  ['build', /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b|cargo\s+build\b|go\s+build\b|make(?:\s+build)?\s*$|dotnet\s+build\b|mvn\s+(?:package|compile)\b|gradlew?\s+build\b)/],
];

/** The workflow role of a shell command, or null for anything else. */
export function classifyCommand(command: string): CommandRole | null {
  const core = command
    .trim()
    // `cd pkg && npm test` is still a test run; so is `CI=1 npm test`.
    .replace(/^(?:cd\s+\S+\s*&&\s*)+/, '')
    .replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, '');
  // A pipeline or chain does other things too; its exit code says little.
  if (/[|;&]|\$\(|`/.test(core)) return null;
  for (const [role, pattern] of ROLE_PATTERNS) if (pattern.test(core)) return role;
  return null;
}

/** "missing script" and its relatives: the command cannot work here at all. */
export function unavailableReason(output: string): string | null {
  const text = output.slice(-2_000);
  if (/missing script:?\s*["']?[\w:-]+/i.test(text)) return 'no such script in package.json';
  if (/Command "[\w:-]+" not found/i.test(text)) return 'no such script';
  if (/is not recognized as an internal or external command|command not found|: not found\b|The term '[^']*' is not recognized/i.test(text)) {
    return 'not installed';
  }
  if (/No module named (?:pytest|mypy)/i.test(text)) return 'not installed';
  return null;
}

/**
 * What Orbit has established about how this project is built and checked,
 * remembered between sessions.
 *
 * Every session otherwise starts by rediscovering the same things — which
 * command runs the tests, that `npm run lint` does not exist here, that the
 * suite takes four minutes — and pays for it in tool calls, failed attempts
 * and the user's patience. These are observed facts, not advice: each one is
 * a command Orbit actually ran and what happened.
 *
 * Kept per workspace under `~/.orbit`, like lessons.
 */
export class ProjectFacts {
  private facts: ProjectFact[] = [];
  private dirty = false;
  private loaded = false;
  private saving: Promise<void> = Promise.resolve();
  private removed = new Set<string>();
  /** Bumped when what render() would produce changes. */
  private version = 0;

  private constructor(
    private readonly file: string,
    private readonly workspace: string,
  ) {}

  static fileFor(workspace: string): string {
    const key = createHash('sha256').update(path.resolve(workspace)).digest('hex').slice(0, 16);
    return path.join(orbitPaths.root, 'facts', `${key}.json`);
  }

  static create(workspace: string, file?: string): ProjectFacts {
    return new ProjectFacts(file ?? ProjectFacts.fileFor(workspace), workspace);
  }

  get revision(): number {
    return this.version;
  }

  list(): readonly ProjectFact[] {
    return this.facts;
  }

  get count(): number {
    return this.facts.length;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const parsed = await this.readFile();
    if (parsed) {
      const manifests = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
        'Cargo.toml', 'Cargo.lock', 'go.mod', 'pyproject.toml', 'requirements.txt'];
      const updated = Math.max(0, ...await Promise.all(manifests.map(file =>
        fs.stat(path.join(this.workspace, file)).then(s => Math.floor(s.mtimeMs)).catch(() => 0))));
      this.facts = parsed.filter(fact => {
        const observed = Date.parse(fact.at);
        const stale = observed < updated || (fact.status === 'unavailable' && Date.now() - observed > 7 * 86_400_000);
        if (stale) this.removed.add(fact.command);
        return !stale;
      });
      if (this.removed.size) this.dirty = true;
    }
  }

  private async readFile(): Promise<ProjectFact[] | null> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = FactFileSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data.facts;
    } catch {
      // fall through
    }
    // Facts are cheap to relearn, but a damaged file is still kept aside.
    await fs.copyFile(this.file, `${this.file}.corrupt-${Date.now()}`).catch(() => {});
    return null;
  }

  /**
   * Record what happened when a workflow command ran. Returns whether the
   * stored picture changed (and so the prompt should be rebuilt).
   */
  observe(input: {
    command: string;
    role: CommandRole;
    status: ProjectFact['status'];
    durationMs?: number;
    note?: string;
    source: ProjectFact['source'];
  }): boolean {
    const command = input.command.trim().replace(/\s+/g, ' ');
    const index = this.facts.findIndex((fact) => fact.command === command);
    const now = new Date().toISOString();
    this.removed.delete(command);

    if (index !== -1) {
      const existing = this.facts[index]!;
      const sameStatus = existing.status === input.status;
      const updated: ProjectFact = {
        ...existing,
        role: input.role,
        status: input.status,
        at: now,
        source: input.source === 'verify' ? 'verify' : existing.source,
        confirmations: sameStatus && input.status === 'works' ? existing.confirmations + 1 : 1,
        ...(input.durationMs !== undefined
          ? {
              // Smoothed, so one cold-cache run does not define the project.
              durationMs:
                existing.durationMs !== undefined && input.status === 'works'
                  ? Math.round(existing.durationMs * 0.6 + input.durationMs * 0.4)
                  : input.durationMs,
            }
          : {}),
      };
      if (input.note) updated.note = input.note;
      else delete updated.note;
      this.facts.splice(index, 1);
      this.facts.push(updated);
      this.dirty = true;
      // A repeat of the same outcome changes nothing the model needs to see.
      if (!sameStatus) this.version += 1;
      return !sameStatus;
    }

    this.facts.push({
      command,
      role: input.role,
      status: input.status,
      source: input.source,
      at: now,
      confirmations: 1,
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.note ? { note: input.note } : {}),
    });
    if (this.facts.length > MAX_FACTS) this.facts = this.facts.slice(-MAX_FACTS);
    this.dirty = true;
    this.version += 1;
    return true;
  }

  /** 1-based, as `/facts` lists them. */
  remove(position: number): ProjectFact | null {
    const index = position - 1;
    if (!Number.isInteger(index) || index < 0 || index >= this.facts.length) return null;
    const [removed] = this.facts.splice(index, 1);
    if (removed) this.removed.add(removed.command);
    this.dirty = true;
    this.version += 1;
    return removed ?? null;
  }

  clear(): number {
    const count = this.facts.length;
    for (const fact of this.facts) this.removed.add(fact.command);
    this.facts = [];
    this.dirty = count > 0;
    if (count > 0) this.version += 1;
    return count;
  }

  save(): Promise<void> {
    this.saving = this.saving.then(() => this.writeNow());
    return this.saving;
  }

  private async writeNow(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    // Another window may have learned something since this one loaded.
    const theirs = (await this.readFile()) ?? [];
    const mine = new Set(this.facts.map((fact) => fact.command));
    const merged = [
      ...theirs.filter((fact) => !mine.has(fact.command) && !this.removed.has(fact.command)),
      ...this.facts,
    ]
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-MAX_FACTS);
    this.facts = merged;
    const payload = { version: 1 as const, workspace: this.workspace, facts: this.facts };
    const temp = `${this.file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await fs.rename(temp, this.file);
    } catch (error) {
      this.dirty = true;
      await fs.rm(temp, { force: true }).catch(() => {});
      log.warn('could not save project facts', { error: String(error) });
    }
  }

  /**
   * The system-prompt section. Grouped by role, working commands first, and
   * stable between turns unless an outcome actually changed.
   */
  render(maxTokens = 400): string {
    if (this.facts.length === 0) return '';
    const order: CommandRole[] = ['typecheck', 'test', 'lint', 'build', 'format'];
    const lines: string[] = [];
    let used = 0;
    const push = (line: string): boolean => {
      const cost = estimateTokens(line) + 2;
      if (used + cost > maxTokens) return false;
      lines.push(line);
      used += cost;
      return true;
    };

    const works = this.facts
      .filter((fact) => fact.status === 'works')
      .sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role) || b.at.localeCompare(a.at));
    const unavailable = this.facts.filter((fact) => fact.status === 'unavailable');

    for (const fact of works) {
      const took = fact.durationMs !== undefined ? `, takes about ${formatDuration(fact.durationMs)}` : '';
      if (!push(`- ${fact.role}: \`${fact.command}\` works${took}`)) break;
    }
    for (const fact of unavailable) {
      if (!push(`- \`${fact.command}\` does not work here${fact.note ? ` (${fact.note})` : ''}; do not retry it`)) break;
    }
    if (lines.length === 0) return '';

    return [
      'What Orbit has learned about this project',
      '',
      'Observed in earlier sessions by actually running these commands. Prefer',
      'them over guessing, but re-check if the project setup has clearly changed.',
      '',
      ...lines,
    ].join('\n');
  }
}
