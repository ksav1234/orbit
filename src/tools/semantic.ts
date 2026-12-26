import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isSensitivePath } from '../permissions/sandbox.js';
import { defineTool, toolError, toolOk } from './registry.js';
import { walkFiles } from './search.js';

// A bounded, memory-only language service. Never execute a repository's compiler plugins.
export const semanticTool = defineTool({
  name: 'code_intelligence',
  permission: 'search',
  readOnly: true,
  description: 'JS/TS workspace analysis. Find definitions, references, callers, outgoing calls, syntax diagnostics or a rename preview. Positions are 1-based. No files are modified.',
  parameters: z.object({
    path: z.string().min(1),
    action: z.enum(['definition', 'references', 'callers', 'calls', 'diagnostics', 'rename_preview']),
    line: z.number().int().positive().default(1),
    column: z.number().int().positive().default(1),
  }),
  async execute(args, context) {
    const target = await context.sandbox.resolveReal(args.path);
    if (target.sensitive || !/\.[cm]?[jt]sx?$/i.test(target.absolute)) return toolError('Choose a non-sensitive JavaScript or TypeScript file.');
    const ts = await import('typescript');
    const root = context.sandbox.root;
    const key = (p: string) => path.resolve(root, p).replaceAll('\\', '/');
    const file = key(target.absolute);
    const files = new Map<string, string>();
    let size = 0, partial = false;
    async function include(name: string) {
      const info = await fs.stat(name);
      if (info.size > 1_000_000 || size + info.size > 12_000_000) { partial = true; return; }
      files.set(key(name), await fs.readFile(name, 'utf8'));
      size += info.size;
    }
    await include(file);
    if (!files.has(file)) return toolError('Source file exceeds the 1 MB analysis limit.');
    if (args.action !== 'diagnostics') {
      for await (const name of walkFiles(root, context)) {
        if (files.size >= 2500) { partial = true; break; }
        if (!/\.[cm]?[jt]sx?$/i.test(name) || isSensitivePath(name) || files.has(key(name))) continue;
        await include(name).catch(() => { partial = true; });
      }
    }
    context.signal.throwIfAborted();
    const service = ts.createLanguageService({
      getCompilationSettings: () => ({
        allowJs: true, checkJs: true, noLib: true, types: [], jsx: ts.JsxEmit.Preserve,
        moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
      }),
      getScriptFileNames: () => [...files.keys()],
      getScriptVersion: () => '1',
      getScriptSnapshot: name => {
        const source = files.get(key(name));
        return source === undefined ? undefined : ts.ScriptSnapshot.fromString(source);
      },
      getCurrentDirectory: () => key(root),
      getDefaultLibFileName: () => '',
      fileExists: name => files.has(key(name)),
      readFile: name => files.get(key(name)),
    });
    try {
      const program = service.getProgram()!;
      const source = program.getSourceFile(file)!;
      const lines = source.getLineStarts();
      const line = lines[args.line - 1];
      if (line === undefined || line + args.column - 1 >= (lines[args.line] ?? source.end + 1)) return toolError('Position is outside the source line.');
      const pos = line + args.column - 1;
      const at = (name: string, offset: number) => {
        const p = program.getSourceFile(name)?.getLineAndCharacterOfPosition(offset);
        return path.relative(root, name) + (p ? ':' + (p.line + 1) + ':' + (p.character + 1) : '');
      };
      let rows: string[];
      switch (args.action) {
        case 'diagnostics':
          rows = service.getSyntacticDiagnostics(file).map(d => at(file, d.start ?? 0) + ' ' + ts.flattenDiagnosticMessageText(d.messageText, ' '));
          break;
        case 'callers':
          rows = service.provideCallHierarchyIncomingCalls(file, pos).map(c => at(c.from.file, c.from.selectionSpan.start) + ' ' + c.from.name);
          break;
        case 'calls':
          rows = service.provideCallHierarchyOutgoingCalls(file, pos).map(c => at(c.to.file, c.to.selectionSpan.start) + ' ' + c.to.name);
          break;
        default: {
          const locations = args.action === 'definition' ? service.getDefinitionAtPosition(file, pos)
            : args.action === 'references' ? service.getReferencesAtPosition(file, pos)
            : service.findRenameLocations(file, pos, false, false);
          rows = (locations ?? []).map(r => at(r.fileName, r.textSpan.start));
        }
      }
      const summary = `${args.action}: ${rows.length} results across ${files.size} local source files${partial ? ' (partial scan)' : ''}`;
      return toolOk([summary, ...rows.slice(0, context.config.maxSearchResults)].join('\n'), { summary, lines: rows.slice(0, 10) });
    } finally { service.dispose(); }
  },
});
