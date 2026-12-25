# 决策记录

格式：选了什么 / 为什么 / 怎么改。

## 用户拍板的选型（2026-12-25）

| 项 | 选择 | 备注 |
| --- | --- | --- |
| 组件层 | React 19 + 自定义 reconciler | 画到自写的 cell buffer；布局用 yoga |
| 协议层 | 官方 SDK（`@anthropic-ai/sdk`、`openai`） | 按需加载，不影响启动 |
| 思考块 | 极简单行 `∴` | 可配置 折叠 / 展开 / 隐藏 |
| 联网搜索 | 自动分级 | 见 `src/tools/web-search.ts` |
| 批量编辑 | JSON `multi_edit` + `delete` | 不做 `apply_patch` |
| 代码高亮 | highlight.js | 同步、快，适合流式 |
| 打包 | esbuild 打成少量文件 | 依赖都在 devDependencies，附 `THIRD_PARTY_LICENSES.txt` |
| 搜索引擎 | 随包带 ripgrep | `@vscode/ripgrep` 的平台包，无 postinstall |

## 自行决定

- **不参考任何泄露的 Claude Code 源码分析。** 搜索时出现过这类页面，没有打开；只读了官方公开文档。
- **绘制动画用「请求下一帧」**：画布在绘制时调用 `ctx.animate()`，没有人调用就没有定时器。因此空闲时自然零重绘。改法：`src/tui/screen.ts`。
- **字符宽度**：现代终端宽度（emoji 2 格）。终端判断不一致时，每个有争议的字符之后都用绝对列定位，后文不会错位。改法：`src/tui/diff.ts` 的 `RISKLESS`。
- **主题自动选择**：用 OSC 11 查询终端背景色，亮度高用浅色主题；查不到用深色。配置 `theme` 可强制。
- **`@napi-rs/keyring` 作为可选依赖**：存 MCP token 用；装不上就退回 0600 文件。

- **不启用 Anthropic 的 `fallbacks`**：被拒绝时服务端会自动换模型，违反「不悄悄换模型」。拒绝时直接提示用户。改法：`src/providers/anthropic.ts`。
- **密钥单独存 `~/.hesperix/credentials.json`（0600）**：`config.json` 就可以放心分享。agent 的任何工具都不能读这个文件，工具输出里若出现本程序的 key 会被替换成 `[key removed]`。
- **没有模型列表接口的厂商**：用 models.dev 的公开清单做候选，再允许手填 ID。
- **联网搜索暂不收录博查**：没能从官方文档核实接口。预设规则是「查不到就先不收录」。
- **工作区之外的读取要问**：原文只要求写操作受限。读取也限制，是为了防止被注入的内容诱导读走 `~/.ssh` 之类。改法：`src/permission/engine.ts` 的 `readable`。
- **`-p` 里没人可问，凡是要确认的一律拒绝**并在 stderr 说明；用 `--allow` 或 `--permission-mode` 放行。
- **拒绝且不写原因 = 停下这一轮**；写了原因则把原因交给模型继续。
- **系统提示词在一次会话里不变**，模式切换等通过 `<reminder>` 附在用户消息后面：保住厂商缓存，也不会让带签名的思考块失效。
- **压缩 = 以摘要开始的新对话**，旧思考块不带过去。元数据里没有上下文长度时按 64k 处理，界面显示「未知」。
- **代理**：Node 默认不认 `HTTPS_PROXY`，检测到时按需加载 undici 的 `EnvHttpProxyAgent`。
- **同一调用连续 6 次得到同样结果就停**，第 3 次起先提醒模型。
