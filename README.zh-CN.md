# <img src="https://raw.githubusercontent.com/JiTianYu391/Hesperix/main/docs/hesperix.svg" width="50" alt=""> Hesperix

开源终端编程 Agent：自带模型，复用你已有的 Agent Skills、MCP 服务器和 hooks。

[English](README.md) · [兼容表](COMPATIBILITY.md) · [参与开发](CONTRIBUTING.md)

> 0.2.1 早期版本。Claude Agent 已用 Haiku 5.5 实测本机登录、模型探测和工具调用。其他供应商的测试主要使用模拟服务器。遇到问题请提 issue。

- **自带模型**：DeepSeek、Kimi、智谱 GLM、通义千问、MiniMax、火山方舟、硅基流动、Anthropic、OpenAI、Gemini、xAI、Mistral、OpenRouter，本机的 Ollama 和 LM Studio，以及任何 OpenAI 或 Anthropic 兼容接口。模型列表从厂商实时获取。
- **复用现有配置**：直接读取 `CLAUDE.md`、`AGENTS.md`、`.claude/`、`.agents/`、`.mcp.json`、hooks、子 Agent 和插件，只读不写。
- **supercode**：把大任务拆给多个 Agent，在各自的 git worktree 里并行修改，经独立审查后再合并。
- **省 token**：请求只追加，按各厂商的规则利用缓存；状态栏显示命中率，`/usage` 显示花费。
- **真正的终端界面**：支持鼠标点击、拖选复制、滚轮和滑块。

## 安装

需要 Node.js 22 或更高版本。Windows 上建议装 [Git for Windows](https://git-scm.com/)：命令用它自带的 bash 运行；没有它就用 PowerShell，此时每条命令都会询问。

```sh
npm install -g hesperix     # 或 pnpm add -g hesperix
hesperix                    # 在你的项目目录里运行
```

不安装直接试用：`npx hesperix`。

> 从源码运行：
> ```sh
> git clone https://github.com/JiTianYu391/Hesperix.git && cd Hesperix
> npm ci && npm run build && npm link
> ```

首次启动会引导你选择供应商、填写 key。也可以用环境变量（如 `DEEPSEEK_API_KEY`），或运行 `hesperix provider add`。key 存在 `~/.hesperix/credentials.json`，仅本人可读，不写进日志和会话文件。

在 `/provider` 中选择 OpenAI，也可以运行以下命令。三种配置可同时保留。

| 命令 | 登录方式和接口 |
| --- | --- |
| `hesperix provider add openai --variant api` | API 密钥，Chat Completions（沿用原默认值） |
| `hesperix provider add openai --variant responses` | API 密钥，Responses |
| `hesperix provider add openai --variant chatgpt` | ChatGPT 账号，Responses |

用同一台设备的浏览器完成 [ChatGPT 授权](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)。登录面板按 `c` 可复制链接。凭据保存在 `~/.hesperix/chatgpt/`，到期前自动刷新。运行 `hesperix provider remove openai-chatgpt` 撤销会话，保留本机注册信息以便再次登录。套餐用量以账号为准，默认不套用 API 单价。

任务运行时可打开 `/usage`、`/help`、`/doctor` 和 `/diff` 独立面板。滚轮或 PgUp/PgDn 翻页，Esc 关闭。供应商、模型和思考强度也可以随时切换，后续请求生效。`/clear`、`/resume` 和 `/compact` 需等任务结束。

输入 `/upgrade` 可以边工作边下载 npm 新版。任务结束、弹窗关闭且输入框清空后，Hesperix 会安装、校验版本、自动重启并恢复当前会话。已是最新版时不会重启。匹配的 npm 全局安装会原地更新。源码、npx 和项目本地安装从 `~/.hesperix/versions/` 的独立副本重启，原项目保持不变。

`/usage` 在状态栏上方展开简洁的用量面板。遇到重试可在 `/doctor` 查看最近的失败类型、可用的 HTTP 状态码和耗时。代理设置只显示变量名。

使用 Claude Agent 时，先在本机运行 `claude auth login`，再运行 `hesperix provider add claude-agent`。用 `hesperix provider test claude-agent` 检查连接。Claude CLI 管理登录，Hesperix 负责工具调用、权限、hooks 和会话历史。

## 使用

```sh
hesperix "修复登录页的报错"       # 打开界面并开始
hesperix -c                     # 继续上次会话
hesperix -p "解释这个仓库"        # 不开界面，直接输出
git diff | hesperix -p "审查这些改动" -o json
```

| 按键 | 作用 |
| --- | --- |
| `Enter` / `Shift+Enter` | 发送 / 换行（换行也可用 `Alt+Enter`、`Ctrl+J`、行尾 `\`） |
| `Esc` | 中断 |
| `Shift+Tab` | 切换权限模式 |
| `Ctrl+O` | 展开或收起思考和工具结果 |
| `@` / `/` | 引用文件 / 命令 |

常用命令：`/model` 模型，`/effort` 思考强度，`/usage` 用量，`/tasks` 子 Agent，`/mcp`、`/skills`、`/hooks` 扩展，`/resume` 恢复会话，`/compact` 压缩上下文，`/doctor` 检查配置，`/config` 设置。`/help` 列出全部。

左右键拖选后松开即可复制。右键单击复制已有选区，没有选区时复制指针下的词。使用终端自带的选择功能时按住 `Shift`（iTerm2 为 `Option`）。不想让它接管鼠标，用 `--no-mouse`。

### 权限

| 模式 | 改文件 | 执行命令 |
| --- | --- | --- |
| `default` | 询问 | 询问，只读命令除外 |
| `accept-edits` | 项目内直接改 | 询问 |
| `plan` | 不允许 | 只允许只读命令 |
| `bypass` | 项目内直接改 | 直接执行 |

红色 **! bypass** 标记表示跳过工具确认及权限规则，包括拒绝规则。文件工具仍限制在工作区内写入，Shell 命令没有沙箱隔离。项目信任检查和 hook 的明确拒绝仍然有效。

其他模式下可以用规则放行或禁止操作，例如`--allow "Bash(npm test *)"`，或写进 `~/.hesperix/config.json`：

```json
{ "permissions": { "allow": ["Bash(npm run *)"], "deny": ["Read(.env*)"] } }
```

第一次进入一个项目会先问你是否信任它。在此之前，项目自带的 MCP 服务器和 hooks 不会运行，放行规则也不生效；信任之后还要逐个确认。

### supercode

`/supercode` 或把强度滑块拖到最右边开启；只用一次就在消息里写上 `supercode`。模型会先给出任务拆分，由你确认，然后并行执行。合并结果直接写进你的工作目录，不会替你提交。它会多用很多 token。

上限在 `config.json` 里调整：`"supercode": { "concurrency": 6, "maxAgents": 40, "tokenBudget": 2000000 }`。

### 联网搜索

依次使用：你自己的搜索 key（Tavily、Brave、Exa，在 `/config` 里设置）→ 当前厂商自带的搜索 → Exa 的免费接口。用最后一种时搜索词会发给 exa.ai，首次使用会提示，可以在 `/config` 关闭。

### MCP、skills、插件

```sh
hesperix mcp add docs https://example.com/mcp
hesperix mcp import --from claude     # 从其他 Agent 导入
hesperix plugin install owner/repo    # 固定到 commit，安装前列出全部内容
```

支持到什么程度见[兼容表](COMPATIBILITY.md)。

### 在编辑器里用

支持 [Agent Client Protocol](https://agentclientprotocol.com) 的编辑器可以把 `hesperix acp` 设为 Agent 命令。以 Zed 为例：

```json
{ "agent_servers": { "Hesperix": { "type": "custom", "command": "hesperix", "args": ["acp"] } } }
```

### 脚本和 CI

`-p` 不能询问，需要确认的操作一律拒绝，所以要用 `--permission-mode` 和 `--allow` 预先放行。项目自带的 MCP 和 hooks 要加 `--trust-project` 才会加载。

`-o json` 输出一个对象：`status`、`result`、`session_id`、`usage`、`cost_usd`（价格已知时）。`-o stream-json` 每行一个事件，最后一行是同样的对象。

退出码：`0` 完成，`1` 出错，`2` 用法或配置有误，`3` 没有完成，`130` 中断。

## 隐私

没有遥测。只会连接：你配置的模型厂商；models.dev（公开的模型信息和价格，每天最多一次）；npm（检查新版本，每天最多一次，可在 `/config` 关闭）；你用到的搜索、网页和 MCP 服务器。会话保存在本机 `~/.hesperix`。

## 已知限制

- 没有沙箱：批准的命令以你的权限运行。
- 花费是按公开价格估算的，以厂商账单为准。
- supercode 的并行修改需要 git 仓库和 git 2.38 以上，否则改为逐个执行。

## 运行时依赖

| 包 | 用途 |
| --- | --- |
| `@vscode/ripgrep` | 提供 `rg` 程序，`grep` 和 `glob` 用它搜索，不需要你另外安装 |
| `@napi-rs/keyring`（可选） | 把 MCP 登录令牌存进系统钥匙串；装不上就存到仅本人可读的文件 |

其余库（React、Yoga、官方模型 SDK 等）已打包进 `dist`。

[MIT](LICENSE) · 第三方许可证见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)
