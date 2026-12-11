---
name: neverssh-development
description: Develop and review NeverSSH using its v1.0 architecture, Claude Code safety guardrails, MCP text/image results, and remote-runtime boundaries. Use when changing this repository's source, public interfaces, tests, or development documentation.
---

# NeverSSH development

Before changing this repository, read:
1. [docs/design.md](../../../docs/design.md) — records v1.0 motivation, target agent classes (native coding agents vs capability-limited agents), non-negotiable Claude Code safety guardrails, and architectural decisions.
2. [references/development.md](references/development.md) — records module boundaries, interface contracts, code style, and validation workflow with concrete examples.

Resolve source paths in both references from the repository root.

## Interface requirements

- NeverSSH exposes **9 tools** with no `ssh_` prefix: `host`, `workspace_open`, `skill_read`, `bash`, `task`, `read_file`, `write_file`, `edit_file`, `transfer`. All fields use `snake_case`.
- MCP inputs remain strict `z.strictObject` schemas without the JSON Schema `pattern` keyword. Define every input in `src/mcp/contracts.ts` via `createToolContracts(maxFileBytes)` so file limits follow active configuration. MCP registration, generated field tables, and contract tests share these definitions.
- Scoped operations (`bash`, `read_file`, `write_file`, `edit_file`, `transfer`) take a single `target` field accepting a workspace ID (`ws_...`), a host name (`dev-server`, `local`) with lazy connection, or an explicit connection handle (`conn_...`). Never silently reconnect after an unexpected `lost` connection—require explicit `host(action="connect")`.
- Tool results use concise readable text; `read_file` alone may return native MCP `image` blocks for raster images detected by content and saved Jupyter notebook image outputs (9 MiB serialized response limit in addition to `maxFileBytes`). Never provide `structuredContent` or `outputSchema`.
- Keep execution, lifecycle state, and presentation in their existing modules. Follow `src/mcp/operation-text.ts`, `src/tasks/text.ts`, `src/workspaces/text.ts`, and `src/errors.ts`. Short successful `bash` commands return only program output plus any separate guidance/profile block.

## Development workflow

- Preserve every Claude Code guardrail documented in `docs/design.md`: Read-before-Edit (`PARTIAL` does not unlock edit; qualifying single-file `bash` views count), >256 KiB read refusal (including byte size and line count), `WORKSPACE_RULES_CHANGED` and `PROFILE_RULES_CHANGED` gates before file/transfer payload access, atomic commits, bounded resources, and local/remote path boundaries.
- Keep three capability switches orthogonal in `src/config.ts` (`local`, `profile`, `destructiveHints`) with CLI overrides (`--local`, `--profile`, `--standalone`, `--no-destructive-hints`); default config lives at `~/.neverssh/config.json`.
- Personal profile (`src/workspaces/profile.ts`) defaults strictly to `~/.neverssh/AGENTS.md` and `~/.neverssh/skills`, runs on the MCP host independently of `local`, delivers once per session (or on change / `reread_profile` / `reread_rules`), and serves `skill_read` when `target` is omitted.
- Local host (`src/ssh/local.ts`) runs the identical Python worker protocol, prefers local `python3` (>= 3.8) before falling back to offline `uv`, and performs single-stage local transfers.
- Remote runtime (`src/remote/*.py`) stays Python 3.8-compatible and standard-library only. Archive session directories keep bare 8-hex IDs for archive format 1 compatibility with `0.x` workers.
- Use Bun/Bunx for JavaScript/TypeScript, uv for local Python operations, and `rg -uu` for searches. Update `skills/neverssh/SKILL.md` and run `bun run docs:sync` when changing tool contracts or workflow.
- Run `bun run check`, `bun run docs:check`, `bun test`, `bun run build`, and `git diff --check` before finishing.
