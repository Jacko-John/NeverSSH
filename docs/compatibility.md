# 版本与兼容

NeverSSH 不安装远端服务。远端 Python 源码由本地包提供，首次连接写入内容寻址的构建缓存，后续连接复用。

## 1.1.0 客户端升级

现有 SSH 别名和 9 个 MCP 工具继续可用。新增的外部进程适配器使用独立的地址前缀。使用 [Inspire](../adapters/inspire/README.md) 时，在原有 MCP 参数后追加 `--inspire` 和账号别名。进程目标暂不支持 `transfer`，SSH 和本机的文件传输功能保持不变。

新版默认为普通 SSH 和 Inspire 连接读取环境变量和桌面代理设置。已有的 SSH 跳板、代理命令和绕过规则继续生效。若要让发布包下载也自动检测桌面代理，请[更新启动器](../README.md#快速开始)。详细配置见[代理说明](../skills/neverssh/references/installation.md#system-proxies)。

## 1.0.0 破坏性重构

v1.0.0 将全部 15 个 `ssh_*` 工具重构为 9 个中性命名的工具（`host`、`workspace_open`、`skill_read`、`bash`、`task`、`read_file`、`write_file`、`edit_file`、`transfer`），详情与设计动机见[架构设计](design.md)。主要变更：

- **统一 `target` 与懒建连**：取消 7 个工具上互斥的 `connection_id` / `workspace_id` 双字段，统一改为单个 `target`（支持 `ws_...`、主机名自动懒建连、以及 `conn_...` 显式连接句柄）。连接意外断开时仍严格拒绝静默重连，必须通过 `host(action="connect")` 显式恢复。
- **简化配置与解耦个人 Profile**：默认配置统一到 `~/.neverssh/config.json`（可选，零配置即用），顶层平铺提供 `local`、`profile`（`boolean | { enabled?, rules?, skills? }`，默认 `~/.neverssh/AGENTS.md` + `~/.neverssh/skills`）、`destructiveHints`、`allow` / `deny`（支持主机名字符串简写）及可读写字节上限（如 `"4MB"`、`"64GB"`），并对应 `--local` / `--profile` / `--standalone` / `--no-destructive-hints` 启动参数。个人规则与技能不再绑死在 `local` 连接上，改为按会话服务端去重交付，任意主机任务下均可通过 `skill_read({skill_name})` 读取。
- **外围工具合并与 `snake_case` 统一**：连接管理合并为 `host`，任务管理合并为 `task`，上传下载合并为 `transfer`（参数统一为 `local_path` / `remote_path` / `expected_sha256`）。
- **本机启动与传输优化**：`local` 主机优先直接使用本机 `python3`（3.8+），缺失或版本过旧时回退离线 `uv`；本地传输改为单次暂存拷贝与单次哈希校验。
- **支持 Node.js 22+ 与 Bun 1.3+ 双运行时**：移除运行时中的 Bun 专有 API，构建产物 `dist/index.js`（发布包 `neverssh.js`）以 `--target=node` 打包；`bin/neverssh` 将 v1+ 缓存为 `neverssh.mjs` 并优先使用本机 Node.js >= 22（自动回退到 Bun），历史 `0.x` 缓存保持 `neverssh.js` 并继续走 Bun。
- **保留全部 Claude Code 安全护栏**：Read-before-Edit、>256 KiB 拒读（新增文件大小与总行数提示）、`AGENTS.md` 门禁、非 UTF-8 保护、no-op 拒绝、原子提交与归档格式 1 均完整保留。旧版 `0.x` worker 的归档会话目录格式继续兼容。

## 0.10.0 客户端升级

上传与下载默认最多前台等待 120 秒，`wait_seconds` 可设为 0～600 秒。等待到期返回 `task_id`，同一传输在后台继续。原来等待完成的调用方必须识别任务报告，并通过 `ssh_task_output` 确认传输完成后再使用目标文件。无需新增 MCP 工具；原任务列表、查询和停止接口均支持传输。

文件传输改用独立的 `maxTransferBytes`（默认 64 GiB），实际传输及远端上传校验使用 `transferTimeoutSeconds`（每阶段默认 3600 秒）。旧配置中的 `maxFileBytes` 保持原来的内容读写限制，不再限制 SFTP；需要保留旧传输大小上限时，请显式配置 `maxTransferBytes`。配置版本保持 1。

## 0.9.0 客户端升级

调用 `ssh_task_output` 时，可以用 `wait_seconds: -1` 在同一次查询中等到任务结束。为已有的 NeverSSH 注册项设置两小时的工具调用超时。具体设置见[安装说明](../skills/neverssh/references/installation.md#register-the-mcp-server)。

## 0.8.0 客户端升级

客户端读完打开工作区、Bash 或文件调用返回的规则后，把 `workspace_rules_ack` 原样用于文件调用。一份规则返回一个字符串，多份规则返回一组逐条确认码。同一数组可以用于多个文件，每次只确认适用于该文件的当前规则版本。普通刷新保留确认。对话丢失上下文后，重新打开工作区时请传 `reread_rules: true`。

多份规则导致文件调用暂停时，可直接把响应中的 `"workspace_rules_ack": [...]` 字段复制进文件调用。同一个文本块保留了 0.7.0 客户端读取的 `workspace_rules_ack: <码>` 单行。旧客户端可以照常携带这个单码重试原调用。若要在只适用其中部分规则的文件上复用确认码，使用数组。

## 0.7.0 客户端升级

工作区的读取、写入、编辑、上传和下载现在需要显式确认规则。收到 `WORKSPACE_RULES_CHANGED` 后，客户端应先展示完整规则，待阅读后，把同一响应给出的 `workspace_rules_ack` 作为参数加入原调用。旧客户端如果只重发原调用，会再次收到规则提示。即使首次响应丢失，被暂停的读取也不返回文件正文，被暂停的下载也不创建目的文件。打开工作区和运行 Bash 会展示规则，文件操作的确认单独记录。重新打开工作区后，需要重新确认适用规则。图片响应的 9 MiB 上限单独计算。

并发检查同一目录时，如果收到 `WORKSPACE_RULES_RETRY`，使用原工作区 ID 重试即可。工具会先核对最新规则，再决定是否访问文件。

远端 HOME 位于 NFS 时，修复了回收旧构建、重装损坏缓存和清理过期命令归档时报“目录非空”的问题。这些操作已在 Linux 的 NFSv4.1 挂载上验证。

单文件 Bash 查看命令的标准输出为零字节时，不会建立读取记录。要整体替换空文件，可先用 `ssh_read_file` 读取。单文件搜索只有在交付的预览包含文件正文时才建立读取记录，预览可以截断。无匹配仍是有效的搜索结果，后续编辑前仍需读取文件。文本分页超过 256 KiB 时，客户端应调小 `limit` 或通过 `ssh_bash` 搜索。从任何 `offset` 起读到末尾，若剩余正文超过该上限，工具会返回整文件分页提示。

## 0.6.0 客户端升级

`ssh_read_file` 已移除 PDF 渲染和 `pages` 参数。升级时，原先读取 PDF 的调用应改用远端已有的 PDF 工具。例如，远端安装了 `pdftotext` 时，可通过 `ssh_bash` 运行 `pdftotext report.pdf -` 提取正文。

## 0.5.0 客户端升级

打开工作区时最多显示 50 项 Git 状态，超出时给出省略项数和查看完整列表的命令。工作区写入、编辑和上传遇到新增、变更或删除的适用规则时，先返回 `WORKSPACE_RULES_CHANGED` 和规则变化。客户端阅读后可重试该操作。读取、下载和 Bash 继续随结果交付规则。

读取超过 256 KiB 的文本时，客户端应通过 `offset` 和 `limit` 获取各页。在 `0.5.0` 中，笔记本和 PDF 的一次读取可包含多个文本块和图片块，客户端应按顺序显示。该版本的 PDF 渲染需要远端 Poppler。精确编辑成功会返回带行号的修改片段。

`ssh_bash` 的前台等待上限为 600 秒，任务查询仍为 300 秒。要使用最长等待，客户端工具调用超时应至少为 660 秒。

## 0.4.0 文件读取与本地传输

`ssh_read_file` 无需新增必填参数，可按文件内容识别 PNG、JPEG、GIF 和 WebP，并直接返回原生 MCP `image` 内容块。图片完整返回，`offset` / `limit` 只作用于文本；SVG 仍为 UTF-8 文本，其他二进制仍返回文本错误。图片受既有 `maxFileBytes` 限制，包含附带规则的 MCP 结果另受 9 MiB 的序列化大小限制；超限返回文本错误，保留连接，不截断图片或规则。图片读取不依赖 SFTP，也不落成本地文件；显示需要客户端支持 MCP 图片。其他工具仍只返回可读文本，所有工具都不提供 `structuredContent` 或 `outputSchema`。

项目开发默认直接使用远端读取、写入、编辑和 Bash 工具；查看图片无需本地下载，普通修改也不以本地临时文件加上传作为默认流程。上传下载继续用于具体的传输需求。

`ssh_upload` 和 `ssh_download` 每次通过 `localPath` 指定本机绝对路径，无需预先配置目录。省略 `localTransferRoots` 或设置为 `[]` 时不限制本地目录；空列表不再表示禁用传输。非空列表继续限制本地真实路径，符号链接不能逃出配置范围。`localPath` 不按远端工作区或 `cwd` 解析。

普通文件、大小、覆盖、原子提交和取消检查保持不变，下载目标仍拒绝符号链接。配置版本保持 `1`。

## 0.3.1 接口调整

`0.3.1` 将所有 MCP 工具统一为可读文本，不再提供 `structuredContent` 或 `outputSchema`。已有工具的参数、文本格式和远端执行行为保持兼容；依赖结构化结果的程序调用方需要改为读取文本内容。

远端项目新增工作区打开和 skill 读取工具，共 15 个工具。Bash、文件和传输支持互斥的 `connection_id` / `workspace_id`，原有连接模式继续可用；两种 scope 的互斥由运行时校验，公开 schema 保持普通对象形式。工作区句柄只属于当前 MCP 实例和连接，不持久化或自动恢复，也不会把本地客户端的 skill 同步到远端。

在 `0.3.1` 中，工作区文件、传输和 Bash 操作自动在结果中返回适用规则的增量，不再因规则未读或变化而要求先刷新上下文。提示返回时，文件操作已经执行，命令已经启动；规则指导后续操作。恢复根上下文或重新发现 skill 使用再次 `ssh_workspace_open`；相同连接、根目录和配置可复用句柄，但重置规则交付记录并重建 skill 目录。打开不遍历子目录规则，后续目标操作会自动返回适用规则。Bash 只发现 `cwd` 的规则，连接模式不加载项目上下文；原有路径和文件版本检查继续生效。

skill 默认只从工作区根目录的 `.agents/skills`、`.claude/skills` 发现，不支持随目标路径发现子目录 skill。`skill_directories` 中的相对目录以工作区根解析一次，显式绝对路径和 `~/` 仍可指定共享或个人目录。进入子目录不会扩大 skill 搜索范围；`AGENTS.md` 继续按目标路径收集。

`ssh_skill_read` 使用目录返回的 `skill_name`。唯一名称可直接调用，名称冲突时用 `project@check`、`shared@check` 等短目录前缀区分，必要时加短后缀。当前打开期间目录保持不变。名称不可用时重新打开工作区，以新目录为准；重新打开可能分配不同名称。

## 版本维度

| 维度 | 当前值 | 兼容规则 |
| --- | --- | --- |
| MCP 服务版本 | `1.1.0` | `1.0` 起按 semver 升 major |
| worker 协议 | `4` | JSON 行支持条件读取、文本分片和按需命令预览。协议不匹配时返回 `PROTOCOL_INCOMPATIBLE` |
| 构建 ID | 源码内容哈希 | 本地与远端必须完全一致；不匹配返回 `BUILD_MISMATCH` |
| 最低 Python | `3.8` | 在加载任何源码前检查；过旧返回 `RUNTIME_UNSUPPORTED` |
| 归档格式 | `1` | 新版本不删除未知或未来格式；旧任务仍可读取 |
| 配置版本 | `1` | 新增字段提供默认值；破坏性变化才升版本 |

## 远端构建缓存

```text
~/.neverssh/
├── builds/
│   ├── .lock
│   ├── <buildId>/
│   │   ├── manifest.json
│   │   ├── build_cache.py
│   │   ├── worker.py
│   │   ├── file_ops.py
│   │   ├── read_formats.py
│   │   ├── workspace.py
│   │   ├── helper_pool.py
│   │   ├── helper.py
│   │   ├── archive.py
│   │   └── .lock
│   └── .tmp-<random>/
├── sessions/
└── .archive.lock
```

- 每次连接先发送缓存校验程序和构建清单。远端校验通过就直接启动。首次安装或修复损坏的缓存时，远端再请求其余源码，增加一次往返。启动模块导入失败会触发完整校验；发现源码损坏时可在同一次连接内修复一次。
- 安装目录为 700，源码文件为 600。安装时逐文件校验 SHA-256。再次连接时核对已发布的构建清单，随后直接导入模块。版本目录应按只读使用；仅修改源码而保留原清单会绕过再次校验。
- 安装先写入带租约的 `.stage-*` 目录，完成校验后在发布锁内重新检查并原子改名。并发安装同一构建时复用已发布的版本。
- worker 对 `builds/<buildId>/.lock` 持有共享锁直到进程退出。后台清理器在发布锁内复核候选目录身份和构建租约，将空闲目录改名隔离后释放锁，再递归删除。
- 新构建启动后在后台回收旧版本，默认保留当前构建和最近 2 个未锁定构建；超过 30 天的未锁定构建也会清理。
- 缓存不可写或校验失败时返回 `BUILD_UNAVAILABLE`；正在使用的损坏构建不会被原地替换。

## A/B 与回滚

- 不同本地版本生成不同 `buildId`，可以在同一远端用户下并存。
- 新连接使用当前本地版本对应的构建；旧 worker 继续使用旧构建，互不影响。
- 回滚就是运行旧版本本地包：旧构建仍在缓存时直接复用，否则重新安装。
- 归档目录在构建之间共享；格式版本和锁保证新旧 worker 可以并存。

## 环境要求

| 能力 | 要求 | 缺失时 |
| --- | --- | --- |
| Python | 3.8+，标准库即可 | `RUNTIME_UNSUPPORTED` |
| Bash | 命令工具需要 Bash | `BASH_UNAVAILABLE` |
| Git | 可选；工作区用于检查分支和已有改动 | 在文本中说明不可用，规则、skill 和文件操作仍可使用 |
| 远端 HOME | 可写，用于 `~/.neverssh` | `BUILD_UNAVAILABLE` / `ARCHIVE_UNAVAILABLE` |
| 文件系统 | 需要支持进程间 `flock`。已验证 Linux 本地文件系统和 NFSv4.1（`local_lock=none`）。其他 NFS/SMB 配置需单独验证 | `doctor` 报告 HOME 文件系统类型 |
| SFTP | 上传/下载需要远端启用 SFTP 子系统 | `SFTP_UNAVAILABLE` |
| 本地运行时 | Node.js 22+ 或 Bun 1.3+（源码开发与打包使用 Bun） | 启动器报错退出 |
| 本地 OpenSSH | 需要 `ssh` 和 `sftp` 客户端 | `SSH_UNAVAILABLE` / `SFTP_UNAVAILABLE` |
| 压缩 | OpenSSH `Compression=yes`，服务端可拒绝 | 自动降级，不影响正确性 |

## 发布策略

- 本地包是唯一发布物；远端不单独发布，也不需要升级服务。
- 构建 ID 由内容计算，发布物和远端缓存使用同一套源码。
- 行为修复升 patch，新增工具或字段升 minor。不兼容的接口调整在 0.x 阶段升 minor，从 1.0 起升 major。
- 发布前至少覆盖 Linux 容器矩阵：Python 3.8–3.12、OpenSSH 8/9、SFTP/无 SFTP、Bash/无 Bash、NFS HOME、压缩开/关，以及旧归档格式的清理测试。
