# Contributing · 参与开发

Issues and pull requests are welcome in English or Chinese. 欢迎用中文或英文提 issue 和 PR。

```sh
npm ci
npm run dev            # build and start
npm run typecheck
npm run test:unit
npm run test:e2e       # builds, then drives the real program in a pseudo terminal
npm run smoke:pack     # packs, installs the tarball elsewhere and runs it
npm run bench          # scrolling and typing with 5000 messages
```

No API key is needed: tests talk to a scripted server (`test/helpers/fake-provider.ts`).

## Layout

| Folder | Holds |
| --- | --- |
| `src/core` | agent loop, sessions, context, cache; must not import `tui` |
| `src/providers` | protocols and vendor presets |
| `src/tools`, `src/permission` | tools, rules and modes |
| `src/compat`, `src/skills`, `src/mcp`, `src/hooks` | files and servers of other agents, plugins |
| `src/supercode` | planning, worktrees, scheduling |
| `src/tui` | renderer, input, components |
| `src/acp`, `src/cli` | editor protocol, command line |

`docs/SPEC.md` is the specification and `DECISIONS.md` says why things are the way they are (both in Chinese).

## Rules · 约定

- **Requests only append.** Nothing that was sent may change later: no dates, counters or modes in the system prompt or the tool list. `test/unit/cache.test.ts` checks this over 20 turns.
- **No model names in `src/`.** Behaviour depends on what the vendor's list or the preset says.
- **Permissions are enforced where a tool runs**, never by the prompt, and nothing read from a file, a page or a server may widen them.
- **Texts have two languages**: `L('中文', 'English')`.
- **All code, texts and graphics are original.** Do not bring in leaked or decompiled sources of other products.

## Adding a vendor · 添加供应商

Add `src/providers/presets/<id>.json`. Take the addresses from the vendor's own documentation, list those pages in `docs` and set `verifiedAt`. If the docs do not say something, leave it out. The schema is `src/providers/schema.ts`.
