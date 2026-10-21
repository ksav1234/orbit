import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { editFileTool, moveFileTool, readFileTool } from '../src/tools/filesystem.js';
import { FileReadTracker } from '../src/tools/tracker.js';
import { restoreEol } from '../src/util/diff.js';
import { makeTempWorkspace, makeToolContext, removeTempWorkspace, writeFiles } from './helpers.js';

const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';

describe('line endings on edit', () => {
  it('keeps a mixed-ending file mixed, touching only the changed lines', () => {
    const original = 'a\r\nb\nc\r\nd\n';
    expect(restoreEol(original, 'a\nB\nc\nd\n')).toBe('a\r\nB\nc\r\nd\n');
  });

  it('still converts a single-ending file throughout', () => {
    expect(restoreEol('x\r\ny\r\n', 'x\nz\nw\n')).toBe('x\r\nz\r\nw\r\n');
    expect(restoreEol('x\ny\n', 'x\r\nz\r\n')).toBe('x\nz\n');
  });
});

describe('filesystem tools, round two', () => {
  let root: string;

  beforeEach(async () => {
    root = await makeTempWorkspace();
    await writeFiles(root, {
      'three.txt': 'one\ntwo\nthree\n',
      'Foo.ts': 'export const foo = 1;\n',
      // Mostly LF, with one CRLF line that the edit does not touch.
      'mixed.txt': 'a\nchange me\nkeep\r\nb\n',
    });
  });

  afterEach(async () => {
    await removeTempWorkspace(root);
  });

  it('counts a file ending in a newline correctly', async () => {
    const context = makeToolContext({ root });
    const result = await readFileTool.execute(readFileTool.parse({ path: 'three.txt', limit: 2 }), context);
    expect(result.content).toContain('of 3.');
    expect(result.metadata?.lines).toBe(3);

    const past = await readFileTool.execute(readFileTool.parse({ path: 'three.txt', offset: 4 }), context);
    expect(past.ok).toBe(false);
    expect(past.content).toMatch(/past the end/);
  });

  it('edits a mixed-ending file without rewriting the other lines', async () => {
    const context = makeToolContext({ root });
    const result = await editFileTool.execute(
      editFileTool.parse({ path: 'mixed.txt', old_string: 'change me', new_string: 'changed' }),
      context,
    );
    expect(result.ok).toBe(true);
    expect(await fs.readFile(path.join(root, 'mixed.txt'), 'utf8')).toBe('a\nchanged\nkeep\r\nb\n');
  });

  it('carries what it read across a move, and forgets a replaced file', async () => {
    const context = makeToolContext({ root });
    const tracker = new FileReadTracker();
    context.fileTracker = tracker;
    await fs.writeFile(path.join(root, 'other.txt'), 'other\n');

    await readFileTool.execute(readFileTool.parse({ path: 'three.txt' }), context);
    await readFileTool.execute(readFileTool.parse({ path: 'other.txt' }), context);
    const moved = await moveFileTool.execute(
      moveFileTool.parse({ source: 'three.txt', destination: 'other.txt', overwrite: true }),
      context,
    );
    expect(moved.ok).toBe(true);

    expect(tracker.hasRead(path.join(root, 'other.txt'))).toBe(true);
    expect(tracker.hasRead(path.join(root, 'three.txt'))).toBe(false);
    expect((await tracker.check(path.join(root, 'other.txt'))).verdict).toBe('ok');
  });

  it.runIf(caseInsensitive)('treats different spellings of one file as the same read', async () => {
    const tracker = new FileReadTracker();
    const stat = await fs.stat(path.join(root, 'Foo.ts'));
    tracker.noteRead(path.join(root, 'Foo.ts'), stat.mtimeMs, stat.size);
    expect(tracker.hasRead(path.join(root, 'foo.ts'))).toBe(true);
  });

  it.runIf(caseInsensitive)('allows a rename that only changes case', async () => {
    const context = makeToolContext({ root });
    const result = await moveFileTool.execute(
      moveFileTool.parse({ source: 'Foo.ts', destination: 'foo.ts' }),
      context,
    );
    expect(result.ok).toBe(true);
    expect(await fs.readdir(root)).toContain('foo.ts');
    expect(await fs.readdir(root)).not.toContain('Foo.ts');
  });
});
