# Changes in Orbit 0.2.0

## Sign-in and providers

- Connect through the official Codex CLI using browser or device login.
- Launch official Claude Code separately and retain Anthropic API access in Orbit.
- Add an optional OpenAI Responses adapter alongside Chat Completions.
- Support opt-in task routing, paginated MCP tools and stateless HTTP transport.

## Reliability

- Align JSON success with exit codes and report incomplete answers, verification and rollback.
- Recalculate context budgets on failover and discover new project checks after edits.
- Switch undo histories with sessions. Save plans and progress. Detect content changes even when timestamps and sizes match.
- Group estimates by currency and support shared task budgets.

## Developer tools

- Add JS/TS language intelligence, cached declarations, scoped instructions and skill commands.
- Add detached worktrees, parallel read-only delegation, local browser checks, Windows dictation and VS Code tasks.
- Add a session report, live fixture evaluations and a cross-platform CI workflow.

## Upgrade notes

Existing API provider configurations are preserved. Browser login requires the corresponding official CLI.
Automation should inspect the new completion reasons. A failed check now returns a nonzero exit code.
See the README for optional integrations and limits.
