# 开发流程

本文说明本地开发、调试、扩展功能、打包和发布。架构与数据模型见 [架构](architecture.md)，测试细节见 [测试指南](testing.md)。

## 1. 环境与安装

- Node.js 20+
- VS Code 1.95+
- 推荐使用仓库自带的 `.vscode/launch.json` 与 `.vscode/tasks.json`

```bash
npm ci
npm run typecheck
npm test
```

`npm ci` 使用 `package-lock.json`；如果本地没有锁文件变更需求，不要用 `npm install` 重新生成锁文件。

## 2. 构建与调试

```bash
npm run compile   # 单次构建
npm run watch     # 增量构建，适合 F5 调试
```

构建流程：

1. `scripts/build-l10n.ts` 校验 `src/i18n/en.ts` / `zh.ts` / `errors/*` 并生成 `l10n/bundle.l10n*.json`。
2. `esbuild.js` 把 `src/extension.ts` 及其依赖打包为 `dist/extension.js`（CJS、Node 20、`vscode` external）。
3. 同一脚本把 `src/webview/preview/index.tsx` 打成 `dist/webview/preview.js`（浏览器 IIFE，Preact）。
4. `scripts/copy-katex.mjs` / `scripts/copy-codicons.mjs` 把 KaTeX、Codicon 样式与字体复制到 `media/`。

`npm run watch` 只会在启动时执行一次 `l10n:build`，不会监听 `src/i18n/en.ts`、`zh.ts` 或 `errors/*` 的变化；修改文案后请手动运行 `npm run l10n:build` 并重新加载扩展宿主。`npm run test:watch` 通过 `pretest:watch` 在启动前生成 bundle。

调试：

1. 在 VS Code 打开本仓库。
2. 运行 “Run Extension”（F5）。它会以 `samples/` 为工作区启动 Extension Development Host。
3. 在 Extension Development Host 中打开 `samples/demo.md`，通过命令面板或标题栏打开双语预览。
4. 主进程日志在 “输出 → Markdown Bilingual Sync” 通道，也可执行“查看插件日志”；Webview 侧错误在 “帮助 → 切换开发人员工具” 中查看。

任务日志记录排队、开始、结束状态、耗时和累计重试次数；每次自动重试记录任务/文件、尝试序号、原因、HTTP 状态码（如有）与等待时间。首次请求不算重试；只有实际调用补试 fetch 才增加累计次数（退避/排队中取消不计数，已调用后再取消仍计数），不把“准备重试”当作已执行。等待时间遵守 Retry-After 的秒数或 HTTP-date，单次超时从取得请求槽位后计时。区分网络/超时/限流与响应结构、译文校验和受保护片段等原因；术语缺失不再自动重试。错误摘要必须脱敏，不记录完整请求/响应体、文档正文、鉴权头或密钥；诊断写入失败不得改变翻译结果，日志增强也不改变现有重试策略。

图标的可编辑源文件为 `media/icon.svg`，Marketplace 使用 `media/icon.png`（512×512）。修改源图后运行 `npx tsx scripts/render-icon.ts`，使用本机 Edge/Chromium 导出 PNG；可用 `EDGE_PATH` 指定浏览器，不需要图片处理依赖。生成参考图保存在 `dsh-image-gen/`，不进入 Git 或 VSIX。

常用辅助：

```bash
npm run preview:sample
npm run ui:matrix   # 连拍三主题 × 三布局 × 三模式 + 关键状态，需 Edge
npm run ui:perf     # 320 块性能基线，需 Edge
```

`preview:sample` 用 Mock 生成 `tmp/preview*.html`，可直接在浏览器打开检查布局与 HTML。`ui:matrix` 会调用它并额外生成 `preview-matrix-{dark,light,hc}.html` 与 `preview-empty-*.html`，再用 headless Edge 输出到 `artifacts/ui-matrix/`（PNG、manifest、联系表、report）。`ui:perf` 生成 320 块页面并测量首屏、切换、输入与滚动，输出到 `artifacts/ui-perf/`。两者都不启动 VS Code，也不验证真实 Webview 的消息/权限、主题注入和输入法。找不到 Edge 时用 `EDGE_PATH` 指定可执行文件。

修改 `app.tsx` 交互后，除了 `npm test`，建议同时运行：

```bash
npm run ui:matrix
npm run ui:perf
```

矩阵会因横向溢出、运行时错误或截图尺寸不一致失败；性能脚本会因超出预算失败。

## 3. 代码约定

- 使用 TypeScript strict 模式；`npm run typecheck` 必须通过。
- 纯逻辑模块不要直接导入 `vscode`；需要本地化错误时统一走 `tError()`（内部使用 `vscode.l10n`，测试由全局 stub alias 支持）。
- 每个核心模块顶部保留“职责 / 关键不变量 / 与其他模块关系”的 JSDoc；修改语义时同步更新。
- 不要写复述代码的注释；只在隐藏约束、非显然的边界或安全原因处注释。
- 英文是默认/source 语言：UI 文案放在 `src/i18n/en.ts` 与 `src/i18n/zh.ts`（key 与 `{name}` 占位符必须一致）；错误/警告放在 `src/i18n/errors/*.ts`，通过 `tError(key, values)` 使用。
- 清单文案放在 `package.nls.json` / `package.nls.zh-cn.json`，`package.json` 用 `%key%` 引用；运行时翻译由 `npm run l10n:build` 生成。
- `output.appendLine` 的诊断/审计日志保持英文，不进入 l10n 目录。
- 新增/修改 HTML 时必须转义动态文本；不要关闭 Webview 的 CSP 或 `html: false`。
- 不要在日志、错误信息、测试夹具中写入 API Key 或完整请求头。

## 4. 常见扩展任务

### 4.1 新增命令

1. 在 `package.json` 的 `contributes.commands` 增加命令 ID、标题、图标/分类。
2. 如需菜单/标题栏入口，更新 `contributes.menus`；注意 Markdown/Skill 条件：
   ```json
   "(editorLangId == markdown || editorLangId == skill)"
   ```
3. 在 `src/extension.ts` 的 `activate` 中用 `register("命令 ID", handler)` 注册；统一错误边界使用 `handleErrors`。
4. 在 `package.nls.json` / `package.nls.zh-cn.json` 增加命令标题 key，并把 `package.json` 的 `title` 写成 `%key%`。
5. 运行时提示放入 `src/i18n/en.ts` 与 `zh.ts` 的 `extension` 区域，然后运行 `npm run l10n:build`。
6. 更新 `README.md` 的命令表。
7. 如果涉及清单条件，扩展 `test/language.test.ts` 或 `test/packageNls.test.ts` 的 manifest 断言。

### 4.2 新增设置

1. 在 `package.json` 的 `contributes.configuration.properties` 增加：
   - `type`、`default`
   - `scope`（网络/密钥相关必须 `application`）
   - `order`（设置页排序）
   - `description` 引用 `%configuration.<key>.description%`，并在两个 `package.nls*.json` 中提供英文/中文值
2. 在读取处使用 `vscode.workspace.getConfiguration("markdownBilingualSync")`，不要缓存配置对象。
3. 如影响预览/任务面板，确认 `onDidChangeConfiguration` 会刷新（当前扩展对任意 `markdownBilingualSync` 变更全量刷新预览）。
4. 更新 `README.md` 的设置表。
5. 为行为变化增加单元测试；设置范围/清单条件可在 `test/language.test.ts` 中断言。

### 4.3 新增 Provider

1. 在 `src/translation/` 实现 `TranslationProvider`（`translate`，可选 `summarize` / `testConnection`）。
2. 遵守结果契约：id 一一对应、不重复、不空、不超长；取消时 reject“翻译已取消”。
3. 如需密钥，只从 `SecretStorage` 读取；错误/日志必须脱敏。
4. 更新 `ProviderKind`、`TranslationProviderRouter` 和 `extension.ts` 的 Provider 组装。
5. 如需配置，增加 `package.json` 设置与配置读取函数（参考 `loadOpenAIConfig` / `loadGenericHttpConfig`）。
6. 更新 Provider 预设 `src/translation/presets.ts` 和 README。
7. 增加单元测试，覆盖成功、校验失败、HTTP 错误、取消、脱敏。
8. 若支持摘要，设置 `supportsSummary = true` 并实现 `summarize`；否则预览会让用户手动填写。

### 4.4 新增预览动作

见 [预览与 Webview](preview.md#10-新增一个-ui-动作的清单)。

### 4.5 新增/修改本地化文案

1. UI 文案：同时修改 `src/i18n/en.ts` 与 `src/i18n/zh.ts`，保持嵌套 key 和 `{name}` 占位符完全一致。
2. 错误/警告：在 `src/i18n/errors/<domain>.ts` 增加 `{ key, en, zh }`，并在 `catalog.ts` 展开；调用 `tError("domain.key", { name })`。不要在业务模块直接拼中文。
3. 清单文案：更新 `package.nls.json` / `package.nls.zh-cn.json`，保持 key 集合一致；`package.json` 只引用 `%key%`。
4. Webview：宿主已注入本地化后的 `UI_TEXT`；新增静态文案时优先走目录，`<html lang>` 与 Intl 使用 `getLocale()`。
5. 运行 `npm run l10n:build`，再执行 `npm run typecheck` 与 `npm test`；构建会拒绝 key 不一致、占位符不一致或同一英文对应不同中文。

### 4.6 修改缓存/锚点语义

先读 [缓存格式](cache-format.md)。锚点是持久化协议，修改时必须：

- 保持旧缓存的宽容解析；
- 新增字段可选；
- 更新 `anchors`、`summaryMarker`、`deletedMarker`、`sync`、`editCache`、`export` 相关测试；
- 在隔离 profile 中验证旧缓存升级路径。

## 5. 隔离 profile 手动测试

不要在日常使用的 VS Code profile 中反复安装/卸载开发版。使用独立的 `--user-data-dir` 与 `--extensions-dir`：

```bash
code --install-extension "<repo>/artifacts/vsix/markdown-bilingual-sync.vsix" --force \
  --extensions-dir "<repo>/tmp/dev-ext" \
  --user-data-dir "<repo>/tmp/dev-user"

code --user-data-dir "<repo>/tmp/dev-user" \
  --extensions-dir "<repo>/tmp/dev-ext" \
  --new-window "<repo>/samples"
```

建议：

- 在隔离 profile 的 `User/settings.json` 中设置 `"markdownBilingualSync.provider": "mock"`，避免真实网络与密钥。
- 用独立临时目录保存测试文档，避免修改仓库中的 `samples/demo.md`。
- 测试完成后关闭窗口，再删除/重建 `tmp/dev-*`；这些目录在 `.gitignore` 中。
- 若要验证真实 Provider，使用单独的测试 Key，并确认它不会出现在日志/缓存/提交中。

手动验证路径：

1. 打开 Markdown / Skill 文件，确认扩展入口出现。
2. 同步、预览、块状态与统计。
3. 摘要生成/编辑/保存/清除；assist 开关悬停提示。
4. 分栏只读、滚动同步、块级 ⋯ 菜单。
5. 译文编辑/插入/删除/撤销、回译、原文暂存与写回 diff。
6. 导入、导出确认 modal、批量翻译/导出。
7. 翻译过程中预览逐批出现译文，任务胶囊持续白色呼吸；全部任务结束后呼吸停止。
8. 输入、保存或用外部工具修改源文时预览自动刷新；预览内弹窗/编辑期间刷新暂停，关闭后补刷。
9. 重新加载窗口，确认布局偏好保留、只读状态重置。

## 6. 打包与发布

### 6.1 本地打包

```bash
npm run typecheck
npm test
npm run package
```

产物：`artifacts/vsix/markdown-bilingual-sync.vsix`（gitignored）。`vsce` 会使用 `package.json` 的 `publisher`、`version`、`repository` 等字段；打包前确认版本号。

安装到隔离 profile：

```bash
code --install-extension artifacts/vsix/markdown-bilingual-sync.vsix --force \
  --extensions-dir "<repo>/tmp/dev-ext" \
  --user-data-dir "<repo>/tmp/dev-user"
```

### 6.2 版本号

项目按语义化版本发布。只改文档/测试通常不需要版本号；用户可见的修复或功能需要：

```bash
npm version <patch|minor|major> --no-git-tag-version
```

这会同时更新 `package.json` 与 `package-lock.json`。提交前检查 `git diff`，不要把 `artifacts/`、`tmp/`、`dist/` 带进提交。

### 6.3 发布前检查

- [ ] `npm run typecheck` 通过
- [ ] `npm test` 全量通过
- [ ] `npm run package` 成功
- [ ] VSIX 的 `extension/package.json` 版本与预期一致
- [ ] 在隔离 profile 完成受影响路径的手动 E2E
- [ ] 确认 `README.md` 与 `README.en.md` 的功能/命令/设置已同步
- [ ] 修改 README 演示稿或截图后运行 `npm run readme:assets`，并确认图注与图片一致
- [ ] 确认 `package.json` 的 `icon` 指向 `media/icon.png`，且在 32/128px 下可辨认
- [ ] 检查 VSIX 内 `extension/package.json` 的 `icon` 与 `galleryBanner`
- [ ] 确认没有密钥、临时路径、调试日志进入提交
- [ ] 用户明确同意提交/推送/发布

### 6.4 Marketplace

当前 `publisher` 为 `yxm1122`。项目采用网页手动上传 VSIX 的方式发布，不要求 Azure DevOps PAT；上传前确认 Publisher 与版本号。具体上传入口与权限由发布者控制，不要在仓库中记录凭据。

## 7. 常见坑

- **锚点行不能删**：解析时锚点行被替换为空串以保持行号；删除会破坏 `anchorLine` 与行级编辑。
- **缓存格式是持久化协议**：改字段/编码前先考虑旧缓存；不要假设用户可以清空缓存。
- **`human` / `deleted` 保护**：普通同步不应覆盖它们；`retranslateAll` 只覆盖 `auto`。改选任务逻辑前先看 `syncDocument` 与测试。
- **target-only 块的位置**：没有原文，必须用 `start` / `t-<hash>` 锚定；同步时按相对位置合并，否则导出会错位。
- **Provider 输出是不可信数据**：必须经过 `validateTranslationResult`；不要直接写缓存。
- **Webview 转义**：任何动态文本进入 HTML 都要转义；JSON 内联要处理 `<`。
- **CSS/JS 资源**：新增媒体文件必须位于 `media/` 并确保 `localResourceRoots` 覆盖；否则 Webview 加载失败。
- **语言后缀**：`languageSuffix` 只取主语言子标签，`zh-CN` 与 `zh-TW` 共用 `zh`。
- **锁的作用域**：`withLock` 是进程内、按 URI 字符串的互斥，不是跨窗口文件锁。
- **缓存写入非原子**：源写回有内存回滚，缓存没有事务日志；不要把“写入成功”当成强一致保证。
- **测试的边界**：Vitest 不启动真实 VS Code；Webview 由 jsdom 组件测试和 headless Edge 截图/性能脚本覆盖，但真实主题注入、IME、CSP 与打包后的安装仍需隔离 profile 验证。
