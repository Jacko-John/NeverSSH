# Developing NeverSSH

Read [docs/design.md](../../../docs/design.md) first for the v1.0 motivation, target agent taxonomy, and non-negotiable Claude Code safety guardrails. Read this reference for concrete module boundaries, interface patterns, and verification steps.

## Public interface and output

MCP inputs remain strict `z.strictObject` parameter objects across the 9 v1.0 tools (`host`, `workspace_open`, `skill_read`, `bash`, `task`, `read_file`, `write_file`, `edit_file`, `transfer`). All public parameters use `snake_case`. Tool results return concise readable text, with one exception: `read_file` returns native MCP `image` blocks for PNG, JPEG, GIF, and WebP images and saved Jupyter notebook image outputs. No tool provides `structuredContent` or `outputSchema`.

- Limit serialized responses containing image blocks to 9 MiB, independent of `maxFileBytes`. Personal and workspace rule gates pause before reading payloads, so guidance never competes with the 9 MiB image budget. Record file revisions only after the response fits the delivery budget.
- Whole-file reads over 256 KiB—and over-budget paged ranges—fail explicitly with the file's byte size and line count rather than silently truncating.
- `src/mcp/server.ts` uses `textResult(text, isError)` and a single `registerTool` helper for annotations (`destructiveHint: config.destructiveHints && !readOnly`) and `ToolError` packaging via `errorText(error)`.
- `src/mcp/contracts.ts` defines all 9 schemas through `createToolContracts(maxFileBytes)`. Use `.refine()` instead of `.regex()` so published JSON Schemas never emit the `pattern` keyword.

## Unified `target` and capability switches

- `bash`, `read_file`, `write_file`, `edit_file`, and `transfer` accept a single required `target`:
  - `ws_<8hex>` → workspace mode (root containment, root-relative paths, `AGENTS.md` gating).
  - `<host>` (e.g. `dev-server`, `local`) → host mode; connects lazily when cold or cleanly closed, reuses ready connections, and refuses silent reconnect with `CONNECTION_LOST` after an unexpected disconnect.
  - `conn_<8hex>` → explicit connection handle returned by `host(action="connect")`.
- `workspace_open` accepts `<host>` or `conn_<8hex>` and connects lazily when needed.
- `skill_read` accepts optional `target: "ws_<8hex>"` for project skills, or omits `target` for personal skills when `config.profile.enabled` is `true` (otherwise returns `PROFILE_DISABLED`).
- `config.local`, `config.profile`, and `config.destructiveHints` live in `src/config.ts` (default file `~/.neverssh/config.json`, flat `allow`/`deny` with string shorthands, byte-size strings supported) and are overridden by `--local`, `--profile`, `--standalone`, and `--no-destructive-hints` in `src/index.ts`.

## Code organization and style

| Module | Responsibility |
| --- | --- |
| `src/index.ts`, `src/runtime.ts`, `src/config.ts` | CLI flags, config validation/defaults, shared runtime state |
| `src/mcp/contracts.ts`, `src/mcp/server.ts`, `src/mcp/operation-text.ts`, `src/mcp/read-result.ts` | 9 tool contracts, target dispatch, profile/workspace gating, text & image formatting |
| `src/ssh/transport.ts`, `src/ssh/local.ts`, `src/ssh/openssh.ts`, `src/ssh/discovery.ts`, `src/ssh/worker-client.ts` | SSH & local worker lifecycle (`python3` preferred, `uv` fallback), lazy connect, lost-host tracking, OpenSSH args, multiplexing |
| `src/workspaces/manager.ts`, `src/workspaces/rules.ts`, `src/workspaces/skills.ts`, `src/workspaces/profile.ts`, `src/workspaces/directory.ts`, `src/workspaces/text.ts`, `src/workspaces/wire.ts` | Workspaces, rule display history, shared skill catalog/selection, MCP-host personal profile (`~/.neverssh/AGENTS.md` + `~/.neverssh/skills`), bounded directory scanning, presentation |
| `src/tasks/manager.ts`, `src/tasks/text.ts`, `src/tasks/file-view.ts`, `src/tasks/simple-command.ts`, `src/tasks/preview.ts`, `src/tasks/wait.ts` | Bash task lifetimes, bounded previews, single-file Bash view recognition |
| `src/files/revisions.ts`, `src/files/transfers.ts`, `src/files/transfer-tasks.ts`, `src/files/staging.ts`, `src/files/transfer-io.ts` | Revision tracking, SFTP and single-stage local transfers, background transfer tasks |
| `src/remote/*.py`, `src/remote/bundle.ts` | Python 3.8+ stdlib-only worker, helper pool, file ops, workspace inspection, archive store, embedded manifest |

TypeScript uses ESM, `node:` imports, two-space indentation, double quotes, semicolons, strict `tsconfig.json` flags (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). Keep `src/` free of Bun-only runtime APIs (`Bun.*`, `bun:*`, `import.meta.main`) so `bun run build` (`--target=node`) runs cleanly on both Node.js >= 22 and Bun >= 1.3. Python stays Python 3.8-compatible stdlib-only. Internal archive session directories stay bare 8-hex (`id.slice(5)`) for archive format 1 compatibility with `0.x` workers.

## Invariants and validation

- Preserve Read-before-Edit (`PARTIAL` reads do not unlock editing; qualifying single-file `bash` views with stdout do), revision conflict checks, per-path mutation locks, atomic commits, `WORKSPACE_RULES_CHANGED` and `PROFILE_RULES_CHANGED` pre-access gates, no silent reconnect after `lost`, and bounded registries/buffers/archives.
- Remote sources must stay embedded in `src/remote/bundle.ts`; any Python edit changes `BUILD_ID` automatically.
- Tests use the isolated loopback `SshFixture` in `tests/fixture.ts` and never touch live servers or user SSH config. Python tests run through `uv` via the Bun wrappers.

Run checks before finishing:

```sh
bun run check
bun run docs:check
bun test
bun run build
NEVERSSH_TEST_ENTRYPOINT=dist/index.js bun test tests/integration.test.ts
git diff --check
```

After changing any schema in `src/mcp/contracts.ts`, run `bun run docs:sync` and keep handwritten examples in `docs/interfaces.md` aligned with `tests/contracts.test.ts`.
