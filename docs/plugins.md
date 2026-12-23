# 插件

插件可以增加能力，而不扩大 Browser Core 的依赖闭包。导入插件包没有运行时效果，只有执行 `client.use(plugin)` 后才开始工作。

## 最小协议

```ts
import type { TraceraPlugin } from "@tracera/browser/plugin";

export function buildCounterPlugin(): TraceraPlugin {
  return {
    name: "counter",
    apiVersion: 1,
    setup(context) {
      let count = 0;
      const listener = () => {
        count += 1;
        context.report({
          type: "custom",
          name: "counter_click",
          data: { count },
        });
      };
      window.addEventListener("click", listener);
      return () => window.removeEventListener("click", listener);
    },
  };
}
```

Setup 是同步的。SDK 校验名称、API 版本与重复安装；Setup 失败后回滚自身注册，以逆序释放插件，并让释放保持幂等。插件在抛错前必须清理自己创建的资源。插件拥有页面脚本权限，不是安全沙箱；只安装可信代码。

`context.report` 接受与内置 Collector 相同的严格事件 Candidate：`type`、`name`、`data` 与可选的已清理 URL/Route 字段。中央 Pipeline 拥有 `eventId`、`timestamp`、`viewId`、Identity Metadata、校验与批处理。包含未知字段或 Pipeline 所有字段的 Candidate 会被拒绝，而不是被静默解释。

`PluginContext` 暴露上报、有界 Signal、Flush、冻结身份上下文、View/Session/Control/Destroy 订阅、当前窄范围采集状态、官方 Artifact Helper 与诊断。`getCollectionState()` 和 `onCollectionStateChange()` 只披露当前页面与错误采集是否允许，以及已应用策略 Revision，让已安装 Recorder 可以避免在排除页面启动，并在策略变化时立即停止；它们不暴露完整远程策略。Context 有意不暴露 Access Key、Queue、Network Proxy、Patch、其他插件状态或完整 Recorder Payload。

## PageSpy

> 插件已包含在 `@tracera/browser` 交付包中，无需另外安装，从子路径导入即可。UniApp H5 使用 `@tracera/uniapp/page-spy` 与 `@tracera/uniapp/record-screen`。

```ts
import { pageSpyPlugin } from "@tracera/browser/page-spy";
client.use(pageSpyPlugin());
```

插件在普通 Collect 中发送一次小型初始 Presence Signal。后续重复 Presence 只附着于真实遥测，不创建定时轮询。Admin 创建 Room 后，下一次普通 Collect 可以返回 Room 摘要。用户必须打开固定直连入口并确认同意对话框。插件随后发送唯一 Activation Signal 并立即 Flush；只有绑定该 Activation 的 Control 才能返回新的一次性 Ticket。

PageSpy 上游依赖只在使用有效 Ticket 时动态导入，并在完成动态导入与 IndexedDB 清理后再安装一次性 WebSocket Ticket 边界，避免连接竞态；销毁或重连时立即取消待处理定时器。临时 WebSocket 与 Session Storage 边界采用先比较再恢复。Ticket 的 Origin、Expiry、Address 与 Room Join URL 都有严格约束。Ticket 作为一次性交接消费，绝不会保存为重连状态。连接期间，入口变成显式离开操作。

- **默认敏感字段脱敏**：插件内置开箱即用的 `dataProcessor`，自动脱敏网络请求与响应中的敏感 Header（`Authorization`、`Cookie`、`Set-Cookie`、`X-Tracera-*-Key`、`X-API-Key` 等）、Query 参数与 JSON Payload 中的密码/Token/Secret 字段，URL 片段中的令牌，以及 Storage、IndexedDB 与 Console 中的凭据值；嵌套超过 6 层的内容整体替换为 `[REDACTED]`。脱敏按字段名与常见凭据格式匹配，无法识别任意业务机密。
- **页面结构可见**：连接期间，排障人员可以看到当前页面的完整 HTML（包括页面上展示的文字）。同意前请向用户说明；含高敏感信息的页面不应启用本插件。
- **权限与停服终止**：收到服务端 `403`（viewer 禁止）或 `SUSPENDED` 断开/踢出指令时，插件会立即停止并彻底清理上游实例与边界，绝不进入无限重连循环。离开、WebSocket Close 或 Error 也会释放上游实例；再次点击始终发送新的 Activation Signal 并获取新 Ticket。Room 失败或撤销时会清理，不影响宿主或 Browser Core。

兼容服务端必须在相对部署 Base 的 `/tracera/pagespy-client/` 托管 Client，并实现兼容 Tracera 的 Relay/Ticket 契约。插件不解释商业 License 错误。

PageSpy 还继承上游 DevTools Runtime 的 Content Security Policy 要求。当前上游 Browser Bundle 可能需要动态代码求值。禁止 `unsafe-eval` 的宿主必须把 PageSpy 视为不受支持，不应安装；Tracera 不会削弱应用 CSP、注入第二套策略或静默兜底。Browser Core 与录屏插件不继承这项 PageSpy 专属边界。若运维访问确实需要启用，必须在生产发布前明确限定并审查宿主策略。

## 录屏

```ts
import { recordScreenPlugin } from "@tracera/browser/record-screen";
client.use(recordScreenPlugin({
  recordCanvas: false,
  sampleRate: 1,
  memoryLimitBytes: 1_536 * 1024,
  artifactLimitBytes: 512 * 1024,
  maskTextSelector: "[data-tracera-mask]",
  blockSelector: "[data-tracera-block]",
}));
```

出于性能与安全考虑，Canvas 采集默认关闭（`recordCanvas: false`），仅在确需 Canvas 回放并经真实负载测试后显式开启。插件在动态导入 `rrweb` 与启动录制**之前**严格按有效 `sampleRate`（默认 `1`，范围 `0–1`，按 `sessionId` 确定性决策；本地未锁定时同步响应 Admin 远程采集策略的 `recordScreenSampleRate`）执行采样，未命中时零录制开销。每当 `sessionId` 发生变化（包括登出、切号或标签页防串号轮转），插件都会立即清空旧内存缓冲并重拍全量快照基线，绝不把上一用户的画面带入新会话。所有输入始终被 Mask，不能通过选项取消。使用 `data-tracera-mask` 增加文字遮蔽，使用 `data-tracera-block` 屏蔽整个敏感子树。

遮蔽与屏蔽选择器始终取「默认标记 + 本地选项 + 远程策略（`recordScreenMaskTextSelector` / `recordScreenBlockSelector`）」的并集，任何一方都不能取消另一方的标记；远程下发的选择器语法非法时保留上一次有效值，并记录 `RECORD_SCREEN_REMOTE_SELECTOR_INVALID` 诊断。录屏中的页面地址只保留 Origin 与 Path。`contenteditable` 富文本、`placeholder` 与链接地址不属于输入框，不会自动遮蔽，请为它们添加上述标记。

上传前插件会优先使用浏览器原生 `CompressionStream("gzip")` 压缩录屏 Payload（`application/gzip`），不支持时优雅回退到 `application/json`，并按**压缩后最终上传字节**校验 `artifactLimitBytes`。在非 HTTPS 的内网或本地开发环境（`crypto.subtle` 不可用）中，Artifact 内容摘要自动使用内置纯 JS SHA-256 兜底计算，确保明文 HTTP 环境不会崩溃。

Memory Limit 默认 **1.5 MiB**（每 25 秒或每 1,000 个录制事件重拍一次全量快照），Artifact Limit（压缩后上传体）默认 **512 KiB**，两者均可配置在 128 KiB 至 4 MiB。Memory Limit 精确计算保留的规范 Replay Data JSON 的 UTF-8 字节，包括 Scope Name、Array、Object 与 Separator；不声称限制 JavaScript Engine 对象开销。Recorder 只驱逐完整 Replay Scope，并保留 Meta 与 Full-snapshot Baseline；无法容纳的 Baseline 会被丢弃，而不会产生损坏 Replay。Canvas 采集可能显著增加 CPU、Engine Memory 与 Artifact 体积，应基于应用真实 Canvas 工作负载测试。

只有已经通过 `beforeEvent` 的错误才请求录屏附件。插件先提交 Artifact，再把其 ID 附加到同一个冻结错误身份。HTTP 失败不会触发前端错误录屏。Upload 拒绝或超时只会让错误在无附件情况下发送，绝不阻塞应用。
