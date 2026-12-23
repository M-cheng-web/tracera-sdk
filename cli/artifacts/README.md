# tracera-artifacts

`tracera-artifacts` 流式创建最大 200 MiB 的 Build 级调试符号 Manifest 与确定性 ZIP（自动提取 iOS dSYM Mach-O UUID + arch、Android ELF build-id + ABI、R8/ProGuard `mappingId`），并通过独立符号上传接口 `/api/symbols/upload-tickets` → `PUT /api/symbols/uploads/:ticketId` → `POST /api/symbols/uploads/:ticketId/complete` 流式上传。

```bash
tracera-artifacts manifest \
  --type apple_dsym \
  --input App.app.dSYM \
  --application-id io.example.app \
  --application-version 1.0.0 \
  --build-number 42 \
  --output tracera-manifest.json \
  --archive tracera-debug-artifact.zip

TRACERA_SYMBOL_KEY='sym_...' tracera-artifacts upload \
  --manifest tracera-manifest.json \
  --archive tracera-debug-artifact.zip \
  --server-url https://tracera.example.com/api
```

`--server-url` 与应用 SDK 使用同一个公共 API 根地址，必须以 `/api` 结尾；CLI 仅使用项目专用符号密钥 **`TRACERA_SYMBOL_KEY` (`sym_...`)**（通过 `X-Tracera-Symbol-Key` 请求头鉴权），不接受应用采集 Access Key。

支持类型为 `apple_dsym`、`android_mapping`、`android_native_symbols` 与 `browser_sourcemap`；后者的 `.map` 必须已写入 `debugId`（可用 `tools/tracera-sourcemaps.mjs inject`），否则打包失败。流式上传移除总传输超时（仅保留连接/TLS/响应头超时），支持慢速链路下最大 200 MiB 归档稳定上传；相同符号身份重复提交保持幂等，已提交符号不可覆盖（不同校验和返回 `409 SYMBOL_ARTIFACT_IMMUTABLE`）。

`integrations/apple` 与 `integrations/android` 中的构建集成只调用该可执行文件，不实现第二套上传协议。
