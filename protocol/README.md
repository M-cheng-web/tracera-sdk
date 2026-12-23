# Tracera 应用遥测协议

本目录是应用遥测的语言中立权威。版本 2 与平台无关：`runtimePlatform` 描述真实宿主，`framework` 描述可选应用框架。

权威内容按职责有意拆分：

- `schema/application-telemetry-v2.schema.json` 描述线协议的主要结构，供编辑器与代码生成参考；跨字段规则、递归上限与部分事件字段不在其中，通过 Schema 不代表请求有效，以解析器为准。
- `event-catalog.json` 定义当前已实现的事件身份。
- `limits.json` 定义传输与 JSON 边界，并由测试核对 TypeScript、Kotlin 与 Swift 三端。`json*` 约束标签、属性、扩展等自由 JSON；`structuredJson*` 约束单个事件的 `data`，键数按递归总数计算，字符串上限为 `nativeStackCharacters`。
- `fixtures/` 保存独立符合性示例；`tolerant/` 仅供服务端宽容解析器使用。

`@tracera/protocol` 是这些文件的可执行 TypeScript 实现。只有机器文件、解析器、Fixture、Producer、测试与公共文档一起变更，才算完整协议变更。

应用 Collect/Beacon/Control/Artifact 契约与 `agent/system` 下的系统 Agent 线协议相互独立。

Swift 与 Kotlin 符合性 Runner 使用同一批 Fixture。原生持久请求只增加带版本的 `delivery` 字段，并且只有收到完全匹配的 Receipt 后才能删除本地事实。Debug Artifact Manifest 是 Build 级事实，绝不作为普通错误附件嵌入事件。
