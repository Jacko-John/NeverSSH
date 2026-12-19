# NeverSSH

让任意 MCP Agent 以与本地 Claude Code 一致的体验和安全护栏操作远程服务器（并在需要时把本机 `local` 也作为一台主机统一操作），同时将上下文占用压到最低。

```mermaid
flowchart LR
    Agent[任意 MCP Agent] -->|MCP stdio · 9 工具| MCP[本地 NeverSSH]
    MCP -->|SSH / ProxyJump| Remote[远端 Python worker + Bash helpers]
    MCP -->|可选 process| Adapter[外部适配器] -->|双向标准流| Remote
    MCP -->|可选 local| Local[本机 Python worker + Bash helpers]
    MCP -.->|可选 profile| Profile["宿主机 ~/.neverssh/AGENTS.md & skills"]
```

设计动机、目标上下文与安全护栏见 [架构设计](docs/design.md)；全部 9 个工具的参数、返回与示例见 [工具接口](docs/interfaces.md)；构建缓存与版本兼容见 [版本与兼容](docs/compatibility.md)；变更记录见 [CHANGELOG](CHANGELOG.md)。

## 快速开始

在运行 MCP 客户端的 macOS 或 Linux 主机上准备 **Node.js 22+** 和 `curl`。GitHub Release 提供构建好的程序，无需安装 Bun 或 uv。已有 Bun 1.3+ 的用户也可以用它运行发布版。

### 1. 安装启动器

```sh
mkdir -p ~/.local/bin
curl -fsSL https://github.com/Jacko-John/NeverSSH/releases/latest/download/neverssh -o ~/.local/bin/neverssh
chmod +x ~/.local/bin/neverssh
~/.local/bin/neverssh --help
~/.local/bin/neverssh doctor
```

首次启动会下载发布包。`doctor` 列出主机，加上目标名（如 `~/.local/bin/neverssh doctor dev-server`）才会建立临时连接并在检查后关闭。

- **SSH** 直接读取已有 OpenSSH 配置。先核实目标主机密钥，再用 `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes dev-server true` 确认可以非交互登录。将 `dev-server` 换成自己的主机名。传输另需本机 `sftp` 和远端 SFTP 子系统。
- **Inspire** 按下方的[适配器安装说明](#接入-inspire-notebook)配置一次账号。只用 Inspire 时无需配置 SSH 主机。
- Linux 目标需有 Python 3.8+、Bash 和可写的 HOME。首次连接会把只依赖标准库的 Worker 写入 `~/.neverssh/builds/<buildId>/`，后续复用。Worker 随连接退出，无需监听端口。

### 2. 注册 MCP

用 `echo "$HOME/.local/bin/neverssh"` 查看启动器绝对路径，替换示例中的路径。已有同名配置时更新原条目。为长任务设置两小时工具超时，然后重新加载 MCP 客户端。

**Codex** 使用 `~/.codex/config.toml`，超时单位为秒。

```toml
[mcp_servers.neverssh]
command = "/Users/you/.local/bin/neverssh"
tool_timeout_sec = 7200
```

**Claude Code** 使用 `.mcp.json`，超时单位为毫秒。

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

**Pi** 使用 `~/.pi/agent/mcp.json`，将上例的 `timeout` 改为 `7200` 秒。其他客户端及排错见[安装说明](skills/neverssh/references/installation.md)。支持 Agent Skill 的客户端可以把 [skills/neverssh](skills/neverssh) 整个目录复制到用户 skill 目录。

调用 `host({})` 确认可用主机。只用 SSH 时，默认无需创建 NeverSSH 配置文件。没有本地工具的客户端可以添加 `"args": ["--standalone"]`，同时启用本机操作和个人规则。

## 接入 Inspire Notebook

NeverSSH 已内置 [Inspire 适配器](adapters/inspire/README.md)。如果本机已安装 [Inspire CLI](https://pypi.org/project/inspire-skill/) 并已登录，**只需给现有 MCP 配置加上 `--inspire` 和账号别名**。以 `sii` 为例，在 Codex 的 `[mcp_servers.neverssh]` 下添加以下参数。

```toml
args = ["--inspire", "sii"]
```

JSON 客户端在 `neverssh` 条目中加入 `"args": ["--inspire", "sii"]`。已有 `args` 时追加这两个参数。保留原有 SSH 配置和其他目标。已有 `allow` 白名单时按需追加 `"inspire/*"`。

重载 MCP，调用 `host({})` 查看原有 SSH 主机和你在所有可访问工作空间中运行的 Notebook。新建实例后重新列出即可。重名时复制列表中带短后缀的地址。

```sh
# 在终端中单独验证。将 sii 换成本机账号别名
~/.local/bin/neverssh --inspire sii doctor
# 从列表选一台已运行的 Notebook，测试连接并自动清理终端
~/.local/bin/neverssh --inspire sii doctor inspire/h100
```

- 首次使用 Inspire 时，先在本机 Python 3.11+ 环境中安装 CLI，执行 `inspire login --account sii` 完成授权。安装和排错见[适配器说明](adapters/inspire/README.md)。
- NeverSSH 复用 CLI 的 Python 环境和登录状态。桌面客户端找不到 CLI 时，可追加 `--inspire-python /绝对路径/bin/python`。只查一个工作空间可追加 `--inspire-workspace 分布式训练空间`。
- Notebook 通过 JupyterTerminal 连接，受限 GPU 无需 SSH 跳板机或公网出站。工作区、命令和文件工具可用，`transfer` 暂不支持。
- 其他平台仍可在 `~/.neverssh/config.json` 的 `targets` 中注册[外部进程适配器](docs/design.md#45-external-process-transport)。如果以前手动配置过 `targets.inspire`，使用内置适配器前只需移除或重命名该条目。

## 系统代理

启动器下载、Inspire API、JupyterTerminal WebSocket 和普通 SSH 默认跟随本机代理。先读取 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` 等环境变量（也支持小写），再读取 macOS 系统设置或 Linux GNOME 的手动代理。已有 SSH `ProxyJump`、`ProxyCommand` 和 Inspire 账号的显式代理优先。

用 `NO_PROXY` 指定绕过名单，例如 `localhost,.example.org,10.0.0.0/8`。SSH 按解析后的目标地址匹配，SFTP 复用同一连接。代理连接失败时会报错，不会自动改走直连。使用 PAC 或 WPAD 的网络请提供明确的代理环境变量。详见[代理规则](skills/neverssh/references/installation.md#system-proxies)。

旧版用户需要重新下载启动器脚本才能让发布包下载也跟随桌面代理。首次手动下载启动器的 `curl` 命令使用当前终端的代理设置。

## 工具总览（9 个工具）

所有业务工具统一使用单个 `target` 字段：传 `ws_...` 为工作区模式，传主机名（如 `dev-server`、`local`）自动懒建连并复用，传 `conn_...` 指定显式账号/端口覆盖连接。

| 分组 | 工具 | 说明 |
| --- | --- | --- |
| 主机与连接 | `host` | `action="list"` 查看可用主机与连接状态；`connect` 显式建连/重连；`close` 强制关闭连接 |
| 项目与技能 | `workspace_open`、`skill_read` | 打开项目目录（自动懒建连）、按需读取项目 skill 或个人 profile skill |
| 命令与任务 | `bash`、`task` | 运行独立非交互 Bash；通过 `task`（`output`/`stop`/`list`）跟进或停止后台命令与传输 |
| 文件操作 | `read_file`、`write_file`、`edit_file` | 严格对齐 Claude Code 的 Read / Write / Edit（含先读后改、分页拒读、原生图片、原子提交） |
| 二进制传输 | `transfer` | `direction="upload"\|"download"`，SSH 复用 ControlMaster 走 SFTP，本机单次暂存提交，外部适配器暂不支持 |

## 面向两类 Agent 的分层能力

NeverSSH 默认只提供远端 SSH 能力，不与自带本地工具的 Agent 重叠；同时通过配置或 CLI 参数为缺少本地能力的 Agent 补齐本机操作与个人上下文：

| 场景 | 推荐配置 / 参数 | 说明 |
| --- | --- | --- |
| **自带本地能力的 Agent**（Claude Code、Codex、Cursor 等） | 零配置即可（`local=false`, `profile=false`） | 沿用 SSH 配置，可按需添加外部适配器 |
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

## 核心工作流与安全护栏

1. **一步打开项目**：调用 `workspace_open({ target: "dev-server", path: "/srv/app" })`（或 `target: "local"`），自动建连并返回 `workspace_id`、Git 摘要、入口文件、根 `AGENTS.md` 与项目 skill 目录。
2. **规则门禁与先读后改**：
   - 工作区文件读写编辑或传输遇到未交付或变更的 `AGENTS.md` 时暂停并返回 `WORKSPACE_RULES_CHANGED`（个人规则返回 `PROFILE_RULES_CHANGED`），阅读后原样重试即可；`bash` 随首次结果附带 `cwd` 新规则。
   - 整文件超过 256 KiB 的文本读取直接拒读并附带文件大小与总行数，请用 `offset`/`limit` 分页或通过 `bash` 运行 `rg`。编辑或覆盖已有文件前需完整读完当前版本（合规单文件 `bash` 查看亦计入）。
   - 查看远端图片直接调用 `read_file` 返回原生 MCP 图片（整响应上限 9 MiB），无需先下载到本地。
3. **长任务与传输**：`bash` 和 `transfer` 默认前台等待 120 秒（上限 600 秒），到期或设为 0 返回 `task_id` 并在后台继续；用 `task(action="output", task_id=..., wait_seconds=-1)` 等待结束，或 `action="stop"` 取消。
4. **断线不静默重连**：连接意外断开后，对该主机或工作区的后续调用明确报 `CONNECTION_LOST`，不会静默重连或重放写入；请先核实状态，再用 `host(action="connect", target=...)` 显式重连。

## 开发验证

源码开发使用 Bun。构建和[适配器测试](adapters/inspire/README.md#开发测试)还需要 uv 和已安装的 Python。运行发布版请看[快速开始](#快速开始)。从源码启动 MCP 时，使用 Bun 的绝对路径和 `["run", "/绝对路径/NeverSSH/src/index.ts"]` 参数。

源码按职责组织：`src/mcp/` 管理 9 个工具接口与呈现，`src/ssh/` 管理连接、本机 worker 与懒连接生命周期，`src/workspaces/` 管理工作区规则、skill 目录与宿主机个人 profile，`src/tasks/` 管理 Bash 任务与预览，`src/files/` 管理文件修订与传输，`src/remote/` 保存 Python 3.8+ 远端运行时。开发规范见 [neverssh-development](.agents/skills/neverssh-development/SKILL.md) 与 [架构设计](docs/design.md)。

```sh
bun install --frozen-lockfile
bun run src/index.ts doctor
bun run check
bun run docs:check
bun test
bun run build
```
