# <img src="https://raw.githubusercontent.com/JiTianYu391/Hesperix/main/docs/hesperix.svg" width="50" alt=""> Hesperix

Open-source terminal coding agent. Bring your own model; reuse the Agent Skills, MCP servers and hooks you already have.

[简体中文](README.zh-CN.md) · [Compatibility](COMPATIBILITY.md) · [Contributing](CONTRIBUTING.md)

> Early release 0.2.1. Claude Agent has been tested with Haiku 5.5 for local login, model discovery and tool calls. Most other provider tests use simulated servers. Please report issues.

- **Your model.** DeepSeek, Kimi, GLM, Qwen, MiniMax, Volcengine Ark, SiliconFlow, Anthropic, OpenAI, Gemini, xAI, Mistral, OpenRouter, local Ollama and LM Studio, and any endpoint that speaks the OpenAI or Anthropic protocol. Model lists come live from the vendor.
- **Your setup.** Reads `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.agents/`, `.mcp.json`, hooks, sub-agents and plugins as they are, and never writes to them.
- **supercode.** Splits a large task among several agents that work in their own git worktrees; an independent review comes before every merge.
- **Fewer tokens.** Requests only ever append, and each vendor's cache is used the way its docs describe. The status bar shows the hit rate, `/usage` the cost.
- **A real terminal interface.** Click, drag to select and copy, scroll, move sliders.

## Install

Needs Node.js 22 or newer. On Windows, [Git for Windows](https://git-scm.com/) is recommended: commands run in its bash. Without it they run in PowerShell and every one of them needs your approval.

```sh
npm install -g hesperix     # or: pnpm add -g hesperix
hesperix                    # run it in your project
```

To try it without installing: `npx hesperix`.

> To run it from source:
> ```sh
> git clone https://github.com/JiTianYu391/Hesperix.git && cd Hesperix
> npm ci && npm run build && npm link
> ```

The first start helps you choose a vendor and enter a key. An environment variable such as `DEEPSEEK_API_KEY` or `hesperix provider add` works as well. Keys are kept in `~/.hesperix/credentials.json`, readable by you only, and never written to logs or sessions.

For OpenAI, select an option in `/provider` or run one of these commands. All three can coexist.

| Command | Authentication and API |
| --- | --- |
| `hesperix provider add openai --variant api` | API key, Chat Completions (existing default) |
| `hesperix provider add openai --variant responses` | API key, Responses |
| `hesperix provider add openai --variant chatgpt` | Sign in with ChatGPT, Responses |

Use a browser on the same device for [ChatGPT authorization](https://developers.openai.com/siwc/token-sharing-open-source/sign-in). Press `c` in the login panel to copy the URL. Session credentials are stored under `~/.hesperix/chatgpt/` and refreshed automatically. Run `hesperix provider remove openai-chatgpt` to revoke the session. The local registration is retained for later sign-ins. Plan usage depends on your account. API prices are omitted for ChatGPT.

During a task, open `/usage`, `/help`, `/doctor` or `/diff` in a separate panel. Scroll with the wheel or PgUp/PgDn and close with Esc. You can change providers, models and effort while a request is in flight. Changes take effect on subsequent requests. Wait until the task finishes for `/clear`, `/resume` and `/compact`.

Run `/upgrade` to fetch the latest npm release while you work. Hesperix waits for active tasks, dialogs and drafts to clear, verifies the installation, then restarts and resumes this session. It updates the matching global npm installation in place. Source, npx and local installs restart from a separate copy in `~/.hesperix/versions/` and leave the project untouched. If already up to date, it keeps running.

`/usage` opens a compact view above the status bar. After a retry, check `/doctor` for recent failure types, HTTP status when available and elapsed time. It shows proxy variable names without their values.

For Claude Agent, run `claude auth login` locally, then `hesperix provider add claude-agent`. Check the connection with `hesperix provider test claude-agent`. The Claude CLI manages login. Hesperix handles tool calls, permissions, hooks and history.

## Use

```sh
hesperix "fix the error on the login page"   # open the interface and start
hesperix -c                                  # continue the last session
hesperix -p "explain this repository"        # no interface, print the answer
git diff | hesperix -p "review these changes" -o json
```

| Key | Does |
| --- | --- |
| `Enter` / `Shift+Enter` | send / new line (also `Alt+Enter`, `Ctrl+J`, or a trailing `\`) |
| `Esc` | interrupt |
| `Shift+Tab` | switch the permission mode |
| `Ctrl+O` | expand or collapse thoughts and tool results |
| `@` / `/` | mention a file / run a command |

Common commands: `/model`, `/effort`, `/usage`, `/tasks` (sub-agents), `/mcp`, `/skills`, `/hooks`, `/resume`, `/compact`, `/doctor` (check the configuration), `/config`. `/help` lists them all.

Drag with either mouse button to copy. Right-click to copy the selection or the word under the pointer. Hold `Shift` (`Option` in iTerm2) for the terminal's own selection. `--no-mouse` leaves the mouse alone.

### Permissions

| Mode | Changing files | Running commands |
| --- | --- | --- |
| `default` | asks | asks, except for read-only commands |
| `accept-edits` | inside the project without asking | asks |
| `plan` | not allowed | read-only commands only |
| `bypass` | inside the project without asking | runs without asking |

The red **! bypass** badge means tool confirmations and permission rules (including deny rules) are skipped. File tools still enforce workspace boundaries. Shell commands are not sandboxed. Project trust and hook vetoes remain in effect.

In other modes, configure rules with `--allow "Bash(npm test *)"`, or in `~/.hesperix/config.json`:

```json
{ "permissions": { "allow": ["Bash(npm run *)"], "deny": ["Read(.env*)"] } }
```

The first time you open a project, you are asked whether you trust it. Until then its MCP servers and hooks do not run and its allow rules do not apply; afterwards each server and hook is confirmed once.

### supercode

Switch it on with `/supercode` or by moving the effort slider all the way to the right; for a single message, write `supercode` in it. The model proposes a split, you confirm, and the agents work in parallel. Results are merged into your working directory and never committed for you. It uses many more tokens.

Limits live in `config.json`: `"supercode": { "concurrency": 6, "maxAgents": 40, "tokenBudget": 2000000 }`.

### Web search

In this order: your own search key (Tavily, Brave or Exa, set in `/config`), the current vendor's search, the free endpoint of Exa. The last one sends your queries to exa.ai; you are told the first time and can switch it off in `/config`.

### MCP, skills, plugins

```sh
hesperix mcp add docs https://example.com/mcp
hesperix mcp import --from claude     # take servers over from another agent
hesperix plugin install owner/repo    # pinned to a commit; lists everything first
```

[COMPATIBILITY.md](COMPATIBILITY.md) says how much of each format is supported (in Chinese).

### In your editor

Editors that speak the [Agent Client Protocol](https://agentclientprotocol.com) can use `hesperix acp` as an agent command. In Zed:

```json
{ "agent_servers": { "Hesperix": { "type": "custom", "command": "hesperix", "args": ["acp"] } } }
```

### Scripts and CI

`-p` cannot ask, so whatever needs confirmation is refused; allow it beforehand with `--permission-mode` and `--allow`. The project's MCP servers and hooks load only with `--trust-project`.

`-o json` prints one object with `status`, `result`, `session_id`, `usage` and, when prices are known, `cost_usd`. `-o stream-json` prints one event per line and ends with the same object.

Exit codes: `0` done, `1` error, `2` wrong usage or configuration, `3` not finished, `130` interrupted.

## Privacy

No telemetry. It connects to the model vendors you configure; to models.dev for public model data and prices, at most once a day; to npm for the update check, at most once a day (switch it off in `/config`); and to the search services, pages and MCP servers you use. Sessions stay in `~/.hesperix` on your machine.

## Known limits

- There is no sandbox: approved commands run with your rights.
- Costs are estimates from public prices. Your bill is what counts.
- Parallel changes in supercode need a git repository and git 2.38 or newer; otherwise tasks run one after the other.

## Runtime dependencies

| Package | Why |
| --- | --- |
| `@vscode/ripgrep` | brings the `rg` program that `grep` and `glob` search with, so you need not install it |
| `@napi-rs/keyring` (optional) | keeps MCP login tokens in the system keychain; without it they go to a file only you can read |

All other libraries (React, Yoga, the vendors' SDKs and so on) are bundled into `dist`.

[MIT](LICENSE) · third-party licenses in [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)
