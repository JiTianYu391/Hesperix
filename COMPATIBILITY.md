# 兼容表 · Compatibility

Hesperix 直接读取其他 Agent 的配置文件，**只读不写**。下表说明每一项支持到什么程度。

- ✅ 完全支持：列出的行为都有自动测试覆盖
- 🟡 部分支持：能用，但有「限制」一列里的差别
- ❌ 不支持

遇到不支持的字段会忽略，并在 `/doctor` 里列出。规范以 2026-12 查到的官方文档为准。测试在 `test/unit/ecosystem.test.ts`、`test/unit/mcp.test.ts`、`test/unit/plugins.test.ts`、`test/e2e/`。

## Claude Code

| 功能 | 状态 | 限制 |
| --- | --- | --- |
| `CLAUDE.md`、`.claude/CLAUDE.md`、`CLAUDE.local.md`、`~/.claude/CLAUDE.md` | 🟡 | 从仓库根到当前目录逐级加载，支持 `@路径`（最多 4 层，查循环）。项目文件不能引用项目外的文件；下级子目录里的说明不会在读到该目录时再加载；`.claude/rules` 不支持 |
| Skills（`.claude/skills`） | 🟡 | `name`、`description`、`allowed-tools`、`disable-model-invocation`、`user-invocable`、`argument-hint`、`arguments`、`when_to_use`、`$ARGUMENTS`、`$N`（从 0 起）、内嵌命令。`context: fork`、`model`、`effort`、`hooks`、`paths` 忽略 |
| 自定义命令（`.claude/commands`） | 🟡 | 子目录写作 `/目录:名称`。`model` 忽略 |
| 子 Agent（`.claude/agents`） | 🟡 | `tools`、`disallowedTools`、`maxTurns`、`skills`、`effort`、正文。`model` 只认 `供应商/模型`，`sonnet` 这类别名改用当前模型；`permissionMode` 只接受 `plan`、`default`，会放宽权限的值忽略 |
| Hooks | 🟡 | 事件：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`，仅 `type: command`。其余事件（`Notification`、`SubagentStop`、`PreCompact`、`SessionEnd` 等）不运行。`updatedToolOutput` 忽略。hook 不能放行拒绝规则禁止的操作 |
| 权限规则（`settings.json` 的 `permissions`） | 🟡 | `allow`、`ask`、`deny`。`defaultMode`、`additionalDirectories` 忽略。看不懂的放行规则不生效，看不懂的拒绝规则按更严格处理 |
| `.mcp.json` | ✅ | stdio、http、sse，`${VAR}`、`${VAR:-默认}`、`headers`、`env` |
| 用户级 MCP（`~/.claude.json`） | 🟡 | 不自动读取，用 `hesperix mcp import --from claude` 导入 |
| 插件 | 🟡 | 从本地目录或 git 安装（`hesperix plugin install`），固定到 commit。支持 skills、commands、agents、hooks、MCP 服务器和 `.claude-plugin/marketplace.json` 里同仓库的插件（`--plugin`）。不支持 LSP、output styles、workflows、themes、monitors、`bin/`、`userConfig`、依赖、npm 等其他来源、自动更新 |

## Codex

| 功能 | 状态 | 限制 |
| --- | --- | --- |
| `AGENTS.md` | 🟡 | 逐级加载。`AGENTS.override.md` 和 `~/.codex/AGENTS.md` 不读 |
| Skills（`.agents/skills`、`~/.agents/skills`） | 🟡 | 同上面的 Skills；`agents/openai.yaml` 忽略 |
| MCP（`~/.codex/config.toml`） | 🟡 | `mcp import --from codex` 导入。工具级启用 / 停用列表不导入 |
| 其余 `config.toml`、规则、profile | ❌ | |

## Cursor

| 功能 | 状态 | 限制 |
| --- | --- | --- |
| `AGENTS.md` | 🟡 | 同上 |
| Skills（`.agents/skills`、`.claude/skills`） | 🟡 | `.cursor/skills` 不读 |
| MCP（`~/.cursor/mcp.json`） | 🟡 | `mcp import --from cursor` 导入，`${env:X}` 转成 `${X}`；项目里的 `.cursor/mcp.json` 不读 |
| `.cursor/rules`、`.cursorrules` | ❌ | |

## Gemini CLI

| 功能 | 状态 | 限制 |
| --- | --- | --- |
| `AGENTS.md` | 🟡 | 同上 |
| `GEMINI.md`、TOML 命令、扩展 | ❌ | |
| Skills（`.agents/skills`） | 🟡 | `.gemini/skills` 不读 |
| MCP（`~/.gemini/settings.json`） | 🟡 | `mcp import --from gemini` 导入，`$X` 转成 `${X}` |

## OpenCode

| 功能 | 状态 | 限制 |
| --- | --- | --- |
| `AGENTS.md` | 🟡 | 同上 |
| Skills（`.agents/skills`、`.claude/skills`） | 🟡 | `.opencode/skills` 不读 |
| `opencode.json`、`.opencode/` 里的 agent、命令、插件 | ❌ | |

## 协议

| 协议 | 状态 | 限制 |
| --- | --- | --- |
| Agent Skills（agentskills.io） | 🟡 | 发现、渐进加载、校验、`allowed-tools`。`compatibility`、`metadata` 只校验不使用 |
| MCP 2026-07-28（无状态） | 🟡 | tools、prompts、resources，stdio 与 HTTP 均对测试服务器跑通。不支持 sampling、elicitation、tasks |
| MCP 旧版（带 `initialize`） | 🟡 | 同上，自动协商。HTTP+SSE 已接入但没有测试覆盖 |
| MCP OAuth | 🟡 | 发现、动态注册、PKCE、刷新、手动粘贴回调地址；只对测试服务器跑通，没有连过真实服务 |
| Agent Client Protocol | ❌ | 计划中 |

## 优先级

项目 > 用户；同级内 `.hesperix` > `.agents` > `.claude`；离当前目录近的优先。同名时整项覆盖，不合并字段。

## Agent Client Protocol（`hesperix acp`）

| 功能 | 状态 | 限制 |
| --- | --- | --- |
| 协议 v1：新建、加载、恢复、列出、关闭会话，提示、取消 | ✅ | 用官方 SDK 的客户端端到端测试（`test/e2e/acp.test.ts`）；没有在真实编辑器里测过 |
| 工具调用、diff、计划、思考、用量、斜杠命令、权限询问 | ✅ | diff 按修改片段发送，不是整个文件 |
| 模式、模型、思考强度（含 supercode）选择 | ✅ | |
| 编辑器传入的 MCP 服务器 | ✅ | |
| 图片、嵌入的文件内容 | 🟡 | 音频不支持 |
| 编辑器的文件和终端接口（`fs/*`、`terminal/*`） | ❌ | 直接读写磁盘，看不到编辑器里未保存的内容 |
| 项目信任确认 | 🟡 | 不在编辑器里询问：未批准的项目 MCP 服务器和 hooks 不会运行，在终端里确认一次即可 |
