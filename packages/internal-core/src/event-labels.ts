import type { CollectEventV2 } from "@tracera/protocol";

const EVENT_LABELS = {
  "lifecycle:app_start": "应用启动",
  "lifecycle:app_foreground": "应用进入前台",
  "lifecycle:app_background": "应用进入后台",
  "view:page_view": "页面访问",
  "view:page_end": "页面结束",
  "view:screen_view": "屏幕访问",
  "view:screen_end": "屏幕结束",
  "interaction:click": "点击事件",
  "interaction:exposure": "曝光事件",
  "network:http": "HTTP 请求",
  "performance:navigation": "页面性能",
  "performance:resource": "资源性能",
  "performance:web_vital": "网页核心体验指标",
  "performance:custom_metric": "自定义指标",
  "performance:app_start": "应用启动性能",
  "performance:screen_render": "屏幕渲染性能",
  "error:handled": "已处理错误",
  "error:javascript": "JavaScript 错误",
  "error:unhandled_rejection": "Promise 未处理错误",
  "error:console": "控制台错误",
  "error:resource": "资源加载错误",
  "error:blank_screen": "白屏错误",
  "error:native_crash": "原生崩溃",
  "error:anr": "应用无响应",
  "error:app_hang": "主线程阻塞",
} as const;

const TYPE_LABELS: Readonly<Record<CollectEventV2["type"], string>> =
  Object.freeze({
    lifecycle: "应用生命周期",
    view: "页面事件",
    interaction: "交互事件",
    network: "网络请求",
    performance: "性能事件",
    error: "错误事件",
    custom: "自定义事件",
  });

/**
 * Built-in Tracera event labels for zh-CN user interfaces. Keys use the
 * stable `type:name` protocol identity so names shared by families cannot
 * collide.
 */
export const TRACERA_EVENT_LABEL_ZH_CN: Readonly<Record<string, string>> =
  Object.freeze(EVENT_LABELS);

/** Returns a built-in zh-CN label, falling back to the event family label. */
export function getTraceraEventLabelZhCn(
  event: Pick<CollectEventV2, "type" | "name">,
): string {
  return (
    TRACERA_EVENT_LABEL_ZH_CN[`${event.type}:${event.name}`] ??
    TYPE_LABELS[event.type]
  );
}
