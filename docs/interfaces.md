# NeverSSH 工具接口（v1.0）

NeverSSH 提供 9 个 MCP 工具，以统一的 `target` 参数操作 SSH 主机、已配置的进程别名和可选的本机 `local`。

| 工具 | 用途 |
| --- | --- |
| [host](#host) | 列出可用主机与连接状态、显式建连/重连，或关闭连接 |
| [workspace_open](#workspace_open) | 打开或刷新项目目录（自动懒建连）并获取开发上下文 |
| [skill_read](#skill_read) | 按需读取项目 skill 或个人 profile skill 及其文本资源 |
| [bash](#bash) | 运行非交互 Bash，直接返回输出或转入后台 |
| [task](#task) | 查询/等待命令或传输任务、停止任务，或列出未读/活动任务 |
| [read_file](#read_file) | 读取带行号的文本、原生图片或 Jupyter 笔记本 |
| [write_file](#write_file) | 创建或覆盖 UTF-8 文本文件 |
| [edit_file](#edit_file) | 精确替换 UTF-8 文本并展示变更片段 |
| [transfer](#transfer) | 在 MCP 宿主机与目标主机间上传或下载二进制文件 |

所有请求均为严格校验的 MCP 参数对象（拒绝未定义字段）。工具返回可读文本，仅 `read_file` 在读取栅格图或笔记本图形输出时返回原生 MCP `image` 内容块。所有工具都不提供 `structuredContent` 或 `outputSchema`。错误统一为 `Error: CODE` 加一行说明。

`target` 的三种形态：
- **工作区 ID**（`ws_` + 8 位小写十六进制，如 `ws_b8e3a160`）：工作区模式，相对路径基于项目根、受根目录边界和 `AGENTS.md` 门禁保护。
- **主机名**（如 `dev-server` 或启用 `local` 时的 `local`）：主机模式，首次调用自动懒建连并复用；连接若意外断开（`lost`）则拒绝静默重连，必须先检查状态再显式 `host(action="connect")`。
- **连接句柄**（`conn_` + 8 位小写十六进制，如 `conn_7a2c9d4f`）：由 `host(action="connect")` 返回，用于需要覆盖默认 `user` 或 `port` 的连接。

启用本机模式时，精确拼写的 `local` 指向本机。SSH 配置中的 `LOCAL` 仍可用作远端别名，两者各自维护连接。

启动参数 `--inspire sii` 启用内置适配器，复用本机 Inspire CLI 的 Python 环境和账号。运行中的 Notebook 使用 `inspire/h100` 等短名。其他[进程目标](design.md#45-external-process-transport)可在本机 `targets` 下声明。固定目标使用 `process/<别名>`，开启 `discover: true` 时使用 `<适配器配置名>/<主机名>`。重名时复制列表中带短后缀的地址。SSH 主机保留原名。[系统代理](../skills/neverssh/references/installation.md#system-proxies)由本机选择，MCP 工具不接收代理凭据、适配器命令或启动参数。

任务 ID 带 `task_` 前缀（如 `task_c2f091ab`），不可作为 `target` 使用。设计动机与安全护栏见[架构设计](design.md)，版本与构建缓存见[版本与兼容](compatibility.md)。

## host

列出允许的主机与当前连接状态、显式建连/重连（支持覆盖账号和端口），或关闭指定连接及其活动任务。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `action` | `"list"` / `"connect"` / `"close"` | 否 | `"list"` | 操作类型：list 列出允许的主机与连接状态；connect 显式建连或重连；close 关闭连接并取消活动任务。 |
| `target` | string | 否 | 无 | connect 时填主机别名、主机名、IP 或 local；close 时填主机名或 conn_... 连接句柄。最长 255 个字符。 |
| `user` | string | 否 | 无 | SSH 登录账号覆盖值（仅 connect）。省略时沿用本机 SSH 配置。最长 255 个字符。 |
| `port` | integer | 否 | 无 | SSH 端口覆盖值（仅 connect）。省略时沿用本机 SSH 配置。取值 1～65535。 |
| `timeout_seconds` | number | 否 | 无 | 建连超时秒数，支持小数，默认 60（仅 connect）。取值 1～180。 |
| `reread_profile` | boolean | 否 | `false` | 为 true 时重新交付个人 AGENTS.md 和个人 skill 目录（仅 list，启用 profile 时有效）。 |

### 返回

- `action="list"`：每行一个主机或连接状态；无可用目标时返回 `No hosts available.`。启用 `profile` 且存在尚未交付或已变更的个人规则/skill 时，在第二个文本块附带个人 profile。
- `action="connect"`：返回 `Connected: <host> (<conn_id>, <user>@<host>:<port>)`（默认配置）或 `Connected: <conn_id> (<user>@<host>:<port>)`（覆盖账号/端口）。
- `action="close"`：返回 `Closed <conn_id> (<local|remote> cleanup <confirmed|unconfirmed>).`。

### 示例

#### 请求：列出主机与连接状态

```json
{}
```

#### 返回：主机列表

```text
dev-server
build-server  connected  conn_7a2c9d4f  developer@build-server:2222
```

#### 请求：指定账号和端口建连

```json
{
  "action": "connect",
  "target": "dev-server",
  "user": "developer",
  "port": 2222,
  "timeout_seconds": 60
}
```

#### 返回：连接就绪

```text
Connected: conn_7a2c9d4f (developer@dev-server:2222)
```

#### 请求：关闭连接

```json
{
  "action": "close",
  "target": "conn_7a2c9d4f"
}
```

#### 返回：已关闭

```text
Closed conn_7a2c9d4f (remote cleanup confirmed).
```

### 行为和失败情况

- `list` 合并本地 SSH 配置（含静态 `Include`）、固定进程目标、自动发现结果和已启用的 `local`。访问规则匹配完整地址，如 `inspire/*`。列出时仅执行启用发现的适配器查询，不会启动 Worker。
- 发现失败或仅返回部分结果时，列表附带 `Warning`。仍可使用其他主机。刷新不会关闭已建立的连接，未出现在最新列表中的活动或掉线连接会单独显示连接句柄。
- 首次连接动态地址时会重新查询对应适配器。目标必须仍在列表中，省略 `user` 和 `port`。成功时返回 `Connected: <完整地址> (<conn_id>)`。适配器与同名 SSH 的连接、任务和掉线状态相互独立。
- `connect` 支持显式重连掉线主机或覆盖 `user`/`port`。连接 `local` 时不得传 `user`/`port`（否则报 `INVALID_LOCAL_TARGET`）。
- `close` 立即停止接单、取消活动命令与传输（传输最多预留 15 秒清理暂存）；正常关闭且确认清理后解除该主机的活动绑定，后续可按主机名懒建连，但意外断线或清理未确认的连接在关闭后仍保留掉线标记，必须先检查状态再显式 `host(action="connect")` 恢复。已收集的任务输出仍可通过原 `task_id` 查询。

| 错误码 | 原因 | 处理方式 |
| --- | --- | --- |
| `TARGET_DENIED` | 目标不在本地 `access` 策略允许范围内 | 检查本地访问配置 |
| `INVALID_LOCAL_TARGET` | 对 `local` 传了 `user` 或 `port` | 省略 `user` 和 `port` |
| `INVALID_PROCESS_TARGET` | 目标已离开列表、地址缺失或传了 SSH 参数 | 省略 `user` 和 `port`，刷新后复制完整地址 |
| `DISCOVERY_FAILED` / `DISCOVERY_TIMEOUT` | 新建连接时无法获取适配器列表 | 检查程序路径、账号登录及服务可用性 |
| `CONNECTION_NOT_FOUND` | 连接不存在或未建立 | 用 `host(action="list")` 查看状态 |
| `AMBIGUOUS_TARGET` | 存在同名主机或同一主机存在多条不同账号/端口的连接 | 使用列表中的带后缀地址或具体的 `conn_...` 句柄 |
| `TARGET_CHANGED` | 上次列出的名称已指向另一实例 | 重新调用 `host({})`，核对目标后再连接 |
| `SSH_*` / `CONNECT_TIMEOUT` | OpenSSH 配置、认证、主机密钥或建连超时 | 检查本机 SSH 配置与网络 |
| `RUNTIME_UNSUPPORTED` / `BUILD_UNAVAILABLE` | 目标主机缺少 Python 3.8+ 或缓存目录不可写 | 检查目标主机环境 |

## workspace_open

打开或刷新目标主机上的项目目录。若传入尚未连接的主机名，自动懒建连后打开工作区。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `target` | string | 是 | 无 | 主机名（如 dev-server 或 local）或 conn_... 连接句柄；尚未连接时自动建连。最长 255 个字符。 |
| `path` | string | 是 | 无 | 目标主机上已存在的项目目录；支持绝对路径、~/ 和相对目标 HOME 的路径。最长 4096 个字符。 |
| `reread_rules` | boolean | 否 | `false` | 为 true 时重新展示根目录 AGENTS.md（启用 profile 时同步刷新个人规则），并重置规则展示记录。 |
| `skill_directories` | string[] | 否 | `[".agents/skills",".claude/skills"]` | 替换默认项目 skill 搜索目录，从工作区根目录解析一次；默认 .agents/skills 和 .claude/skills。支持绝对路径和 ~/，空数组关闭发现。最多 16 项。 |

### 返回

返回工作区 ID、所属连接句柄、规范化后的项目根目录、Git 摘要（最多 50 项）、相对路径的项目入口文件、尚未展示的根目录 `AGENTS.md` 以及项目 skill 目录。启用 `profile` 且个人规则/skill 尚未交付或已变更时，在第二个文本块附带个人 profile。

### 示例

#### 请求

```json
{
  "target": "dev-server",
  "path": "/srv/app"
}
```

#### 返回

```text
Workspace: ws_b8e3a160
Connection: conn_7a2c9d4f
Remote root: /srv/app
No AGENTS.md instructions apply to this root.
```

### 行为和失败情况

- `path` 必须是已存在的目录。打开时只返回根目录的 `AGENTS.md`；后续访问子目录时按路径收集适用规则，文件/传输工具在访问前以 `WORKSPACE_RULES_CHANGED` 暂停交付，读完后原样重试。
- 相同连接、根目录和 `skill_directories` 再次打开会刷新 Git 状态与 skill 目录并保留规则展示历史；上下文压缩后传 `reread_rules: true` 可重置展示历史并重新获取根规则（启用 `profile` 时同步刷新个人 profile）。
- 默认只从工作区根的 `.agents/skills` 与 `.claude/skills` 发现 skill，不支持按子目录动态发现 skill。

## skill_read

读取已列出 skill 的 `SKILL.md` 或其引用的 UTF-8 文本资源。传 `target: "ws_..."` 读取项目 skill；启用 `profile` 时省略 `target` 读取个人 skill。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `target` | string | 否 | 无 | 读取项目 skill 时填 workspace_open 返回的 ws_... 工作区 ID；启用 profile 时省略该字段读取个人 skill。 |
| `skill_name` | string | 是 | 无 | 工作区或个人目录列出的 skill 名称，原样复制。最长 65536 个字符。 |
| `resource` | string | 否 | `"SKILL.md"` | 相对于所选 skill 目录的 UTF-8 文本资源路径；默认读取 SKILL.md，不执行脚本。最长 4096 个字符。 |

### 返回

返回 skill 名称、作用域（工作区或 `personal`）、源文件与所在目录、完整正文及同目录下的资源列表。

### 示例

#### 请求

```json
{
  "target": "ws_b8e3a160",
  "skill_name": "testing"
}
```

#### 返回

```text
Skill: testing
Workspace: ws_b8e3a160
Remote source: /srv/app/.agents/skills/testing/SKILL.md
Remote skill directory: /srv/app/.agents/skills/testing
Resolve references and scripts against this remote directory. Read resources with skill_read; run scripts with bash in this workspace.

---
name: testing
description: Run project checks.
---
Read references/checks.md before running tests.


Bundled resources: SKILL.md, references/checks.md
```

#### 请求：读取个人 skill 资源

```json
{
  "skill_name": "review",
  "resource": "references/checklist.md"
}
```

### 行为和失败情况

- 服务器按精确名称匹配目录，不将 `skill_name` 当作路径解析。同名冲突使用 `project@name` / `shared@name` 区分，必要时加 `-2` 后缀。
- 未启用 `profile` 时省略 `target` 返回 `PROFILE_DISABLED`。`resource` 不得越出 skill 目录；读取不会自动安装依赖或执行脚本。

## bash

在目标主机运行一条独立的非交互 Bash 命令（`--noprofile --norc -c`，stdin 为 EOF，无 PTY）。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `target` | string | 是 | 无 | 工作区 ID（ws_...）、主机名（如 dev-server 或 local）或连接句柄（conn_...）；传入未连接的主机名时自动懒建连。最长 255 个字符。 |
| `command` | string | 是 | 无 | 交给目标主机 Bash 执行的命令。不允许 NUL；环境变量可直接写在命令中。最长 131072 个字符。 |
| `cwd` | string | 否 | 无 | 本次命令的工作目录。工作区模式默认项目根目录，相对路径基于根目录；主机模式默认目标 HOME。最长 4096 个字符。 |
| `run_in_background` | boolean | 否 | `false` | 启动确认后立即返回任务 ID；为 true 时不等待前台结束。 |
| `wait_seconds` | number | 否 | `120` | 前台最多等待多少秒，支持小数。到期只交还控制权，原任务继续运行。0 表示启动后立即返回。取值 0～600。 |

### 返回

短命令成功完成且输出完整时只返回程序输出（保留空白与缩进）。后台运行、等待到期、截断、断线或失败时在开头附带 `Task:`、状态、退出码和 `Log:` 路径。工作区 `cwd` 有新规则或个人 profile 尚未交付时，在独立文本块附带。

### 示例

#### 请求：前台执行

```json
{
  "target": "dev-server",
  "command": "printf 'ready\\n'",
  "cwd": "/srv/app"
}
```

#### 返回：已完成

```text
ready
```

#### 请求：后台运行

```json
{
  "target": "ws_b8e3a160",
  "command": "make test",
  "run_in_background": true
}
```

#### 返回：运行中

```text
Task: task_c2f091ab (running in background)
Log: /home/developer/.neverssh/sessions/7a2c9d4f/task_c2f091ab.log (28 bytes so far; still growing)
```

### 行为和失败情况

- 单独执行 `grep`、`rg`、`egrep`、`fgrep`、`find`、`diff`、`test`、`[`、`git diff`、`git grep` 且退出码为 1 时视为正常结果（`isError=false`）。
- 合规的单文件查看命令（`cat`、`nl`、`bat`、`batcat`、`head`、`tail`、`sed -n` 及打印了文件正文的 `rg`/`grep`）可建立文件读取版本供后续 `edit_file` 使用；零字节 stdout、无匹配或仅计数的搜索不建立记录。
- 启用个人规则后，服务在启动 Bash 前读取规则。`PROFILE_UNAVAILABLE` 表示本次命令尚未启动，修好规则文件后可以重试。
- 前台等待到期不终止命令，原任务继续在后台运行；取消尚未返回的初始调用会请求停止任务。每条连接最多 4 个活动命令。

## task

查询/等待命令或传输任务（`action="output"`）、停止任务（`action="stop"`），或列出有未读输出的 Bash 任务与活动/未读传输任务（`action="list"`）。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `action` | `"output"` / `"stop"` / `"list"` | 是 | 无 | 操作类型：output 查询/等待任务；stop 停止命令或取消传输；list 列出未读或活动任务。 |
| `task_id` | string | 否 | 无 | bash 或 transfer 返回的 task_ 加 8 位十六进制任务 ID（output 和 stop 必填）。 |
| `target` | string | 否 | 无 | 仅列出该主机、连接或工作区的任务（仅 list，省略时列出全部）。最长 255 个字符。 |
| `wait_seconds` | -1 / number | 否 | 无 | 仅 output：设为 -1 等到任务结束，0 立即查询，默认 30 秒，支持小数。 |

### 返回

- `output`：返回任务状态、退出码/传输进度、日志路径与最近 64 KiB 内联预览。设 `wait_seconds: -1` 等到任务结束。
- `stop`：Bash 发送 SIGTERM 并在 2 秒后升级 SIGKILL；传输取消并清理暂存，返回当前状态报告。
- `list`：每行一条任务；无符合条件任务时返回 `No tasks.`。

### 示例

#### 请求：等待任务结束

```json
{
  "action": "output",
  "task_id": "task_c2f091ab",
  "wait_seconds": -1
}
```

#### 返回：已完成

```text
Task: task_c2f091ab (completed)
Exit code: 0
Log: /home/developer/.neverssh/sessions/7a2c9d4f/task_c2f091ab.log (2.00 MiB (2097180 bytes); read selectively)

stdout:
All tests passed.
```

#### 请求：停止任务

```json
{
  "action": "stop",
  "task_id": "task_c2f091ab"
}
```

#### 返回：已停止

```text
Task: task_c2f091ab (stopped)
Reason: cancelled
Exit code: -15
Log: /home/developer/.neverssh/sessions/7a2c9d4f/task_c2f091ab.log (512 bytes)

stdout:
ready
```

#### 请求：列出未读与活动任务

```json
{
  "action": "list",
  "target": "conn_7a2c9d4f"
}
```

#### 返回：任务列表

```text
task_b8e3a160  running  conn_7a2c9d4f  /home/developer/.neverssh/sessions/7a2c9d4f/task_b8e3a160.log
```

### 行为和失败情况

- 取消 `output` 查询不会停止任务；使用 `wait_seconds: -1` 时，MCP 客户端的调用超时和空闲超时需覆盖预计等待时长（推荐 2 小时）。
- 连接关闭后仍可通过原 `task_id` 回查本地保留的任务结果。意外断线后，清理旧连接仍需显式 `host(action="connect")` 才能恢复按主机名操作。

## read_file

读取目标主机上的文本（带行号）、原生栅格图片（PNG/JPEG/GIF/WebP）或 Jupyter `.ipynb` 笔记本，并记录文件版本供后续写入/编辑校验。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `target` | string | 是 | 无 | 工作区 ID（ws_...）、主机名（如 dev-server 或 local）或连接句柄（conn_...）；传入未连接的主机名时自动懒建连。最长 255 个字符。 |
| `file_path` | string | 是 | 无 | 目标文件路径；工作区模式相对项目根目录解析，主机模式相对目标 HOME 解析。最长 4096 个字符。 |
| `offset` | integer | 否 | 无 | 文本起始行号（从 1 开始），省略时从第 1 行开始。不小于 1。 |
| `limit` | integer | 否 | 无 | 最多读取的文本行数，省略时为 2000 行。不小于 1。 |

### 返回

文本按 `cat -n` 风格输出行号；分页视图在末尾附带 `PARTIAL view: showing lines ... Use offset=... to continue.`。图片直接返回原生 MCP `image` 内容块（整响应序列化上限 9 MiB）。

### 示例

#### 请求

```json
{
  "target": "dev-server",
  "file_path": "/srv/app/src/main.ts",
  "limit": 2
}
```

#### 返回

```text
     1	import { createServer } from "node:http";
     2	
```

### 行为和失败情况

- 所有文件受 `maxFileBytes` 限制（默认 4 MiB，上限 8 MiB）。整文件或选中范围超过 256 KiB 时直接报错（附带文件大小和总行数），请改用更小的 `offset`/`limit` 或用 `bash` 执行 `rg`。
- 必须读完同一版本的全部页面才可进行 `edit_file` 或覆盖 `write_file`；若两次读取间内容被外部修改，工具会附带变更提示。
- 非 UTF-8 文本以 ``（U+FFFD）有损展示；SVG 按文本读取；PDF/XLSX/Parquet/ZIP 等二进制格式直接拒读并提示使用对应工具。
- 存在未交付的工作区或个人规则时，先返回 `WORKSPACE_RULES_CHANGED` 或 `PROFILE_RULES_CHANGED` 暂停，不占用图片响应预算。

## write_file

在目标主机创建新文件或原子覆盖已有 UTF-8 文本文件（自动创建缺失父目录，保留已有文件的 Unix mode 和所有者）。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `target` | string | 是 | 无 | 工作区 ID（ws_...）、主机名（如 dev-server 或 local）或连接句柄（conn_...）；传入未连接的主机名时自动懒建连。最长 255 个字符。 |
| `file_path` | string | 是 | 无 | 目标文件路径；工作区模式相对项目根目录解析，主机模式相对目标 HOME 解析。最长 4096 个字符。 |
| `content` | string | 是 | 无 | 完整 UTF-8 文件内容；字符数上限随 maxFileBytes 配置，目标端另按 UTF-8 字节数校验。最长 4194304 个字符。 |

### 返回

创建返回 `File created successfully at: <path>`，覆盖返回 `The file <path> has been updated successfully.`。

### 示例

#### 请求

```json
{
  "target": "dev-server",
  "file_path": "/srv/app/notes.txt",
  "content": "hello\n"
}
```

#### 返回

```text
File created successfully at: /srv/app/notes.txt
```

### 行为和失败情况

- 覆盖已有文件要求先完整读过当前版本并核对 `sha256` 冲突；覆写非 UTF-8 文件时拒绝含 U+FFFD 的新内容。

## edit_file

对目标主机 UTF-8 文本文件执行精确替换，全部成功或完全不改。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `target` | string | 是 | 无 | 工作区 ID（ws_...）、主机名（如 dev-server 或 local）或连接句柄（conn_...）；传入未连接的主机名时自动懒建连。最长 255 个字符。 |
| `file_path` | string | 是 | 无 | 要编辑的目标文件；工作区模式相对项目根目录解析，主机模式相对目标 HOME 解析。最长 4096 个字符。 |
| `old_string` | string | 是 | 无 | 要替换的原文；不能为空，且不能含 NUL。字符数上限随 maxFileBytes 配置。最长 4194304 个字符。 |
| `new_string` | string | 是 | 无 | 替换后的文本；字符数上限随 maxFileBytes 配置，结果另受目标文件字节上限约束。最长 4194304 个字符。 |
| `replace_all` | boolean | 否 | `false` | 为 true 时替换所有匹配；否则必须恰好匹配一次。 |

### 返回

返回更新成功提示及第一处替换前后的带行号预览片段。

### 示例

#### 请求

```json
{
  "target": "dev-server",
  "file_path": "/srv/app/notes.txt",
  "old_string": "hello",
  "new_string": "world"
}
```

#### 返回

```text
The file /srv/app/notes.txt has been updated successfully.
     1	world
```

### 行为和失败情况

- 要求当前连接下已有该文件完整版本的读取记录（否则返回 `FILE_NOT_READ`）；新旧字符串相同返回 `NO_CHANGES`；外部修改触发内容冲突。
- 精确编辑要求文件为严格 UTF-8；`replace_all=false` 时 `old_string` 必须恰好匹配一次。

## transfer

在 MCP 宿主机（`local_path`）和目标主机（`remote_path`）之间上传或下载二进制文件。SSH 目标复用 OpenSSH ControlMaster 走 SFTP。`local` 主机单次流式暂存并校验后原子提交。进程目标返回 `TRANSFER_UNSUPPORTED`，不会创建传输任务或读写本机文件内容。

### 参数

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `target` | string | 是 | 无 | 工作区 ID（ws_...）、主机名（如 dev-server 或 local）或连接句柄（conn_...）；传入未连接的主机名时自动懒建连。最长 255 个字符。 |
| `direction` | `"upload"` / `"download"` | 是 | 无 | 传输方向：upload 从 MCP 宿主机 local_path 上传到 target 的 remote_path；download 反向下载。 |
| `local_path` | string | 是 | 无 | MCP 宿主机上的绝对文件路径；localTransferRoots 非空时必须位于其中一个目录内。最长 4096 个字符。 |
| `remote_path` | string | 是 | 无 | 目标主机路径；支持绝对路径、~/ 和相对 cwd 的路径。最长 4096 个字符。 |
| `cwd` | string | 否 | 无 | 目标主机工作目录；默认使用工作区根目录或目标 HOME，不影响 local_path。最长 4096 个字符。 |
| `overwrite` | boolean | 否 | `false` | 显式允许覆盖已存在的目标文件。 |
| `expected_sha256` | string | 否 | 无 | 期望的目标文件 SHA-256（小写十六进制，仅 upload 用于冲突检查）。 |
| `wait_seconds` | number | 否 | `120` | 前台最多等待多少秒，支持小数。到期只返回任务 ID，传输继续。0 表示立即返回任务 ID。取值 0～600。 |

### 返回

在 `wait_seconds` 内完成直接返回传输摘要与 SHA-256；`wait_seconds=0` 或等待到期返回后台 `task_id` 和进度状态，可用 `task(action="output")` 跟进或 `task(action="stop")` 取消。

### 示例

#### 请求：上传

```json
{
  "target": "dev-server",
  "direction": "upload",
  "local_path": "/Users/me/transfer/logo.png",
  "remote_path": "assets/logo.png"
}
```

#### 返回：上传完成

```text
Uploaded /Users/me/transfer/logo.png to /srv/app/assets/logo.png (2048 bytes).
SHA-256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
```

#### 请求：下载

```json
{
  "target": "dev-server",
  "direction": "download",
  "remote_path": "build/app.tar.gz",
  "local_path": "/Users/me/transfer/app.tar.gz"
}
```

#### 返回：下载完成

```text
Downloaded /srv/app/build/app.tar.gz to /Users/me/transfer/app.tar.gz (4096 bytes).
SHA-256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
```

### 行为和失败情况

- `local_path` 必须是 MCP 宿主机上的绝对路径，不受工作区根目录或 `cwd` 影响；`localTransferRoots` 非空时限制真实路径范围（含符号链接）。
- 单文件上限 `maxTransferBytes`（默认 64 GiB），传输与校验各阶段超时 `transferTimeoutSeconds`（默认 3600 秒）。每条连接最多 2 个活动传输，本实例最多 8 个。
- 覆盖已有文件需显式 `overwrite=true`（上传也可用 `expected_sha256` 做冲突校验）。下载目标拒绝符号链接；未确认 `completed` 前不要使用目标文件。

## 日志归档与清理

每个连接的命令日志保存在目标主机的 `~/.neverssh/sessions/<8位会话ID>/<task_id>.log`，保留 14 天，默认单任务上限 64 MiB、同账号归档总量上限 1 GiB。大日志请用 `bash` 执行 `tail`/`sed`/`rg` 选择性查看。

## 错误返回

所有操作错误统一返回文本并设置 `isError=true`：

```text
Error: TASK_NOT_FOUND
Task does not exist in this MCP instance
```

常见错误码包括：`CONNECTION_NOT_FOUND`、`CONNECTION_LOST`、`AMBIGUOUS_TARGET`、`TARGET_DENIED`、`INVALID_LOCAL_TARGET`、`WORKSPACE_NOT_FOUND`、`WORKSPACE_RULES_CHANGED`、`WORKSPACE_RULES_RETRY`、`WORKSPACE_REOPEN_REQUIRED`、`PROFILE_RULES_CHANGED`、`PROFILE_DISABLED`、`PROFILE_UNAVAILABLE`、`SKILL_NOT_FOUND`、`SKILL_AMBIGUOUS`、`SKILL_CATALOG_CHANGED`、`FILE_NOT_READ`、`NO_CHANGES`、`SFTP_UNAVAILABLE`、`SFTP_TIMEOUT`、`TASK_NOT_FOUND`、`TASK_LIMIT_REACHED`、`OUTPUT_LIMIT_REACHED`。连接意外断开后绝不静默重连或重放写入，请先检查目标状态再用 `host(action="connect")` 重连。
