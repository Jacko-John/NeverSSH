# 内置 Inspire 适配器

适配器随 NeverSSH 一起安装和更新。它在本机使用 Inspire CLI 的 Python 环境，通过 JupyterTerminal WebSocket 与已运行的 Notebook 通信。无需在 Notebook 里安装 CLI、启动 SSH 或申请中转实例。

## 已有 Inspire CLI

确认 [NeverSSH 启动器](../../README.md#快速开始) 的 `--help` 中列出了 `--inspire`。旧版缓存会在启动器后台更新后于下次启动生效。把示例中的 `sii` 换成自己的账号别名。

```sh
~/.local/bin/neverssh --inspire sii doctor
```

给现有 MCP 启动参数追加 `--inspire` 和 `sii`，然后重载客户端。Codex 的完整示例如下，`command` 请填写本机绝对路径。

```toml
[mcp_servers.neverssh]
command = "/Users/you/.local/bin/neverssh"
args = ["--inspire", "sii"]
tool_timeout_sec = 7200
```

JSON 客户端在对应服务器的参数数组中追加相同的两个值。命令行参数只对当前进程生效，单独运行 `doctor` 时也要传入。

## 首次使用 Inspire

在 MCP 主机上准备 Python 3.11+ 和支持 OAuth 的 [Inspire CLI](https://pypi.org/project/inspire-skill/)。已有兼容安装可直接复用。首次安装可用以下任一方式。

**Python 虚拟环境和 pip**

```sh
python3 -m venv ~/.venvs/inspire
. ~/.venvs/inspire/bin/activate
python -m pip install inspire-skill
```

**uv tool**

```sh
uv tool install inspire-skill
```

首次登录时按浏览器提示完成授权。

```sh
inspire login --account sii
```

NeverSSH 从 PATH 或 `~/.local/bin/inspire` 定位 CLI，跟随命令的符号链接，并保留虚拟环境中的 Python 路径。它不会向已有环境安装软件或更改默认账号。如果 GUI、包装脚本或多个环境导致识别失败，可直接传入安装了 SDK 的解释器。

```toml
args = ["--inspire", "sii", "--inspire-python", "/Users/you/.venvs/inspire/bin/python"]
```

## 日常使用

`host({})` 和 `doctor` 按需刷新所有可访问工作空间中该账号自己创建的 `RUNNING` Notebook。列出时只查资源。要限制工作空间，追加 `--inspire-workspace 分布式训练空间`。

```text
dev-server
inspire/h100  分布式训练空间 / h100
inspire/准备数据  CPU资源空间 / 准备数据
```

复制第一列地址，例如 `workspace_open({target: "inspire/h100", path: "/inspire/..."})`。首次使用时创建专用终端，后续复用同一条连接。Notebook 内需要 Bash、stty、Python 3.8+（`python3`）和可写的 HOME。Worker 只使用标准库，支持工作区、规则检查、任务和文件编辑，暂不支持 `transfer`。

- 原有 SSH 主机使用原名。已有 `allow` 白名单时保留旧条目，按需追加 `"inspire/*"`。若旧配置已有 `targets.inspire`，请先移除或重命名这一项。其他外部适配器继续使用原配置。
- 重名会产生 `inspire/h100-a73b` 等短后缀。重新列出不会改变现有连接绑定的实例。遇到 `TARGET_CHANGED` 时重新列出并核对工作空间。意外断线后先检查任务状态，再显式调用 `host({action: "connect", target: "inspire/h100"})`。
- 可用 `~/.local/bin/neverssh --inspire sii doctor inspire/h100` 临时建连并检查清理。登录失败时检查 `inspire login --help` 是否支持 OAuth，必要时更新同一环境的 CLI。适配器依赖 SDK 的终端接口，升级 CLI 后应重新验证连接。
- API 和 WebSocket 都继承[本机代理](../../skills/neverssh/references/installation.md#system-proxies)。发现失败时先看 `warnings` 并检查账号和代理。关闭会话会回收专用终端，不会停止 Notebook。

## 开发测试

从仓库根目录运行。测试使用临时 HOME、回环代理和真实 Terminado 伪终端。发布测试通过 CLI 解释器替身加载 JS 中的 Python 应用，只替换外部平台和网络端点。

```sh
bun run build
PYTHONPATH="$PWD/adapters/inspire/src" NEVERSSH_TEST_ENTRYPOINT=dist/index.js \
  uv run --isolated --no-project --python '>=3.11' --with inspire-skill --with terminado \
  python -B -m unittest discover -s adapters/inspire/tests -v
```

省略 `NEVERSSH_TEST_ENTRYPOINT` 可测试源码入口。
