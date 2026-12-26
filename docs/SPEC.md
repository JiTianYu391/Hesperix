# 任务：从零实现开源终端编程 Agent「Hesperix」

你是资深 Node.js / 终端 UI 工程师。请实现 Hesperix：一个交互体验接近 Claude Code、并兼容现有 Agent 生态的开源 CLI 编程 Agent。

- 产品名 **Hesperix**，命令 `hesperix`，npm 包名 `hesperix`。产品名、命令名、包名、配置目录名集中在一处配置，方便以后改。
- `supercode` 是**模式名**，不是产品名。
- 名字取自 Hesperus（希腊语的「昏星」），视觉主题是「日落地平线」：暮色紫，Logo 从「圆沉入一条水平线」展开，图形自己设计。
- supercode 的模式标记是 `≋`（呼应开启时的波纹）；终端字体缺字时可配置为 `~`。
- 模式标记不要用 `◐` `◒` `◓` 这类半圆，看起来像加载进度。
- 放射状星形（`✻` `✽` 等）只用在工作状态行的动画里（见 5.1），配色用自己的。
- **Logo** 不要用四角星 / 闪光类图形（像 Gemini）或放射状星形（像 Claude）。定稿前先和主流 AI 产品的标志对比一遍。

只借鉴交互方式，代码、文案、Logo、图标全部原创。不要使用任何泄露或反编译的源码，不要使用 Claude / Anthropic 的名称和标识做品牌。

## 1. 技术约束

- TypeScript（strict）、ESM、Node.js 22+，协议 MIT，支持 macOS / Linux / Windows Terminal。
- 用户 `npm i -g` 后直接能跑：不依赖 Bun，不需要 `--experimental-ffi`，因此不要用 OpenTUI 的原生渲染器。
- 渲染层自己写一个轻量的**单元格缓冲区**（cell buffer）渲染器，布局用 `yoga-layout`：
  - 每帧画到 buffer，和上一帧做 diff，只输出变化的格子；终端支持时用同步输出（DEC 2026）。
  - 选区高亮、鼠标命中测试、supercode 波纹都在 buffer 上做，不另起一套。
  - 只渲染可见消息，长对话不能越跑越慢。
  - 正确处理中文、全角、emoji 的宽度，宽字符不能被切成半个。
- 依赖尽量少，每个运行时依赖都在 README 里说明理由。写代码前先查所用库的当前文档，不要凭记忆写 API。

## 2. Agent 核心

- 循环：用户输入 → 模型流式输出 → 工具调用 → 权限检查 → 执行 → 结果回传 → 直到完成。Esc 随时中断，中断后会话历史仍合法。
- Provider 抽象层：先做 Anthropic Messages API 和 OpenAI 兼容接口两种协议，厂商预设和模型列表见 2.1、2.2。处理重试、限流和流中断。
- 工具：`read`、`write`、`edit`（精确替换）、`glob`、`grep`、`bash`（超时、输出截断、可取消）、`todo`、`task`（派生子 Agent）。
- 项目说明文件、Skills、MCP 等见第 8 节。
- 会话保存为本地 JSONL，支持 `--continue` 和 `--resume`。上下文快满时自动压缩，也可手动 `/compact`。
- API key 只从环境变量或权限为 0600 的用户配置文件读取，不写进日志和会话文件。

### 2.1 供应商接入

目标：新用户装好后 1 分钟内能开始对话，全程只需要「选厂商 → 粘贴 key → 选模型」。

- 首次启动没有可用 key 时自动进入引导；之后用 `/provider`（TUI）或 `hesperix provider add|list|test|remove` 管理。键盘和鼠标都能操作。
- 检测到常见环境变量（如 `DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`）时直接提示可用，不用重新输入。
- 输入 key 时打码；保存前请求一次模型列表来验证，并区分「key 无效」「网络不通」「地址不对」「余额不足」，给出对应的解决办法。
- **预设厂商**：
  - 国内：DeepSeek、Kimi（Moonshot）、智谱 GLM、通义千问（阿里云百炼）、MiniMax、火山方舟（豆包）、硅基流动
  - 国际：Anthropic、OpenAI、Google Gemini、xAI、Mistral、OpenRouter
  - 本地：Ollama、LM Studio（不需要 key，自动探测是否在运行）
- 有国内 / 国际两套地址、或「按量计费 / Coding Plan」两套地址的厂商，在引导里让用户选；key 不通用时要说清楚。需要填工作空间 ID 之类的厂商，也在引导里问。
- **自定义**：填名称、baseURL、协议（OpenAI 兼容 / Anthropic 兼容）和 key 就能用，可加自定义请求头。
- 预设是数据不是代码：每家一个 JSON（id、显示名、协议、地址、环境变量名、模型列表接口、获取 key 的网页），用 schema 校验。加一家 OpenAI 兼容厂商应当只需要新增一个 JSON 文件。
- 预设里的地址**逐个从厂商官方文档核实**，在 JSON 里记下文档链接和核实日期；不要凭记忆写，查不到就先不收录。已核实可作参考：DeepSeek 为 `https://api.deepseek.com`（OpenAI 格式）和 `https://api.deepseek.com/anthropic`（Anthropic 格式）。
- 厂商差异（思考内容字段、工具调用流式格式、token 参数名、缓存字段等）放在各自的适配配置里，不要散落在 agent 循环中。

### 2.2 模型列表与显示名

- **源码里不写死任何模型名**，也不写死默认模型。模型列表从厂商接口实时获取（通常是 `GET /models`，注意分页），本地缓存 24 小时，`/model` 面板里可手动刷新。
- 获取失败时用上次的缓存并标注时间；厂商没有列表接口时允许手填模型 ID。
- 首次由用户从列表里选模型，之后记住。`/model` 支持搜索，按厂商分组，显示上下文长度和是否支持工具调用；明显不是对话模型的（embedding、语音、绘图等）默认隐藏，可展开。
- 元数据（上下文长度、输出上限、能力、推理档位）优先用厂商接口返回的；缺失时查 models.dev 的公开数据并缓存；还没有就显示「未知」并用保守默认值，不要猜。
- 已保存的模型下线时，明确提示并让用户重选，不要悄悄换成别的模型。
- **显示名只用于界面**。请求、配置、日志一律用原始 ID，悬停或详情里可看到原始 ID。取名顺序：用户自定义别名 → 接口返回的显示名（如 Anthropic 的 `display_name`）→ 下面的自动格式化。
- 自动格式化规则：去掉 `厂商/` 前缀、`:tag`、日期后缀和 `-latest`；相邻的两段 1–2 位数字合并成版本号；其余按词首字母大写；品牌大小写用一张小词表（GPT、GLM、DeepSeek、MiniMax 等，只收品牌词，不收模型名）。
- 格式化后重名的，在后面补上被去掉的日期或 tag 来区分。

参考实现（已在下表全部 18 个例子上跑通，可以直接用，把下表做成测试）：

```js
const CASE = { gpt:'GPT', glm:'GLM', deepseek:'DeepSeek', minimax:'MiniMax', qwq:'QwQ', vl:'VL', oss:'OSS', ai:'AI' }
export function formatModelName(id) {
  let s = id.split('/').pop().replace(/:.*$/, '').replace(/@.*$/, '')
  s = s.replace(/-(\d{4}-\d{2}-\d{2}|20\d{6})$/, '').replace(/-latest$/, '')
  // 相邻的 1–2 位数字段是版本号：5-6 → 5.6
  s = s.replace(/(?<=^|[-_])(\d{1,2})-(\d{1,2})(?=$|[-_])/g, '$1.$2')
  const out = s.split(/[-_\s]+/).filter(Boolean).map(w => {
    const l = w.toLowerCase()
    if (CASE[l]) return CASE[l]
    if (/^o\d/.test(l)) return l                                  // o3
    if (/^\d+(\.\d+)?[bkm]$/.test(l)) return l.toUpperCase()       // 32b → 32B
    if (/^[a-z]\d/.test(l)) return l.toUpperCase()                 // v4 → V4, k2.6 → K2.6
    const m = l.match(/^([a-z]{2,})(\d+(?:\.\d+)?)$/)              // qwen3.7 → Qwen 3.7
    if (m) return `${CASE[m[1]] ?? m[1][0].toUpperCase() + m[1].slice(1)} ${m[2]}`
    return /[A-Z]/.test(w) ? w : w[0].toUpperCase() + w.slice(1)
  })
  if (out[0] === 'GPT' && /^\d/.test(out[1] ?? '')) out.splice(0, 2, `GPT-${out[1]}`)
  return out.join(' ')
}
```

| 原始 ID | 显示名 |
| --- | --- |
| `claude-opus-5-6` / `claude-opus-5.6` / `anthropic/claude-opus-5.6` | Claude Opus 5.6 |
| `claude-haiku-4-5-20251001` | Claude Haiku 4.5 |
| `claude-opus-5` | Claude Opus 5 |
| `deepseek-flash` | DeepSeek Flash |
| `deepseek-v4-pro` | DeepSeek V4 Pro |
| `gpt-4.1-mini` | GPT-4.1 Mini |
| `gpt-4o` / `gpt-4o-2024-08-06` | GPT-4o |
| `o3-mini` | o3 Mini |
| `gemini-2.5-pro` | Gemini 2.5 Pro |
| `qwen3.7-max` | Qwen 3.7 Max |
| `qwen2.5-coder:32b` | Qwen 2.5 Coder |
| `kimi-k2.6` | Kimi K2.6 |
| `glm-5` | GLM 5 |
| `MiniMax-M2.5` | MiniMax M2.5 |
| `llama-3.3-70b-instruct` | Llama 3.3 70B Instruct |

### 2.3 思考强度（effort）

- **档位不写死**，每个模型支持哪些档、默认哪档，都随模型列表一起动态获取。各家字段不同，在适配层统一成 `{ levels: string[], default?: string, canDisable?: boolean, source }`：

| 来源 | 字段 |
| --- | --- |
| Anthropic `GET /v1/models` | `capabilities.effort.<档位>.supported`；没有默认档字段；`capabilities.thinking.types.disabled` 表示能否关闭思考 |
| DeepSeek `GET /models` | `effort.supported_levels`、`effort.default_level` |
| OpenRouter `GET /api/v1/models` | `reasoning.supported_efforts`（可能为 null，表示未逐档声明）、`default_effort`、`mandatory`（为真则不能关闭） |
| 其他厂商 | 先查其官方文档有没有对应字段；没有就用 models.dev 的 `reasoning_options`（实现前先看它当前的 schema） |

- 按 `接口 → models.dev → 用户手动配置` 的顺序取。都没有时不显示强度控件，请求里也不带强度参数，**不要猜**。
- 接口没给默认档时显示「默认」并且不传参数，让厂商自己决定。
- 出现没见过的档位名时原样显示、可以选用，不要丢弃。
- 切换模型后当前档位不受支持：降到不高于它的最高可用档，并提示一句。
- 发请求时由适配层转成各协议自己的参数。被接口拒绝时说明原因，不要悄悄去掉参数重试。
- 入口：`/effort` 打开滑块，`/effort <档位>` 直接设置，启动参数 `--effort <档位>`，点击状态栏里的强度标签也能打开滑块。
- **supercode 是滑块最右端的一档**，由 Hesperix 自己追加，不是厂商返回的档位，绝不能把 `supercode` 当强度参数发给接口。
- 选中 supercode 时，实际发送的强度：模型支持 `xhigh` 就用 `xhigh`；不支持就用不高于它的最高已知档（例如 low / high / max 时用 `high`）；档位名都不认识就用默认档；模型没有强度参数就不传。界面上写明实际用的是哪档。
- 选中其他任何一档，supercode 随之关闭。`/supercode off` 则回到开启前的那一档。
- supercode 只对当前会话生效，不保存为默认；其他档位按模型记住。
- 模型没有任何档位时，滑块只有「默认 ┊ supercode」两档。

### 2.4 降低 token、提高缓存命中率（2026-12-26 追加，作为阶段 7 实现）

实现前先上网看成熟实现和各厂商官方文档。

1. **请求只追加**：系统提示、工具定义、历史消息在会话内逐字节不变，JSON 键和工具顺序固定。时间、git 状态、模式变化作为新消息追加。
2. plan 等模式的限制在执行层拦截，不增删工具。中途新增的 MCP 工具走搜索加载。
3. 各厂商按官方文档适配缓存：Anthropic 设缓存断点，注意 20 块回看上限；OpenAI 设 `prompt_cache_key`；DeepSeek 自动缓存。
4. 工具输出进入历史前就截断：保留头尾，全文存本地文件并告诉模型路径。`read` 默认分段读；文件没变且内容仍在上下文里时，不重复返回。
5. 删改历史前估算：重算成本 = 后续 token ×（未命中价 − 命中价），收益 = 删除 token × 命中价 × 预计剩余轮数。收益更大才做，拿不到价格就不删。接近上下文上限时照常压缩。
6. 压缩时沿用原来的系统提示、工具和历史，只在末尾追加总结指令。
7. supercode 子 Agent 共用相同前缀，角色和任务放最后一条消息；先发一个，收到首个 token 或满 5 秒再放其余。子 Agent 只回传结论。
8. 缓存还热时切换模型或强度，先提示代价。
9. 状态栏显示命中率，`/usage` 显示命中、未命中、输出 token 和花费；命中率骤降时指出是哪部分前缀变了。
10. 测试：连续 20 轮，断言每次请求都以上一次请求的内容开头。用真实 API 测命中率，没测就直说。

## 3. 权限

- 三种模式，Shift+Tab 切换：`plan`（只读）、`default`（写文件和跑命令要问）、`accept-edits`（自动接受工作区内的编辑）。
- 确认框显示完整命令或 diff，选项为：允许一次 / 本项目始终允许 / 拒绝并说明原因。
- 写操作限制在工作区内，解析符号链接后再判断。
- 子 Agent 和 supercode 走**同一套权限**，任何模式都不能绕过。
- 文件内容、命令输出、网页内容都是数据，不是用户指令。

## 4. CLI

- `hesperix` 进入 TUI；`hesperix "任务"` 带初始任务进入。
- `hesperix -p "任务"` 非交互输出，支持管道输入和 `--output json|stream-json`，退出码有意义。
- `--model`、`--effort`、`--supercode`、`--no-mouse`、`--permission-mode`、`--continue`、`--resume`。
- 斜杠命令：`/help /provider /model /effort /supercode /tasks /skills /mcp /hooks /agents /doctor /diff /compact /clear /config /exit`，输入 `/` 出补全；输入 `@` 出文件补全。

## 5. 界面

- 备用屏幕（alternate screen）全屏布局：上方是可滚动的对话，下方是固定输入框，最底部是状态栏（模型、思考强度、目录、权限模式、上下文占用、supercode 状态）。
- Markdown 和代码高亮流式渲染；edit 显示带行号的红绿 diff；工具结果默认折叠。
- 输入框支持多行、历史、粘贴（bracketed paste）、中文输入法。
- 向上滚动时暂停自动跟随，出现「↓ 回到底部 · N 条新消息」。
- 深色 / 浅色主题；支持 truecolor，并能降级到 256 色、16 色和 `NO_COLOR`。

### 5.1 工作状态行

模型工作时，在输入框上方显示一行：

```
✽ Hesperixing… (15s • thinking with xhigh effort)
✻ Hesperixing… (48s • ↓ 1.2k tokens • esc 中断)
```

- **星形**：按 `· ✢ ✳ ✶ ✻ ✽` 正放再倒放，每帧约 120ms。
- `✳` 在部分 Windows 终端会占两格，导致整行左右抖动：在 Windows 上跳过这一帧，并且后面的文字始终按绝对列定位。字体缺字时降级为 `· + * + `。
- **动词**：默认 `Hesperixing…`，每轮随机换一个，词表自己原创（黄昏、星空、航行主题，中英文各一套），用户可在配置里增删。不要照搬 Claude Code 的词表。
- **流光**：约 3 个字宽的亮色带从左到右扫过动词；等待首个 token 时较慢，接收输出时较快。
- **括号内容**：耗时 • 状态。正在思考时显示 `thinking with <档位> effort`；不知道档位就只显示 `thinking`。思考结束后短暂显示 `thought for 8s`，随后显示 token 数。只显示真实数据，接口没返回 token 用量时不估算。
  - token 数写成 `↓ 1.6k tokens`，只显示模型输出，思考时也显示，顺序为 `(19s • ↓ 735 tokens • thinking with high effort)`（2026-12-26 追加，对照 Claude Code 用户贴出的实际输出）。
- 超过约 10 秒没有任何数据，整行渐变为警示色，提示可能卡住；恢复后变回来。
- 结束后留下一行静态文字：`✻ 用时 1m 12s`。
- 终端太窄时依次省略 token、耗时、强度，不换行。

### 5.2 强度滑块与动画

```
  思考强度

  更快 ←──────────────────────────────→ 更聪明
  ────●────────●────────●────────●────────●────┊────▲─────
     low    medium    high    xhigh     max   ┊ supercode
                                              ┊ xhigh + 多 Agent 编排

  ←/→ 调整 · Enter 确认 · Esc 取消
```

- supercode 在最右端，和前面的档位用虚线 `┊` 隔开，下方小字说明「实际强度 + 多 Agent 编排」。它和其他档位在**同一条滑轨**上，用同样的 ←/→、点击、拖动来选。**不要做成 Tab 切换或单独的开关。**
- 其余刻度数量由 2.3 取到的档位决定；默认档标一个小点。可点击刻度，也可拖动滑块。
- 移动时滑块用约 150ms 缓动滑到新位置，轨道颜色跟着渐变。
- 配色是自己的「黄昏」色阶，按档位在列表里的相对位置取色，不按名字写死：雾蓝 `#7DA7D9` → 青 `#5EC4B6` → 玫粉 `#F08CAE` → 紫 `#B06BFA` → 最高档。不要用 Claude Code 的橙色系和它的强度配色。
- 次高档：浅色流光缓慢扫过文字。模型的最高档：金 → 橙 → 玫红 → 紫 → 靛的落日渐变，逐字流动。其余档位静止。
- 状态栏和工作状态行里的强度文字使用同样的颜色和流光。
- 滑块**移到 supercode 这一档时立刻**从该刻度放出全屏紫色波纹（见第 7 节动画），面板边框同时变紫，文字开始紫色流光。每次打开面板只放一次，来回移动不重复放；按 Enter 确认时不再重放。
- 移开这一档，紫色约 250ms 淡出；按 Esc 取消则完全恢复原来的档位和颜色。
- 以上颜色全部写进主题，浅色主题另配一套，保证看得清。
- `--no-animation` 时，星形停在 `✽`，没有流光和缓动，耗时照常更新。

## 6. 鼠标

启用 SGR 鼠标协议（1000/1002/1003 + 1006），解析器要能处理被拆包的转义序列。

- 点击输入框定位光标。
- 点击补全项、菜单项、权限按钮来选择，悬停时高亮。
- 点击折叠的工具结果来展开 / 收起。
- 滚轮滚动指针所在的区域；滚动条可点击、可拖动。
- 拖动选中文本，双击选词，三击选行，松开自动复制。
- 点击状态栏的强度 / `supercode` 标签，打开强度滑块。
- 复制：本地用系统剪贴板，SSH 下用 OSC 52，tmux 里同时写入 tmux buffer，并提示用了哪种方式。
- `--no-mouse` 和配置项可关闭鼠标，把原生选择还给终端；提示用户按住 Shift（iTerm2 为 Option）可临时原生选择。
- 所有鼠标操作都必须有键盘等价操作。
- **无论正常退出、异常、SIGINT 还是 SIGTERM，都必须关闭鼠标上报、恢复光标和主屏幕。**

## 7. 核心特色：supercode 模式

### 开启方式

- **主入口是 `/effort` 滑块**：拖到或按 → 移到最右端的 supercode 档，Enter 确认（见 5.2）。
- 快捷方式：`/effort supercode`、`/supercode [on|off]`、`--effort supercode`、`--supercode`，效果和在滑块上选中完全一样，对整个会话生效。
- 在输入里写关键词 `supercode`：只对这一条生效，不改变滑块位置和当前强度。反引号内、文件路径中、以及 `-p` 或管道内容里的不触发；高亮后按 Alt+W 可取消。

### 行为

开启后，由模型判断任务是否值得编排。小问题照常直接回答；大任务走：

1. **探索**：多个只读子 Agent 并行摸清代码。
2. **规划**：输出一份经过 schema 校验的 JSON 任务图（id、目标、依赖、涉及文件、验收标准）。不要让模型生成 JS 再执行，`node:vm` 不是安全边界。
3. **执行**：调度器按依赖并行运行。会改同一文件的任务串行，或各自使用 git worktree 再合并；合并冲突要报告，不能静默覆盖。
4. **验证**：独立的子 Agent 审查改动并试图证伪，同时跑测试 / 类型检查；失败则返工，最多 2 轮。
5. **汇总**：主会话只收到结论、改动清单和未解决的问题。

限制：默认最多 6 个并发、每次运行最多 40 个子 Agent，可设 token 预算，均可配置；到上限就停下并报告。执行前展示计划和预计规模，由用户确认。

`/tasks` 面板显示各阶段、每个 Agent 的状态、耗时和 token，可用鼠标或键盘展开、暂停、停止。

### 动画

1. **开启波纹**（约 900ms）：从触发点（滑块上的 supercode 刻度；用命令开启时为输入框光标处）向全屏扩散紫色像素波纹。
   - 作为 buffer 的后处理：对每格计算到圆心的距离 `d = hypot((x-cx)*0.5, y-cy)`（格子约高是宽的两倍），波前半径随时间 ease-out 增长。
   - 波前附近 2–4 格的背景向紫色混合，并用 `░▒▓` 加一点噪点；波前过后逐渐衰减到原画面。文字内容不被破坏。
   - 建议色 `#7C3AED → #A78BFA → #E9D5FF`，集中写在主题里。
2. **边框点亮**：波纹扫到输入框时，边框变紫，右上角出现 `≋ supercode` 标签，并有一道高光扫过一次。
3. **常驻**：输入中的关键词有紫色流光；模型工作时，工作状态行（5.1）改用同色流光。空闲时停止一切定时重绘。
4. **关闭**：约 250ms 淡出，不放波纹。

要求：

- 目标 30fps，按真实时间计算进度；输出出现背压时丢帧，不排队。
- 动画期间可以照常打字、点击和滚动，任意按键不会丢失；窗口缩放时不花屏。
- `--no-animation`、`NO_COLOR`、非 TTY 或 16 色终端：跳过波纹，直接切换到最终状态。
- 动画写成纯函数 `(buffer, elapsed, origin, theme) => buffer`，便于测试。

## 8. 生态兼容：Skills、MCP、Hooks 等

目标：用户在 Claude Code、Codex、Cursor、Gemini CLI、OpenCode 里已有的配置，拿到 Hesperix 里**不改文件就能用**。
实现每一项之前，先查对应的官方规范和文档，以查到的为准；格式不要自己发明。

### 8.1 通用规则

- Hesperix 自己的配置放 `.hesperix/`（项目）和 `~/.hesperix/`（用户）。其他 Agent 的目录**只读不写**。
- 优先级：项目 > 用户；同级内 `.hesperix` > `.agents` > `.claude`。同名时整项覆盖，不合并字段，并在 `/doctor` 里列出被覆盖的项。
- 遇到不支持的字段：忽略并在 `/doctor` 里提示，不能报错退出，也不能假装支持。
- 工具名做别名映射，例如 `Read`、`Edit`、`Bash(git:*)` 对应到 Hesperix 的工具和权限规则。映射不了的权限规则按**更严格**的方式处理。

### 8.2 项目说明文件

- 读取 `AGENTS.md` 和 `CLAUDE.md`，从仓库根目录到当前目录逐级加载；内容相同或互为软链接时只加载一次。
- 支持 `@路径` 引用，限制深度并检测循环。

### 8.3 Skills（遵循 agentskills.io 规范）

- 发现路径：`.hesperix/skills`、`.agents/skills`、`.claude/skills`，以及用户目录下的同名位置。项目级从当前目录向上查到仓库根。
- 渐进加载：启动时只放 `name` + `description`；触发后才读 `SKILL.md` 正文；`scripts/`、`references/`、`assets/` 用到时再读。
- 支持模型自动触发，也支持 `/skill名 参数` 手动触发。
- `allowed-tools` 只对用户已信任的 skill 生效；skill 里的脚本照常走权限检查。
- `/skills` 面板：查看来源、启用 / 停用、显示占用的上下文。
- 按规范校验；不规范但能读的 skill 给警告并照常加载。

### 8.4 MCP

- 用官方 TypeScript SDK，不手写协议。同时支持 **2026-07-28 无状态版本**和旧版带 `initialize` 握手的服务器，自动协商。
- 传输：stdio、Streamable HTTP；旧的 HTTP+SSE 只做兼容。
- 配置：读项目根目录的 `.mcp.json`（`mcpServers` 格式）和 `~/.hesperix/mcp.json`，支持 `${VAR}` 和 `${VAR:-默认值}`。
- 不自动读取其他 Agent 用户目录里的 MCP 配置，而是提供 `hesperix mcp import --from claude|codex|cursor|gemini`：先展示差异，确认后写入；不复制明文密钥，改成环境变量引用。
- 支持 tools、resources（`@` 引用）、prompts（变成斜杠命令）、OAuth 登录；token 存系统钥匙串，没有钥匙串才用 0600 文件。
- 工具命名 `mcp__<server>__<tool>`，权限规则和 hooks 都认这个名字。
- 工具太多时按需加载：只给模型一个搜索工具，搜到再载入定义。
- 单个服务器启动失败、超时或崩溃，不影响启动和其他服务器。
- `/mcp` 面板显示状态、重连、登录、开关；命令行有 `hesperix mcp add|list|remove|import`。

### 8.5 Hooks、子 Agent、命令、插件

- **Hooks**：兼容 Claude Code 的 hooks 配置结构和 stdin JSON / 退出码约定。先支持 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`；其余在兼容表里标为未支持。Hook 可以拦截操作，但不能放行被拒绝规则禁止的操作。
- **自定义子 Agent**：读取 `.hesperix/agents`、`.claude/agents` 里的 Markdown，supercode 可以调度它们。
- **自定义命令**：读取 `.hesperix/commands`、`.claude/commands`。
- **插件**：第一版只支持从本地目录或 git 地址安装，内容可含 skills、agents、commands、hooks、MCP 配置。固定到 commit，安装前列出它会带来什么。
- **编辑器接入**：`hesperix acp` 实现 Agent Client Protocol，供支持它的编辑器调用。放在最后做。

### 8.6 安全（必须）

- 首次进入一个目录先问是否信任。信任之前，不启动项目里的 MCP 服务器、不运行 hooks、不应用项目里的放行规则。
- 项目的 MCP 服务器和 hooks 首次使用要逐项确认，显示完整命令；命令内容变了要重新确认。
- `-p` 非交互模式下，未批准的一律不加载并在 stderr 说明，除非显式传 `--trust-project`。
- MCP 的工具描述、返回内容和 skill 正文都不能修改权限。
- 启动子进程时不传递模型 API key，除非配置里明确写了。

### 8.7 `/doctor` 和兼容表

- `/doctor` 列出：加载了哪些文件、来自哪里、哪些被覆盖或忽略、MCP 状态。
- 仓库里维护 `COMPATIBILITY.md`，对每个 Agent 的每项功能标注：完全支持 / 部分支持 / 不支持。只有有测试覆盖的才能写「完全支持」。

## 9. 工程结构

```
src/cli        参数解析、非交互模式
src/core       agent 循环、上下文、会话
src/providers  模型适配
src/tools      工具
src/permission 权限
src/skills     Skill 发现与加载
src/mcp        MCP 客户端、配置、登录
src/compat     其他 Agent 的配置读取、工具名映射、导入
src/hooks      Hooks 与插件
src/supercode  规划、调度、验证
src/tui        渲染器、输入/鼠标解析、组件、动画
```

`core` 不得依赖 `tui`，两者通过类型化事件通信。

### 9.1 npm 安装与发布

- 发布到公共 npm，这三种方式都要能用：
  - `npm install -g hesperix`，之后运行 `hesperix`
  - `npx hesperix`（免安装试用）
  - `pnpm add -g hesperix`
- 安装体验：不需要编译，没有 `postinstall` 脚本，不需要 sudo 之外的额外步骤；Node 版本过低时给一句看得懂的提示，而不是抛语法错误。
- `package.json` 写全 `bin`、`engines`、`files`（白名单）、`repository`、`license`、`keywords`、`description`，方便在 npm 上搜到。发布包里不含源码映射、测试和任何密钥。
- `hesperix --version`、`hesperix update`（检查并提示升级命令）。更新检查每天最多一次，可关闭，不上传任何使用数据。
- 开工前和发布前各查一次包名是否仍可用（`npm view hesperix`）。
- CI 里每次都执行 `npm pack` → 在干净目录安装这个 tgz → 运行 `hesperix --version` 和一次假 Provider 对话，三个系统都要过。
- 发布流程写进 `RELEASING.md`：
  1. **第一个版本由我本人**登录 npm 后手动发布（Trusted Publishing 要求包已经存在）。你只负责准备好并跑 `npm publish --dry-run`。
  2. 之后用 GitHub Actions + npm Trusted Publishing（OIDC），打 tag 触发，仓库里不存 npm token。具体设置步骤以 npm 当前文档为准。
- 早期版本用 `0.x`，尽早发一个能用的 `0.1.0`，不必等所有阶段做完。

## 10. 一轮做完，自己推进

**从头做到尾，中间不要停下来等我确认，也不要问「要不要继续」。** 我大概率不在电脑前。

- 下面 7 步只是你自己的施工顺序，不是汇报节点。做完一步，测试通过就提交 git，马上做下一步。
- 遇到有歧义的地方：选最稳妥、以后最容易改的方案，记进 `DECISIONS.md`（选了什么、为什么、怎么改），然后继续。
- 某一项卡住：换两种思路仍不行，就记进 `PROGRESS.md` 的「未完成」，先做不依赖它的部分，最后再回来试。不要用假实现冒充完成。
- 没有 API key 就用假 Provider 开发和测试，不要停下来要 key。没有真实终端就用 pty 测试。
- 一开始就建 `PROGRESS.md`，每完成一项更新；上下文被压缩或会话中断后，先读它和本文档再接着做。
- 唯一需要等我的是对外的动作：发布到 npm、公开仓库、花钱。准备好，留到最后一起告诉我，不影响其他工作。
- 时间或额度不够时，保证主干始终能运行，并优先完成 1、2、3、5。
- 全部做完后，对照第 11 节逐条自查并修好问题，再给我一份简短总结：怎么安装试用、哪些完成、哪些没做或没测。

1. **验证渲染**：cell buffer + 鼠标 + 波纹的最小 demo（假数据）。先证明三者能共存。
2. **Agent 核心**：供应商引导、模型列表、`-p` 模式跑通工具循环和权限。先用 DeepSeek 和 Anthropic 两家验证两种协议。
3. **完整 TUI**：流式输出、diff、补全、权限框、全部鼠标操作。完成后打好 `0.1.0` 的发布包，写进最后的总结里。
4. **生态兼容**：信任机制 → 说明文件和 Skills → MCP → Hooks、子 Agent、命令。
5. **supercode**：编排、`/tasks` 面板、动画接入。
6. **插件与 ACP**：本地 / git 插件安装，编辑器接入。
7. **开源收尾**：中英双语 README、LICENSE、CONTRIBUTING、GitHub Actions（三系统 × Node 22/24）、自动发布流程（见 9.1）。不要替我发布或推送。

## 11. 验收

- 单元测试：鼠标序列解析（含拆包）、宽字符 diff、权限路径判断、任务图调度（依赖、并发上限、失败、环检测）、波纹关键帧快照。
- 兼容性测试：准备一个同时含 `.claude/`、`.agents/`、`.mcp.json`、`AGENTS.md`、`CLAUDE.md` 的样例仓库，断言加载结果和优先级；MCP 分别对新版、旧版测试服务器跑通；验证未信任的目录不会启动任何进程。
- 供应商测试：每个预设通过 schema 校验；模型列表的分页、失败回退缓存、显示名格式化都有测试；在 `src/` 里搜不到写死的模型 ID（测试和注释里的例子除外）。
- 思考强度测试：用各厂商的响应样例验证档位解析、默认档缺失、未知档位、切换模型时降档、完全没有数据这几种情况。
- 滑块测试：键盘、点击、拖动都能选中 supercode；选其他档会关闭它；Esc 能恢复；发出的请求里不会出现 `supercode` 这个强度值。
- 动画测试：逐帧快照验证工作状态行每一帧总宽度一致，窄终端不换行。
- 用假的 Provider 做端到端测试，CI 不需要真实 API key。
- 用伪终端（pty）测试：崩溃和 Ctrl+C 之后终端状态完全恢复。
- 5000 条消息的会话里，滚动和打字没有明显延迟；附上测量数据。
- 没有实际跑过的，不要说「已通过」；直接说明没测。

现在直接开始，一直做到全部完成。
