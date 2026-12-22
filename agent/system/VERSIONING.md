# Agent 版本身份

- Suite 版本：根目录 `VERSION`；注入 Binary 与压缩包名称。
- Agent 线协议：`tracera.go` 中的 `ProtocolVersion`。
- 连接配置 Schema：`agent/profile.go` 中的 `ConnectionProfileSchemaVersion`。
- Beszel 源码基线：`SOURCE-MANIFEST.json`。

这些值有意保持独立。Suite 发布可以重新构建协议未变的 Agent；上游来源变化也不会
静默改变任何公共协议。
