# 发布 Tracera SDK Suite

Tracera SDK 当前不发布到 npm Registry。根 `VERSION` 与同级 `tracera`、
`tracera-release` 保持一致；所有公共 npm 包、Apple/Android SDK、Artifact CLI 与
系统 Agent 使用同一个 Suite 版本。应用 Schema、插件 API 与 Agent 线协议继续拥有
独立兼容版本。

## 本仓库候选制品

1. 从目标 Revision 运行 `pnpm check`，保留实际通过与未执行的验证边界。
2. 运行 `pnpm delivery:candidate`。它按具体应用运行端和 Agent OS/架构生成客户目标 ZIP；
   每个 ZIP 恰好包含一个已打包制品和一个与目标绑定的 `SKILL.md`。JavaScript SDK
   tarball 包含全部 Tracera 内部与运行时第三方依赖，宿主框架保留为 peer。
3. `delivery:candidate` 会自动执行 `delivery:verify`：校验 ZIP 两文件边界、目标身份、
   SHA-256，并把每个 JavaScript tarball 放进全新临时项目，以 `npm` 与 `pnpm` 双离线模式实际安装；
   Browser 与 Node 协议包还会执行模块导入。
4. 运行 `pnpm suite:candidate` 生成内部汇总候选。它除目标 ZIP 外还保留发布构建所需的
   npm、原生、Artifact CLI、系统 Agent 与统一 manifest；该 Suite 不是客户
   GitHub Release 下载项。
5. 使用 `pnpm suite:verify -- <candidate-directory>` 再次校验版本、revision、dirty
   事实、文件清单与 SHA-256。Dirty 允许用于 Candidate，但必须进入制品证据。
6. 不执行 `npm publish`，不创建 npm Trusted Publisher，也不把本地 tarball 改写为
   registry 依赖。

## 统一 Suite 发布

三个仓库位于同一父目录时，统一在 `tracera` 主仓执行两阶段离线签名流水线：

```bash
cd ../tracera
corepack pnpm release:prepare <new-version>
# 审阅并提交三个仓库的干净工作区后：
corepack pnpm release:ship --profile official
```

统一构建会重新校验 SDK 确定性 tarball 与双文件交付 ZIP。公开输出仅包含客户服务端离线包、静态验签程序、逐端 SDK ZIP、逐平台 Agent ZIP 与签名清单；没有独立 Skills 归档，也不公开单体 SDK Suite。Official 要求三个仓库均为 clean revision，最终经人工二次确认后再由 `pnpm release:ship --publish-dir <sealed-dir>` 上传至 `M-cheng-web/tracera-release` 的 GitHub Releases。SDK 仓库本身不直接发布到 npm Registry。

版本变更统一通过 `tracera` 的 `pnpm release:prepare <new-version>`（或 `pnpm version:bump -- <new-version>`）同步三个仓库的 `VERSION`、package manifest、原生版本标记与锁文件，随后审阅并分别提交。

## 失败边界

- 任一检查失败都表示本次候选不可交付；修复 canonical source 后重新生成，不能手改
  tarball、ZIP、Skill、manifest、checksum 或 dist。
- Candidate 构建不能被描述为小程序开发者工具、模拟器、真机或生产业务闭环。
- Web/H5 是当前完整三浏览器端到端路径（Electron Renderer 共用 `@tracera/browser` 契约，不宣称独立 Electron 壳 E2E）；其余运行端只按 manifest 中的源码、协议、构建或确定性测试证据描述。
