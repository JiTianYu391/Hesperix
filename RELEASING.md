# 发布流程 · Releasing

包名 `hesperix`，2026-12-26 查过，npm 上还没有人使用。发布前再查一次：`npm view hesperix`（应返回 404）。

## 第一个版本：由仓库所有者手动发布

先把开发分支合并到 `main`：npm 页面上的文档链接指向默认分支。

Trusted Publishing 要求包已经存在，所以第一次要手动。需要 Node 22.14 以上、npm 11.5.1 以上。

```sh
git switch main && git pull && npm ci
npm run typecheck && npm test && npm run smoke:pack
npm login
npm publish --dry-run     # 核对文件列表：只应有 bin、dist、LICENSE、README、THIRD_PARTY_LICENSES
npm publish
npx hesperix@latest --version
```

然后打标签留档。此时工作流也会被标签触发，如果 npm 已记录相同版本和提交，工作流会跳过重复发布：

```sh
git tag v0.1.0 && git push origin v0.1.0
```

## 配置 Trusted Publishing（只做一次）

1. 打开 npmjs.com → hesperix → Settings → Trusted publishing → GitHub Actions。
2. 填写：用户 `JiTianYu391`，仓库 `Hesperix`，工作流文件名 `release.yml`，环境名留空。
3. 在 Allowed actions 里勾选允许 `npm publish`（默认只允许 `npm stage publish`）。
4. **两天内**要用它成功发布一次，否则这条配置会过期，需要重建。
5. 成功之后，在 Settings → Publishing access 里选择「Require two-factor authentication and disallow tokens」。

说明见 <https://docs.npmjs.com/trusted-publishers>。仓库里不保存任何 npm token。

## 以后的版本

```sh
npm version patch         # 或 minor；会改 package.json 并打标签
git push --follow-tags
```

推送标签后，`.github/workflows/release.yml` 检查标签与版本一致，跑完类型检查、全部测试和安装测试，再发布。

想让新版本先不影响普通用户：用 `npm version prerelease --preid beta`，并把工作流最后一步临时改为 `npm publish --tag beta`。

发布出问题：`npm deprecate hesperix@<版本> "原因"`，再发一个修复版本。不要依赖 unpublish。
