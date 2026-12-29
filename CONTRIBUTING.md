# 贡献指南

修改仓库前，请先阅读 [README.md](./README.md) 与 [Pipeline 架构](./docs/architecture.md)。开发、验证与发布使用 Node.js `>=22.22.2 <23`（推荐 `22.23.1`，见 `.nvmrc` / `.node-version`）和 pnpm `10.28.2`。提交改动前请至少运行 `pnpm check:js` 与 `pnpm agent:test`（完整多端验证执行 `pnpm check`）。协议变更必须同步更新解析器、反向测试、自建服务端参考与文档；不得在 SDK 中增加传输兜底、无界队列或产品 License 行为。
