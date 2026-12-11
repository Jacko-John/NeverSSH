# NeverSSH

让任意 MCP Agent 以与本地 Claude Code 一致的体验和安全护栏操作远程服务器（并在需要时把本机 `local` 也作为一台主机统一操作），同时将上下文占用压到最低。

```mermaid
flowchart LR
    Agent[任意 MCP Agent] -->|MCP stdio · 9 工具| MCP[本地 NeverSSH]
    MCP -->|SSH / ProxyJump| Remote[远端 Python worker + Bash helpers]
    MCP -->|可选 local| Local[本机 Python worker + Bash helpers]
    MCP -.->|可选 profile| Profile["宿主机 ~/.neverssh/AGENTS.md & skills"]
```

设计动机、目标上下文与安全护栏见 [架构设计](docs/design.md)；全部 9 个工具的参数、返回与示例见 [工具接口](docs/interfaces.md)；构建缓存与版本兼容见 [版本与兼容](docs/compatibility.md)；变更记录见 [CHANGELOG](CHANGELOG.md)。

## 工具总览（9 个工具）

所有业务工具统一使用单个 `target` 字段：传 `ws_...` 为工作区模式，传主机名（如 `dev-server`、`local`）自动懒建连并复用，传 `conn_...` 指定显式账号/端口覆盖连接。

| 分组 | 工具 | 说明 |
| --- | --- | --- |
| 主机与连接 | `host` | `action="list"` 查看可用主机与连接状态；`connect` 显式建连/重连；`close` 强制关闭连接 |
| 项目与技能 | `workspace_open`、`skill_read` | 打开项目目录（自动懒建连）、按需读取项目 skill 或个人 profile skill |
| 命令与任务 | `bash`、`task` | 运行独立非交互 Bash；通过 `task`（`output`/`stop`/`list`）跟进或停止后台命令与传输 |
| 文件操作 | `read_file`、`write_file`、`edit_file` | 严格对齐 Claude Code 的 Read / Write / Edit（含先读后改、分页拒读、原生图片、原子提交） |
| 二进制传输 | `transfer` | `direction="upload"\|"download"`，远程复用 ControlMaster 走 SFTP，本机单次暂存提交 |

## 面向两类 Agent 的分层能力

NeverSSH 默认只提供远端 SSH 能力，不与自带本地工具的 Agent 重叠；同时通过配置或 CLI 参数为缺少本地能力的 Agent 补齐本机操作与个人上下文：

| 场景 | 推荐配置 / 参数 | 说明 |
| --- | --- | --- |
| **自带本地能力的 Agent**（Claude Code、Codex、Cursor 等） | 零配置即可（`local=false`, `profile=false`） | 仅操作远端 SSH 主机，零重复工具、最小上下文 |
| **无本地文件/Skill 能力的 Agent**（Desktop、Web、轻量客户端等） | `--standalone`（等价于 `--local --profile`），需要时加 `--no-destructive-hints` | 把 `local` 作为标准主机暴露，并由 NeverSSH 加载 `~/.neverssh/AGENTS.md` 与 `~/.neverssh/skills`（每会话去重交付一次，任意主机任务下均可直接用 `skill_read` 读取个人 skill） |

如需持久化配置，在 `~/.neverssh/config.json` 中按需写入（文件可选，所有字段均有默认值，也可用 `--config` 或 `NEVERSSH_CONFIG` 指定其他路径）：

```json
{
  "local": true,
  "profile": true,
  "destructiveHints": false,
  "deny": ["prod-*"]
}
```

要自定义个人规则或 skill 路径，把 `profile` 写成对象即可（自动启用）：`{ "rules": ["~/.neverssh/AGENTS.md"], "skills": ["~/.neverssh/skills"] }`。更多高级项（`allow`/`deny` 按账号端口匹配、`sshConfig`、`localTransferRoots`、大小与超时上限等）见[安装与配置说明](skills/neverssh/references/installation.md#optional-local-configuration)。

## 运行条件

- 本地：macOS 或 Linux、Node.js 22+ 或 Bun 1.3+（从源码构建和运行测试使用 Bun）、OpenSSH 客户端（`ssh` / `sftp`）。启用 `local` 时优先使用本机 `python3`（3.8+），找不到时回退离线 `uv`。
- 远端：Linux、Python 3.8+（仅标准库）、Bash、可写 HOME。传输需要远端启用 SFTP 子系统；`rg` 和 `git` 可选。
- 本机已有非交互 SSH 认证和核实过的主机密钥（`BatchMode=yes`、`StrictHostKeyChecking=yes`）。

首次连接会将内容寻址的 worker 源码安装到目标主机 `~/.neverssh/builds/<buildId>/`，后续复用；不装第三方依赖、不监听端口、无脱离连接的守护进程。

## 快速开始

```sh
bun install --frozen-lockfile
bun run src/index.ts --help
bun run src/index.ts doctor
bun run src/index.ts doctor my-dev-server
```

### 添加到 MCP 客户端

#### 从 GitHub Release 启动

```sh
mkdir -p ~/.local/bin
curl -fsSL https://github.com/Jacko-John/NeverSSH/releases/latest/download/neverssh -o ~/.local/bin/neverssh
chmod +x ~/.local/bin/neverssh
```

在 Claude Code（`.mcp.json`，`timeout` 单位为毫秒）中配置两小时超时以支持 `task(action="output", wait_seconds=-1)`：

```json
{
  "mcpServers": {
    "neverssh": {
      "command": "/Users/you/.local/bin/neverssh",
      "timeout": 7200000
    }
  }
}
```

其他客户端请按各自的字段和单位配置两小时超时：

- **Pi**（`~/.pi/agent/mcp.json`）：`"timeout": 7200`（单位为秒；若误填毫秒值 `7200000`，换算为毫秒后会触发 JavaScript 32 位定时器溢出，退化为 1 ms 立即超时）
- **Codex**（`~/.codex/config.toml`）：`tool_timeout_sec = 7200`（单位为秒）

对于无本地能力的客户端，可传入 `--standalone`（必要时附带 `--no-destructive-hints`）：

```json
{
  "mcpServers": {
    "neverssh": {
      "command": "/Users/you/.local/bin/neverssh",
      "args": ["--standalone", "--no-destructive-hints"]
    }
  }
}
```

Pi、Codex 及其他客户端配置、从源码启动与排错见 [安装说明](skills/neverssh/references/installation.md)。支持 Agent Skill 的客户端可将 [skills/neverssh](skills/neverssh/SKILL.md) 复制到用户 skill 目录（例如 `~/.claude/skills/neverssh` 或 `~/.pi/agent/skills/neverssh`）。

## 核心工作流与安全护栏

1. **一步打开项目**：调用 `workspace_open({ target: "dev-server", path: "/srv/app" })`（或 `target: "local"`），自动建连并返回 `workspace_id`、Git 摘要、入口文件、根 `AGENTS.md` 与项目 skill 目录。
2. **规则门禁与先读后改**：
   - 工作区文件读写编辑或传输遇到未交付或变更的 `AGENTS.md` 时暂停并返回 `WORKSPACE_RULES_CHANGED`（个人规则返回 `PROFILE_RULES_CHANGED`），阅读后原样重试即可；`bash` 随首次结果附带 `cwd` 新规则。
   - 整文件超过 256 KiB 的文本读取直接拒读并附带文件大小与总行数，请用 `offset`/`limit` 分页或通过 `bash` 运行 `rg`。编辑或覆盖已有文件前需完整读完当前版本（合规单文件 `bash` 查看亦计入）。
   - 查看远端图片直接调用 `read_file` 返回原生 MCP 图片（整响应上限 9 MiB），无需先下载到本地。
3. **长任务与传输**：`bash` 和 `transfer` 默认前台等待 120 秒（上限 600 秒），到期或设为 0 返回 `task_id` 并在后台继续；用 `task(action="output", task_id=..., wait_seconds=-1)` 等待结束，或 `action="stop"` 取消。
4. **断线不静默重连**：连接意外断开后，对该主机或工作区的后续调用明确报 `CONNECTION_LOST`，不会静默重连或重放写入；请先核实状态，再用 `host(action="connect", target=...)` 显式重连。

## 开发验证

源码按职责组织：`src/mcp/` 管理 9 个工具接口与呈现，`src/ssh/` 管理连接、本机 worker 与懒连接生命周期，`src/workspaces/` 管理工作区规则、skill 目录与宿主机个人 profile，`src/tasks/` 管理 Bash 任务与预览，`src/files/` 管理文件修订与传输，`src/remote/` 保存 Python 3.8+ 远端运行时。开发规范见 [neverssh-development](.agents/skills/neverssh-development/SKILL.md) 与 [架构设计](docs/design.md)。

```sh
bun run check
bun run docs:check
bun test
bun run build
```
