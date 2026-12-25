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
