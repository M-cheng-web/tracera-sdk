import {
  createTracera,
  getTraceraEventLabelZhCn,
  TRACERA_CLIENT_EVENT,
  type CommandResult,
  type JsonObject,
  type ReportNotice,
  type TraceraClient,
  type TraceraOptions,
} from "@tracera/browser";
import axios from "axios";
import {
  LOCAL_TRACERA_SERVER_URL,
  exampleById,
  type ExampleCatalogEntry,
} from "./catalog";

type CommonClient = Omit<
  Pick<
    TraceraClient,
    | "track"
    | "reportError"
    | "reportMetric"
    | "reportPageView"
    | "setUser"
    | "setTags"
    | "resetSession"
    | "flush"
    | "destroy"
  >,
  "reportPageView" | "getContext"
> & {
  reportPageView(
    options: NonNullable<Parameters<TraceraClient["reportPageView"]>[0]>,
  ): ReturnType<TraceraClient["reportPageView"]>;
  getContext(): Omit<
    ReturnType<TraceraClient["getContext"]>,
    "viewId"
  > & { viewId?: string };
  on?: (
    name: typeof TRACERA_CLIENT_EVENT.REPORT,
    listener: (payload: ReportNotice) => void,
  ) => () => void;
} & Partial<
    Pick<
      TraceraClient,
      | "use"
      | "getStatus"
      | "getDiagnostics"
      | "clickRegister"
      | "clickUnregister"
      | "clickClear"
      | "exposureObserve"
      | "exposureUnobserve"
      | "exposureClear"
    >
  >;

export type ExampleClientFactoryResult = Readonly<{
  client: CommonClient;
  dispose?: () => void | PromiseLike<void>;
}>;

export type ExampleRuntime = Readonly<{
  platform?: "browser" | "uniapp";
  createClient?: (options: TraceraOptions) => ExampleClientFactoryResult;
  install?: (client: TraceraClient) => void | (() => void);
  reportRoute?: (client: TraceraClient, route: string) => void;
  initialRouteReported?: boolean;
  request?: (path: string, method: "GET" | "POST") => Promise<number>;
  plugins?: boolean;
}>;

type PluginName = "page-spy" | "record-screen";
type PluginState = "disabled" | "loading" | "enabled" | "failed";
type MessageKind = "success" | "error" | "info";

const EXAMPLE_ROUTE = Object.freeze({
  ok: "/tracera-example-fixtures/ok",
  slow: "/tracera-example-fixtures/slow",
  failure: "/tracera-example-fixtures/failure",
  businessFailure: "/tracera-example-fixtures/business-failure",
  assetScript: "/tracera-example-fixtures/asset-script",
  assetStyle: "/tracera-example-fixtures/asset-style",
  assetImage: "/tracera-example-fixtures/asset-image",
  assetFailure: "/tracera-example-fixtures/asset-failure",
});

function html(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function isBrowserClient(client: CommonClient): client is TraceraClient {
  return typeof client.use === "function";
}

function installStyles(): void {
  if (document.querySelector("style[data-tracera-example-styles]")) return;
  const style = document.createElement("style");
  style.dataset.traceraExampleStyles = "";
  style.textContent = `
    :root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#111827;background:#f5f7fb;font-synthesis:none;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}html,body{height:100%;overflow:hidden}body{margin:0;min-width:320px}button,input{font:inherit}.tracera-example-root{height:100dvh;max-height:100dvh;min-height:0;overflow:hidden}.app-shell{height:100%;min-height:0;overflow:hidden}.muted{color:#64748b;font-size:12px;line-height:1.5}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:11.5px;overflow-wrap:anywhere;word-break:normal}
    .example-layout{height:100%;min-height:0;display:grid;grid-template-columns:minmax(0,7fr) minmax(270px,3fr);gap:10px;padding:10px}.business{height:100%;min-width:0;min-height:0;display:grid;grid-template-columns:204px minmax(0,1fr);background:#fff;border:1px solid #e3e7f0;border-radius:10px;box-shadow:0 1px 2px rgba(15,23,42,.03);overflow:hidden}
    .sidebar{min-height:0;overflow:auto;background:#fff;color:#475569;border-right:1px solid #e3e7f0;padding:14px 10px 12px;display:flex;flex-direction:column;gap:12px}
    .brand{display:flex;align-items:center;gap:9px;padding:2px 8px 10px;border-bottom:1px solid #eef1f7}.brand-mark{width:26px;height:26px;flex:0 0 26px;display:block}.brand-copy{min-width:0}.brand strong{display:block;color:#0f172a;font-size:14.5px;font-weight:700;letter-spacing:-.01em;line-height:1.2}.brand span{display:block;font-size:11px;color:#64748b;margin-top:2px;line-height:1.3;overflow-wrap:anywhere}
    .nav{display:grid;gap:2px}.nav button{border:0;background:transparent;color:#475569;text-align:left;min-height:32px;padding:6px 10px;border-radius:7px;cursor:pointer;font-size:13px;font-weight:500;transition:background-color .15s,color .15s}.nav button:hover{background:#f3f5fa;color:#0f172a}.nav button.active{background:rgba(47,91,255,.1);color:#2f5bff;font-weight:600}
    .sidebar-foot{margin-top:auto;padding:8px 9px;border-radius:8px;border:1px solid #e8ecf4;background:#f8fafc;font-size:11px;color:#64748b;line-height:1.45}.sidebar-foot .mono{display:block;margin-top:2px;color:#334155;font-size:11px}
    .content{min-width:0;min-height:0;overflow:auto;padding:16px 18px;background:#fafbfd;scrollbar-gutter:stable}.page[hidden]{display:none}.page-head{margin-bottom:12px}.page-head h2{margin:0 0 3px;font-size:17px;font-weight:600;color:#0f172a;letter-spacing:-.01em;line-height:1.35}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.card{background:#fff;border:1px solid #e3e7f0;border-radius:9px;padding:13px 14px;box-shadow:0 1px 2px rgba(15,23,42,.02)}.card.full{grid-column:1/-1}.card h3{font-size:13.5px;font-weight:600;color:#0f172a;margin:0 0 10px;line-height:1.35}.section-gap{margin-top:12px}
    .facts{display:grid;grid-template-columns:96px minmax(0,1fr);gap:6px 10px;font-size:12.5px;line-height:1.45;align-items:baseline}.facts strong{color:#64748b;font-weight:500}.facts span{color:#0f172a;min-width:0;overflow-wrap:anywhere;word-break:normal}
    .field{display:grid;gap:5px;margin:0 0 10px}.field label{font-size:12px;font-weight:500;color:#475569}.field input{width:100%;height:32px;border:1px solid #d5dce8;border-radius:7px;padding:0 10px;background:#fff;color:#0f172a;font-size:12.5px;transition:border-color .15s,box-shadow .15s}.field input:focus{outline:none;border-color:#2f5bff;box-shadow:0 0 0 2px rgba(47,91,255,.14)}.field input:disabled{background:#f8fafc;color:#64748b;cursor:not-allowed}
    .actions{display:flex;flex-wrap:wrap;gap:7px;align-items:center}.actions button{min-height:30px;border:1px solid #d5dce8;border-radius:7px;background:#fff;color:#1e293b;padding:0 11px;cursor:pointer;font-size:12.5px;font-weight:500;line-height:1;display:inline-flex;align-items:center;justify-content:center;transition:background-color .15s,border-color .15s,color .15s}.actions button:hover:not(:disabled){background:#f8fafc;border-color:#bcc7db}.actions button.primary{min-height:32px;background:#2f5bff;border-color:#2f5bff;color:#fff}.actions button.primary:hover:not(:disabled){background:#244ce0;border-color:#244ce0}.actions button.danger{color:#b42318;border-color:#f2c6c1;background:#fffafa}.actions button.danger:hover:not(:disabled){background:#fef2f2;border-color:#e5a59e}.actions button.success{color:#067647;border-color:#a8dfc6;background:#f9fefb}.actions button.success:hover:not(:disabled){background:#ecfdf5;border-color:#78cfa8}.actions button:disabled{opacity:.48;cursor:not-allowed}
    .status{padding:7px 10px;border-radius:7px;background:rgba(47,91,255,.08);border:1px solid rgba(47,91,255,.16);color:#1e40af;margin-bottom:10px;font-size:12px;font-weight:500;line-height:1.45}.status[data-status-tone='muted']{background:#f8fafc;border-color:#e2e8f0;color:#475569}.status[data-status-tone='error']{background:#fef2f2;border-color:#fecaca;color:#b42318}
    .notice{padding:8px 10px;border-radius:7px;background:#fffbeb;border:1px solid #fde68a;color:#92400e;margin-bottom:10px;font-size:12px;line-height:1.5}
    .diag-pill{display:inline-flex;align-items:center;border-radius:999px;padding:2px 8px;font-size:11px;font-weight:500;line-height:1.4;background:#ecfdf5;color:#067647;border:1px solid #a7f3d0}.diag-pill.warn{background:#fffbeb;color:#b45309;border-color:#fde68a}
    .log-panel{height:100%;min-width:0;min-height:0;display:grid;grid-template-rows:auto minmax(0,1fr);overflow:hidden;background:#fff;border:1px solid #e3e7f0;border-radius:10px;box-shadow:0 1px 2px rgba(15,23,42,.03)}.log-head{padding:11px 12px;border-bottom:1px solid #e8ecf4;background:#fff}.log-title{display:flex;align-items:center;justify-content:space-between;gap:8px}.log-title h2{font-size:14px;font-weight:600;color:#0f172a;margin:0}.clear-reports{height:26px;border:1px solid #d5dce8;border-radius:6px;background:#fff;padding:0 9px;color:#475569;cursor:pointer;font-size:11.5px;font-weight:500;transition:background-color .15s,border-color .15s}.clear-reports:hover{background:#f8fafc;border-color:#bcc7db;color:#0f172a}
    .report-list{min-height:0;overflow:auto;padding:10px;background:#f5f7fb;scrollbar-gutter:stable}.report-empty{height:100%;display:grid;place-items:center;text-align:center;color:#94a3b8;font-size:12.5px}.report-card{background:#fff;border:1px solid #e2e7f0;border-radius:8px;padding:10px 11px;margin-bottom:8px;box-shadow:0 1px 2px rgba(15,23,42,.02)}.report-card:last-child{margin-bottom:0}.report-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:7px}.report-card-head strong{font-size:12.5px;color:#0f172a}.report-meta{color:#64748b;font-size:11px;margin-top:2px;font-variant-numeric:tabular-nums}.report-badges{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:4px;flex-shrink:0}.report-badge{display:inline-flex;align-items:center;padding:0 7px;height:18px;border-radius:999px;font-size:10.5px;font-weight:600;border:1px solid rgba(47,91,255,.16);background:rgba(47,91,255,.09);color:#2f5bff;white-space:nowrap}.report-http-badge{display:inline-flex;align-items:center;padding:0 7px;height:18px;border-radius:999px;font-size:10.5px;font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;border:1px solid #e2e8f0;background:#f8fafc;color:#64748b}.report-http-badge[data-http-tone='ok']{background:#ecfdf5;color:#047857;border-color:#a7f3d0}.report-http-badge[data-http-tone='error']{background:#fef2f2;color:#b42318;border-color:#fecaca}
    .report-section{border-top:1px solid #eef1f7;padding-top:7px;margin-top:7px}.report-section h3{font-size:11px;font-weight:600;margin:0 0 6px;color:#64748b}.report-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 8px;font-size:11px;line-height:1.45}.report-facts dt{color:#64748b}.report-facts dd{margin:0;color:#1e293b;overflow-wrap:anywhere;word-break:normal}
    .report-event{border:1px solid #e2e8f0;border-radius:7px;margin-top:5px;overflow:hidden;background:#fff}.report-event summary{cursor:pointer;list-style:none;padding:6px 8px;font-size:11.5px;font-weight:600;color:#1e293b;background:#f8fafc;display:flex;align-items:center;gap:6px}.report-event summary:hover{background:#f1f5f9}.report-event summary::-webkit-details-marker{display:none}.report-event summary::before{content:"▸";display:inline-block;width:12px;color:#64748b;font-size:10px}.report-event[open] summary::before{content:"▾"}.report-event-type{margin-left:auto;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:600;background:#eef2ff;color:#2f5bff}.report-event[data-event-type='error'] .report-event-type{background:#fef2f2;color:#b42318}.report-event[data-event-type='network'] .report-event-type{background:#eff6ff;color:#1d4ed8}.report-event[data-event-type='performance'] .report-event-type{background:#f5f3ff;color:#6d28d9}.report-event[data-event-type='interaction'] .report-event-type{background:#ecfdf5;color:#047857}.report-event[data-event-type='custom'] .report-event-type{background:#f1f5f9;color:#475569}
    .report-json{margin:0;padding:8px 9px;max-height:300px;overflow:auto;border-top:1px solid #e2e8f0;background:#0f172a;color:#e2e8f0;font:10.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal}
    .example-message{position:fixed;z-index:10000;top:16px;left:50%;transform:translateX(-50%);max-width:min(520px,calc(100vw - 32px));padding:8px 13px;border:1px solid transparent;border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,.14);font-size:12.5px;font-weight:500;line-height:1.45;pointer-events:none}.example-message.success{color:#065f46;background:#ecfdf5;border-color:#a7f3d0}.example-message.error{color:#991b1b;background:#fef2f2;border-color:#fecaca}.example-message.info{color:#1e40af;background:#eff6ff;border-color:#bfdbfe}
    .plugin-state,.local-state{display:inline-flex;min-width:64px;justify-content:center;border-radius:999px;padding:2px 8px;background:#f1f5f9;color:#475569;font-size:11px;font-weight:600;border:1px solid #e2e8f0}.plugin-state[data-state='enabled']{background:#ecfdf5;color:#047857;border-color:#a7f3d0}.plugin-state[data-state='failed']{background:#fef2f2;color:#b42318;border-color:#fecaca}.plugin-state[data-state='loading']{background:#eff6ff;color:#1d4ed8;border-color:#bfdbfe}
    .media-stage{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px}.media-stage img{max-width:150px;max-height:84px;border-radius:6px}.event-catalog{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 12px;font-size:12.5px;color:#334155}.event-catalog strong{color:#0f172a}
    .click-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.click-case{border:1px solid #e2e7f0;border-radius:9px;padding:11px 12px;background:#fff}.click-case h3{margin:0 0 4px;font-size:13.5px;color:#0f172a}.click-layer{border:1px dashed #8da8eb;border-radius:7px;padding:9px;margin-top:8px;background:#f4f7ff}.click-layer.inner{margin-top:7px;border-color:#d9a64c;background:#fffbeb}.click-leaf{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:7px;padding:7px 9px;border:1px solid #d5dce8;border-radius:6px;background:#fff;font-size:12px}.click-leaf button{min-height:28px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;padding:0 10px;cursor:pointer;font-size:12px;font-weight:500;color:#1e293b}.click-leaf button:hover:not(:disabled){background:#f8fafc;border-color:#94a3b8}
    .exposure-viewport{height:260px;overflow:auto;scrollbar-gutter:stable;border:1px solid #e2e7f0;border-radius:8px;background:#f8fafc;margin-top:10px;padding:8px}.exposure{height:88px;border:1px dashed #8da8eb;border-radius:8px;display:grid;place-items:center;text-align:center;color:#1e40af;background:#f4f7ff;font-size:12.5px;font-weight:500}.exposure-spacer{height:230px;display:grid;place-items:center;color:#94a3b8;font-size:11.5px}.exposure-state{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:0 2px 6px;font-size:11.5px;color:#64748b}
    @media(max-width:940px){.example-layout{grid-template-columns:1fr;grid-template-rows:minmax(0,3fr) minmax(220px,2fr)}.business,.log-panel{height:auto}}
    @media(max-width:720px){.business{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}.sidebar{max-height:210px;border-right:0;border-bottom:1px solid #e3e7f0}.nav{grid-template-columns:repeat(2,minmax(0,1fr))}.sidebar-foot{display:none}.grid,.event-catalog,.click-grid{grid-template-columns:1fr}.card.full{grid-column:auto}.facts{grid-template-columns:1fr}.example-layout{padding:7px;gap:7px}.content{padding:12px}}
  `;
  document.head.append(style);
}

function optionValue(
  entry: ExampleCatalogEntry,
  name: "serverUrl" | "accessKey",
): string {
  const fallback =
    name === "serverUrl" ? LOCAL_TRACERA_SERVER_URL : entry.accessKey ?? "";
  try {
    return (
      localStorage.getItem(`tracera-example:${entry.id}:${name}`) || fallback
    );
  } catch {
    return fallback;
  }
}

function resolveRoot(target: string | HTMLElement): HTMLElement {
  const root =
    typeof target === "string"
      ? document.querySelector<HTMLElement>(target)
      : target;
  if (!root) throw new Error("EXAMPLE_ROOT_REQUIRED");
  return root;
}

export function mountSdkExample(
  id: string,
  runtime: ExampleRuntime = {},
  target: string | HTMLElement = "#app",
): () => void {
  const entry = exampleById(id);
  if (!entry.accessKey) throw new Error("CLIENT_EXAMPLE_ACCESS_KEY_REQUIRED");
  installStyles();
  const root = resolveRoot(target);
  root.classList.add("tracera-example-root");
  const isUniApp = runtime.platform === "uniapp";
  const supportsPlugins = !isUniApp && runtime.plugins !== false;
  const pluginMarkup =
    !supportsPlugins
      ? '<p class="muted">当前运行时不支持 Browser 插件；UniApp 不伪装 DOM、PageSpy 或录屏能力。</p>'
      : `
        <div class="facts">
          <strong>PageSpy</strong><span><span class="plugin-state" data-plugin-state="page-spy">disabled</span></span>
          <strong>录屏</strong><span><span class="plugin-state" data-plugin-state="record-screen">disabled</span></span>
        </div>
        <div class="actions section-gap">
          <button data-requires-client data-action="page-spy-enable">启用 PageSpy</button><button data-requires-client data-action="page-spy-disable">停用 PageSpy</button>
          <button data-requires-client data-action="record-screen-enable">启用录屏</button><button data-requires-client data-action="record-screen-disable">停用录屏</button>
        </div>`;
  const browserNavigationMarkup = isUniApp
    ? ""
    : `
      <button data-page-link="clicks">监控 - 点击事件</button>
      <button data-page-link="resources">监控 - 资源</button>
      <button data-page-link="exposure">监控 - 曝光采集</button>`;
  const errorsMarkup = isUniApp
    ? `<article class="card"><h3>主动错误</h3><div class="actions"><button data-requires-client class="danger" data-action="handled-error">上报已处理异常</button></div><p class="muted section-gap">UniApp 示例只验证主动错误 API，不伪装 Browser 的全局错误、资源错误、白屏或录屏采集。</p></article>`
    : `<article class="card"><h3>普通错误事件</h3><div class="actions"><button data-requires-client class="danger" data-action="js-error">代码错误</button><button data-requires-client class="danger" data-action="promise-error">Promise 错误</button><button data-requires-client class="danger" data-action="console-error">console 错误</button><button data-requires-client class="danger" data-action="handled-error">上报已处理异常</button><button data-requires-client data-action="record-screen-enable">开启错误录屏</button><button data-requires-client data-action="record-screen-disable">关闭错误录屏</button><button data-requires-client class="danger" data-action="blank-screen">4 秒白屏检测</button></div></article>
      <article class="card section-gap"><h3>资源错误事件</h3><div class="actions"><button data-requires-client class="danger" data-action="bad-image">加载错误图片</button><button data-requires-client class="success" data-action="good-image">加载正常图片</button><button data-requires-client class="danger" data-action="bad-audio">加载错误音频</button><button data-requires-client class="danger" data-action="bad-video">加载错误视频</button></div><div class="media-stage" data-media-stage></div></article>
      <article class="card section-gap"><h3>有界错误压力验证</h3><div class="notice">这些按钮只验证队列与采集边界，不代表 SDK 会聚合或重试错误。</div><div class="actions"><button data-requires-client class="danger" data-action="batch-10">立即触发代码错误 10 条</button><button data-requires-client class="danger" data-action="batch-100">立即触发代码错误 100 条</button><button data-requires-client class="danger" data-action="batch-async-20">异步触发代码错误 20 条</button><button data-requires-client class="danger" data-action="batch-async-100">异步触发代码错误 100 条</button><button data-requires-client class="danger" data-action="batch-mixed-10">异步触发 reject、code、console 各 10 条</button></div></article>`;
  const requestMarkup = isUniApp
    ? `<article class="card"><h3>UniApp request</h3><div class="actions"><button data-requires-client class="success" data-action="uni-get-ok">正常请求 GET</button><button data-requires-client class="success" data-action="uni-post-ok">正常请求 POST</button><button data-requires-client class="danger" data-action="uni-get-fail">异常请求 GET</button><button data-requires-client class="danger" data-action="uni-post-fail">异常请求 POST</button><button data-requires-client class="danger" data-action="uni-business-fail">HTTP 200 业务失败</button></div></article>`
    : `<article class="card"><h3>Axios</h3><div class="actions"><button data-requires-client class="success" data-action="axios-get-ok">正常请求 GET</button><button data-requires-client class="success" data-action="axios-post-ok">正常请求 POST</button><button data-requires-client class="danger" data-action="axios-get-fail">异常请求 GET</button><button data-requires-client class="danger" data-action="axios-post-fail">异常请求 POST</button></div></article><article class="card section-gap"><h3>XHR</h3><div class="actions"><button data-requires-client class="success" data-action="xhr-get-ok">正常请求 GET</button><button data-requires-client class="success" data-action="xhr-post-ok">正常请求 POST</button><button data-requires-client class="danger" data-action="xhr-get-fail">异常请求 GET</button><button data-requires-client class="danger" data-action="xhr-post-fail">异常请求 POST</button></div></article><article class="card section-gap"><h3>Fetch</h3><div class="actions"><button data-requires-client class="success" data-action="fetch-get-ok">正常请求 GET</button><button data-requires-client class="success" data-action="fetch-post-ok">正常请求 POST</button><button data-requires-client data-action="fetch-get-slow">慢请求 GET (3.2s)</button><button data-requires-client class="danger" data-action="fetch-get-fail">异常请求 GET</button><button data-requires-client class="danger" data-action="fetch-post-fail">异常请求 POST</button><button data-requires-client class="danger" data-action="fetch-business-fail">HTTP 200 业务失败</button><button data-requires-client data-action="http-abort">Abort</button></div></article>`;
  const browserPagesMarkup = isUniApp
    ? ""
    : `<section class="page" data-page="clicks" hidden><div class="page-head"><h2>监控 - 点击事件</h2><div class="muted">验证声明式父级查找、最近节点、注册式追踪和未埋点反向用例。</div></div><div class="click-grid">
        <article class="click-case"><h3>父级声明式埋点</h3><div class="muted">点击叶子按钮，应命中外层 trackingId。</div><div class="click-layer" data-tracera-track-id="example_click_parent" data-tracera-track-name="父级追踪节点"><div class="click-leaf"><span>未埋点叶子</span><button data-requires-client data-action="click-demo">点击叶子</button></div></div></article>
        <article class="click-case"><h3>最近声明式节点</h3><div class="muted">内外层都有标记，应命中更近的内层。</div><div class="click-layer" data-tracera-track-id="example_click_outer" data-tracera-track-name="外层追踪节点">外层<div class="click-layer inner" data-tracera-track-id="example_click_inner" data-tracera-track-name="内层追踪节点"><div class="click-leaf"><span>内层叶子</span><button data-requires-client data-action="click-demo">点击内层</button></div></div></div></article>
        <article class="click-case"><h3>注册式埋点</h3><div class="muted">运行时注册父节点，并验证注销与重新注册。</div><div class="click-layer" data-registered-click><div class="click-leaf"><span>注册目标</span><button data-requires-client data-action="click-demo">点击注册节点</button></div></div><div class="actions section-gap"><button data-requires-client data-action="click-unregister">注销</button><button data-requires-client data-action="click-register">重新注册</button><span class="local-state" data-click-register-state>未注册</span></div></article>
        <article class="click-case"><h3>未埋点反向用例</h3><div class="muted">点击后不应产生 interaction/click。</div><div class="click-layer"><div class="click-leaf"><span>无追踪属性</span><button data-requires-client data-action="click-untracked">点击未埋点节点</button></div></div></article>
      </div></section>
      <section class="page" data-page="resources" hidden><div class="page-head"><h2>监控 - 资源</h2><div class="muted">本地确定性资源验证 performance/resource 与 error/resource。</div></div><article class="card"><div class="actions"><button data-requires-client class="success" data-action="resource-script-ok">正确 Script</button><button data-requires-client class="danger" data-action="resource-script-fail">错误 Script</button><button data-requires-client class="success" data-action="resource-style-ok">正确 Stylesheet</button><button data-requires-client class="danger" data-action="resource-style-fail">错误 Stylesheet</button><button data-requires-client class="success" data-action="resource-image-ok">正确网络图片</button><button data-requires-client class="danger" data-action="resource-image-fail">错误网络图片</button><button data-requires-client data-action="base64-image">Base64 图片（不产生网络资源事件）</button></div><div class="media-stage" data-resource-stage></div></article></section>
      <section class="page" data-page="exposure" hidden><div class="page-head"><h2>监控 - 曝光采集</h2><div class="muted">阈值 0.5；进入一半开始计时，离开一半或取消监听时产生曝光事件。</div></div><article class="card"><div class="actions"><button data-requires-client class="danger" data-action="exposure-clear">取消所有监听</button><button data-requires-client class="success" data-action="exposure-one-on">监听第一块</button><button data-requires-client class="danger" data-action="exposure-one-off">取消第一块</button><button data-requires-client class="success" data-action="exposure-two-on">监听第二块</button><button data-requires-client class="danger" data-action="exposure-two-off">取消第二块</button></div><div class="exposure-viewport"><div class="exposure-state"><span>在此区域内滚动</span><span>第一块 <b data-exposure-state="one">未监听</b> · 第二块 <b data-exposure-state="two">未监听</b></span></div><div class="exposure" data-exposure-target="one" data-tracera-mask>第一块曝光区域（录屏文本遮罩）</div><div class="exposure-spacer">继续向下滚动</div><div class="exposure" data-exposure-target="two">第二块曝光区域</div><div class="exposure-spacer">滚过目标以结束曝光</div></div></article></section>`;
  root.innerHTML = `
    <main class="app-shell">
      <div class="example-layout">
        <section class="business">
          <aside class="sidebar"><div class="brand"><svg class="brand-mark" viewBox="0 0 240 240" aria-hidden="true"><defs><linearGradient id="tracera-sdk-brand-grad" x1="0" y1="0" x2="240" y2="240" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#2F5BFF"/><stop offset="100%" stop-color="#1E40AF"/></linearGradient></defs><rect width="240" height="240" rx="56" fill="url(#tracera-sdk-brand-grad)"/><path d="M48 58H158L140 88H48Z" fill="#FFFFFF"/><path d="M100 100H132V188L100 168Z" fill="#FFFFFF" fill-opacity="0.92"/><circle cx="178" cy="73" r="15" fill="#FFFFFF" fill-opacity="0.72"/></svg><div class="brand-copy"><strong>Tracera SDK</strong><span>${html(entry.title)} 采集示例</span></div></div>
            <nav class="nav">
              <button class="active" data-page-link="home">首页</button>
              <button data-page-link="errors">监控 - 错误</button>
              <button data-page-link="requests">监控 - 请求</button>
              <button data-page-link="page-view">监控 - 页面跳转</button>
              ${browserNavigationMarkup}
            </nav><div class="sidebar-foot">接入 ID<span class="mono">${html(entry.accessKey)}</span></div>
          </aside>
          <div class="content">
            <section class="page" data-page="home"><div class="page-head"><h2>首页</h2><div class="muted">示例打开后立即挂载 SDK；上报失败不会影响页面业务。</div></div><div class="grid">
              <article class="card"><h3>Admin 创建参数</h3><div class="facts"><strong>应用名称</strong><span class="mono">SDK Example ${html(entry.title)}</span><strong>项目类型</strong><span class="mono">${html(entry.projectType)}</span><strong>环境</strong><span class="mono">development</span><strong>服务名</strong><span class="mono">sdk-example-${html(entry.id)}</span><strong>接入 ID</strong><span class="mono">${html(entry.accessKey)}</span></div></article>
              <article class="card"><h3>运行状态</h3><div class="status" data-status>正在初始化 SDK…</div><div class="facts"><strong>Core</strong><span data-core-state>--</span><strong>Client ID</strong><span class="mono" data-client-id>--</span><strong>Session ID</strong><span class="mono" data-session-id>--</span><strong>View ID</strong><span class="mono" data-view-id>--</span><strong>队列</strong><span data-queue>--</span><strong>Beacon</strong><span data-beacon>--</span><strong>SDK 诊断</strong><span data-sdk-diagnostics>--</span></div></article>
              <article class="card full"><h3>本地接入配置</h3><div class="grid"><div class="field"><label for="server-url">SDK serverUrl</label><input id="server-url" value="${html(optionValue(entry, "serverUrl"))}"></div><div class="field"><label for="access-key">Access Key</label><input id="access-key" value="${html(optionValue(entry, "accessKey"))}"></div></div><div class="actions"><button class="primary" data-action="mount">挂载 SDK</button><button data-action="unmount">卸载 SDK</button><button data-action="defaults">恢复本地默认值</button><button data-requires-client data-action="flush">立即 flush</button><button data-requires-client data-action="custom">自定义事件</button><button data-requires-client data-action="metric">自定义指标</button></div></article>
              <article class="card"><h3>身份与会话</h3><div class="actions"><button data-requires-client data-action="identity">设置用户与标签</button><button data-requires-client data-action="anonymous">恢复匿名身份</button><button data-requires-client data-action="session">重置 Session</button><button data-requires-client class="primary" data-action="diagnosis-journey">访问诊断全流程演练</button></div></article>
              <article class="card"><h3>官方插件</h3>${pluginMarkup}</article>
              <article class="card full"><h3>标准事件目录</h3><div class="event-catalog"><span><strong>view</strong>：页面与停留</span><span><strong>error</strong>：错误事实</span><span><strong>interaction</strong>：点击、曝光</span><span><strong>network</strong>：请求事实</span><span><strong>performance</strong>：资源与体验</span><span><strong>custom</strong>：业务扩展事件</span></div></article>
            </div></section>
            <section class="page" data-page="errors" hidden><div class="page-head"><h2>监控 - 错误</h2><div class="muted">验证当前运行时真实支持的错误采集入口。</div></div>${errorsMarkup}</section>
            <section class="page" data-page="requests" hidden><div class="page-head"><h2>监控 - 请求</h2><div class="muted">验证正常、HTTP 异常、业务失败与中止事实。</div></div>${requestMarkup}</section>
            <section class="page" data-page="page-view" hidden><div class="page-head"><h2>监控 - 页面跳转</h2><div class="muted">每次菜单切换只由一个路由权威产生一个 page_view；离开时产生同一 View 的 page_end。</div></div><article class="card"><div class="notice">Browser 自动路由采集与框架显式适配互斥。查询串不参与框架 route 聚合，Hash 路由由 Browser 自动采集保留。</div><div class="actions"><button data-requires-client data-action="route">切换逻辑路由</button><button data-requires-client data-action="session">重置 Session</button></div></article></section>
            ${browserPagesMarkup}
          </div>
        </section>
        <aside class="log-panel"><div class="log-head"><div class="log-title"><h2>实时上报内容</h2><button class="clear-reports" data-action="clear-reports">清空</button></div></div><div class="report-list" data-report-list><div class="report-empty" data-report-empty>暂无上报记录</div></div></aside>
      </div>
    </main>`;

  const status = root.querySelector<HTMLElement>("[data-status]")!;
  const reportList = root.querySelector<HTMLElement>("[data-report-list]")!;
  const serverInput = root.querySelector<HTMLInputElement>("#server-url")!;
  const keyInput = root.querySelector<HTMLInputElement>("#access-key")!;
  const mountButton = root.querySelector<HTMLButtonElement>("[data-action='mount']")!;
  const unmountButton = root.querySelector<HTMLButtonElement>("[data-action='unmount']")!;
  const defaultsButton = root.querySelector<HTMLButtonElement>("[data-action='defaults']")!;
  const message = document.createElement("div");
  message.className = "example-message info";
  message.setAttribute("role", "status");
  message.setAttribute("aria-live", "polite");
  message.hidden = true;
  document.body.append(message);
  let active: ExampleClientFactoryResult | null = null;
  let runtimeDispose: (() => void | PromiseLike<void>) | undefined;
  let mounting = false;
  let disposed = false;
  let sequence = 0;
  let generation = 0;
  let reportSequence = 0;
  let messageTimer: ReturnType<typeof setTimeout> | undefined;
  let registeredClickActive = false;
  const activeExposures = new Set<"one" | "two">();
  const localDisposers = new Set<() => void>();
  const pendingCollectStatusSetters: Array<
    (text: string, tone: "ok" | "error") => void
  > = [];
  const pendingExampleTimers = new Set<ReturnType<typeof setTimeout>>();
  const pluginStates = new Map<PluginName, PluginState>([
    ["page-spy", "disabled"],
    ["record-screen", "disabled"],
  ]);
  const pluginDisposers = new Map<PluginName, () => void>();

  const showMessage = (
    content: string,
    kind: MessageKind = "success",
    durationMs = 1_800,
  ) => {
    if (messageTimer !== undefined) clearTimeout(messageTimer);
    message.textContent = content;
    message.className = `example-message ${kind}`;
    message.hidden = false;
    messageTimer = setTimeout(() => {
      message.hidden = true;
      messageTimer = undefined;
    }, durationMs);
  };
  const showCommandResult = (result: CommandResult, acceptedText: string) => {
    if (result.status === "accepted") {
      showMessage(acceptedText);
      return true;
    }
    showMessage(`操作未执行：${result.reason}`, "error");
    return false;
  };
  const scheduleExampleTask = (task: () => void, delayMs: number) => {
    const timer = setTimeout(() => {
      pendingExampleTimers.delete(timer);
      task();
    }, delayMs);
    pendingExampleTimers.add(timer);
  };
  const cancelExampleTasks = () => {
    for (const timer of pendingExampleTimers) clearTimeout(timer);
    pendingExampleTimers.clear();
    root.style.display = "";
  };
  const renderClickRegistrationState = () => {
    const state = root.querySelector<HTMLElement>("[data-click-register-state]");
    if (state) state.textContent = registeredClickActive ? "已注册" : "未注册";
  };
  const renderExposureState = () => {
    for (const name of ["one", "two"] as const) {
      const state = root.querySelector<HTMLElement>(
        `[data-exposure-state='${name}']`,
      );
      if (state) state.textContent = activeExposures.has(name) ? "监听中" : "未监听";
    }
  };

  const displayValue = (value: unknown): string => {
    if (typeof value === "string") return value;
    return JSON.stringify(value) ?? String(value);
  };
  const appendFacts = (
    container: HTMLElement,
    value: Readonly<Record<string, unknown>>,
  ) => {
    const list = document.createElement("dl");
    list.className = "report-facts";
    for (const [name, content] of Object.entries(value)) {
      const term = document.createElement("dt");
      term.textContent = name;
      const description = document.createElement("dd");
      description.textContent = displayValue(content);
      list.append(term, description);
    }
    container.append(list);
  };
  const renderReport = (notice: ReportNotice) => {
    root.querySelector("[data-report-empty]")?.remove();
    const request = notice.request;
    const body = JSON.stringify(request);
    const card = document.createElement("article");
    card.className = "report-card";
    card.dataset.reportCard = "";

    const head = document.createElement("header");
    head.className = "report-card-head";
    const identity = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = `第 ${++reportSequence} 次上报`;
    const metaLine = document.createElement("div");
    metaLine.className = "report-meta";
    metaLine.textContent = `${new Date(request.meta.sentAt).toLocaleTimeString()} · ${request.events.length} 个事件 · ${new TextEncoder().encode(body).byteLength} bytes`;
    identity.append(title, metaLine);
    const badges = document.createElement("div");
    badges.className = "report-badges";
    const badge = document.createElement("span");
    badge.className = "report-badge";
    badge.textContent = request.events.length > 0 ? `${request.events.length} evt` : "signal";
    badges.append(badge);
    if (!isUniApp && typeof window.fetch === "function") {
      const httpBadge = document.createElement("span");
      httpBadge.className = "report-http-badge";
      httpBadge.dataset.httpTone = "pending";
      httpBadge.textContent = "发送中…";
      badges.append(httpBadge);
      pendingCollectStatusSetters.push((text, tone) => {
        httpBadge.textContent = text;
        httpBadge.dataset.httpTone = tone;
      });
    }
    head.append(identity, badges);
    card.append(head);

    const common = document.createElement("section");
    common.className = "report-section";
    const commonTitle = document.createElement("h3");
    commonTitle.textContent = "公共数据";
    common.append(commonTitle);
    appendFacts(common, request.meta as Readonly<Record<string, unknown>>);
    card.append(common);

    if (request.pluginSignals) {
      const pluginSignals = document.createElement("section");
      pluginSignals.className = "report-section";
      const pluginTitle = document.createElement("h3");
      pluginTitle.textContent = "插件信号";
      const pluginJson = document.createElement("pre");
      pluginJson.className = "report-json";
      pluginJson.textContent = JSON.stringify(request.pluginSignals, null, 2);
      pluginSignals.append(pluginTitle, pluginJson);
      card.append(pluginSignals);
    }

    const events = document.createElement("section");
    events.className = "report-section";
    const eventsTitle = document.createElement("h3");
    eventsTitle.textContent = `事件（${request.events.length}）`;
    events.append(eventsTitle);
    request.events.forEach((event, index) => {
      const detail = document.createElement("details");
      detail.className = "report-event";
      detail.dataset.eventType = event.type;
      const summary = document.createElement("summary");
      const label = document.createElement("span");
      label.textContent = `${index + 1}. ${getTraceraEventLabelZhCn(event)}`;
      const typeTag = document.createElement("span");
      typeTag.className = "report-event-type";
      typeTag.textContent = `${event.type}/${event.name}`;
      summary.append(label, typeTag);
      const json = document.createElement("pre");
      json.className = "report-json";
      json.textContent = JSON.stringify(event, null, 2);
      detail.append(summary, json);
      events.append(detail);
    });
    card.append(events);
    reportList.append(card);
    while (reportList.querySelectorAll("[data-report-card]").length > 20) {
      reportList.querySelector("[data-report-card]")?.remove();
    }
    requestAnimationFrame(() => {
      reportList.scrollTop = reportList.scrollHeight;
    });
  };
  const renderPluginState = (name: PluginName) => {
    const node = root.querySelector<HTMLElement>(
      `[data-plugin-state='${name}']`,
    );
    const state = pluginStates.get(name) ?? "disabled";
    if (node) {
      node.textContent = state;
      node.dataset.state = state;
    }
  };
  const syncStatus = () => {
    const sdkStatus = active?.client.getStatus?.();
    const context = active?.client.getContext();
    const diagnostics = active?.client.getDiagnostics?.();
    root.querySelector<HTMLElement>("[data-core-state]")!.textContent =
      sdkStatus?.state ?? (active ? "active" : "unmounted");
    root.querySelector<HTMLElement>("[data-client-id]")!.textContent =
      context?.clientId ?? "--";
    root.querySelector<HTMLElement>("[data-session-id]")!.textContent =
      context?.sessionId ?? "--";
    root.querySelector<HTMLElement>("[data-view-id]")!.textContent =
      context?.viewId ?? "--";
    root.querySelector<HTMLElement>("[data-queue]")!.textContent = sdkStatus
      ? `${sdkStatus.queueEvents} events / ${sdkStatus.queueBytes} bytes / dropped ${sdkStatus.droppedEvents}`
      : "--";
    root.querySelector<HTMLElement>("[data-beacon]")!.textContent =
      sdkStatus?.pageEndBeacon ?? (isUniApp ? "不适用" : "--");
    const diagNode = root.querySelector<HTMLElement>("[data-sdk-diagnostics]");
    if (diagNode) {
      if (!active || !diagnostics) {
        diagNode.textContent = "--";
      } else if (diagnostics.entries.length === 0) {
        diagNode.innerHTML = '<span class="diag-pill">正常（0 条告警）</span>';
      } else {
        const summary = diagnostics.entries
          .slice(-3)
          .map((item) => `${item.code} ×${item.count}`)
          .join(" · ");
        diagNode.innerHTML = `<span class="diag-pill warn">${html(summary)}</span>`;
      }
    }
  };
  const syncLifecycleControls = () => {
    const mounted = active !== null;
    mountButton.disabled = mounted || mounting;
    unmountButton.disabled = !mounted || mounting;
    defaultsButton.disabled = mounted || mounting;
    serverInput.disabled = mounted || mounting;
    keyInput.disabled = mounted || mounting;
    root
      .querySelectorAll<HTMLButtonElement>("[data-requires-client]")
      .forEach((button) => {
        button.disabled = !mounted || mounting;
      });
    syncStatus();
  };
  const requireClient = (): CommonClient | null => {
    if (active) return active.client;
    return null;
  };
  const disablePlugin = (name: PluginName, notify = false) => {
    const wasEnabled = pluginDisposers.has(name);
    pluginDisposers.get(name)?.();
    pluginDisposers.delete(name);
    pluginStates.set(name, "disabled");
    renderPluginState(name);
    if (notify) {
      showMessage(
        wasEnabled
          ? `${name === "page-spy" ? "PageSpy" : "录屏"} 已停用`
          : `${name === "page-spy" ? "PageSpy" : "录屏"} 当前未启用`,
        wasEnabled ? "success" : "info",
      );
    }
  };
  const enablePlugin = async (
    name: PluginName,
    currentGeneration = generation,
    notify = false,
  ) => {
    const client = active?.client;
    if (!client?.use || disposed) return;
    if (pluginDisposers.has(name)) {
      if (notify)
        showMessage(
          `${name === "page-spy" ? "PageSpy" : "录屏"} 已经启用`,
          "info",
        );
      return;
    }
    pluginStates.set(name, "loading");
    renderPluginState(name);
    try {
      const plugin =
        name === "page-spy"
          ? (await import("@tracera/plugin-page-spy")).pageSpyPlugin({
              enabled: true,
            })
          : (await import("@tracera/plugin-record-screen")).recordScreenPlugin({
              recordCanvas: true,
            });
      if (!active || active.client !== client || currentGeneration !== generation)
        return;
      const result = client.use(plugin);
      if (!result.ok) throw new Error(result.reason);
      pluginDisposers.set(name, result.dispose);
      pluginStates.set(name, "enabled");
      if (notify)
        showMessage(`${name === "page-spy" ? "PageSpy" : "录屏"} 已启用`);
    } catch {
      pluginStates.set(name, "failed");
      if (notify)
        showMessage(
          `${name === "page-spy" ? "PageSpy" : "录屏"} 启用失败`,
          "error",
        );
    } finally {
      renderPluginState(name);
    }
  };
  const dispose = async (notify = false) => {
    generation += 1;
    cancelExampleTasks();
    for (const disposeListener of localDisposers) disposeListener();
    localDisposers.clear();
    for (const name of ["page-spy", "record-screen"] as const)
      disablePlugin(name);
    try {
      await runtimeDispose?.();
    } catch {
      // Host cleanup failures cannot block SDK teardown.
    }
    runtimeDispose = undefined;
    if (active) await active.client.destroy();
    active = null;
    registeredClickActive = false;
    activeExposures.clear();
    renderClickRegistrationState();
    renderExposureState();
    status.textContent = "SDK 已卸载；可修改参数后重新挂载。";
    status.dataset.statusTone = "muted";
    syncLifecycleControls();
    if (notify) showMessage("SDK 已卸载");
  };
  const mount = async (notify = false) => {
    if (active || mounting || disposed) return;
    mounting = true;
    const currentGeneration = ++generation;
    syncLifecycleControls();
    const serverUrl = serverInput.value.trim();
    const accessKey = keyInput.value.trim();
    try {
      localStorage.setItem(`tracera-example:${entry.id}:serverUrl`, serverUrl);
      localStorage.setItem(`tracera-example:${entry.id}:accessKey`, accessKey);
    } catch {
      // The runnable example still works when browser storage is unavailable.
    }
    const options: TraceraOptions = {
      serverUrl,
      accessKey,
      environment: "development",
      session: {
        scope: `sdk-example-${entry.id}`,
      },
      integrations: {
        pageView: runtime.reportRoute ? false : true,
        performance: { navigation: true, resource: true, webVitals: true },
        blankScreen: { intervalMs: 1_000, maxDurationMs: 30_000 },
      },
      hooks: {
        resolvePageIdentity({ route, pageUrl }) {
          const path = (route ?? (pageUrl ? new URL(pageUrl).pathname : "")).split(/[?#]/u, 1)[0];
          const prefix = "/" + entry.id + "/";
          if (!path?.startsWith(prefix)) return;
          const page = path.slice(prefix.length);
          if (/^manual-\d+$/u.test(page)) return { key: prefix + "manual-:id", name: "示例详情" };
          if (page === "home") return { key: prefix + "home", name: "示例首页" };
          if (page === "products") return { key: prefix + "products", name: "商品列表" };
          if (page === "cart") return { key: prefix + "cart", name: "购物车" };
          if (page === "checkout") return { key: prefix + "checkout", name: "结账页" };
          if (page === "orders") return { key: prefix + "orders", name: "订单中心" };
        },
        async checkRequest(context) {
          if (
            context.transportState !== "completed" ||
            context.status === null ||
            context.status < 200 ||
            context.status > 399
          ) {
            return { outcome: "failure" };
          }
          if (new URL(context.url).pathname === EXAMPLE_ROUTE.businessFailure) {
            const body = await context.readBody();
            return {
              outcome: "failure",
              message: body
                ? "HTTP 200 response rejected by example business rule"
                : "Example business rule rejected the response",
            };
          }
          return { outcome: "success" };
        },
      },
      tags: { exampleId: entry.id, exampleRuntime: entry.runtime },
    };
    try {
      if (!isUniApp && typeof window.fetch === "function") {
        const normalizedBase = serverUrl.replace(/\/+$/u, "");
        const collectEndpoint = normalizedBase.endsWith("/api")
          ? `${normalizedBase}/collect`
          : `${normalizedBase}/api/collect`;
        const nativeFetch = window.fetch.bind(window);
        const observedFetch: typeof window.fetch = async (input, init) => {
          const requestUrl =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const method = (
            init?.method ??
            (typeof Request !== "undefined" && input instanceof Request
              ? input.method
              : "GET")
          ).toUpperCase();
          const isCollectPost =
            method === "POST" && requestUrl.split("?", 1)[0] === collectEndpoint;
          if (!isCollectPost) {
            return nativeFetch(input, init);
          }
          const settle = pendingCollectStatusSetters.shift();
          try {
            const response = await nativeFetch(input, init);
            settle?.(`HTTP ${response.status}`, response.ok ? "ok" : "error");
            return response;
          } catch (error) {
            settle?.("网络失败", "error");
            throw error;
          }
        };
        window.fetch = observedFetch;
        localDisposers.add(() => {
          if (window.fetch === observedFetch) {
            window.fetch = nativeFetch;
          }
          pendingCollectStatusSetters.length = 0;
        });
      }
      active = runtime.createClient?.(options) ?? {
        client: createTracera(options),
      };
      const cleanup =
        runtime.install && isBrowserClient(active.client)
          ? runtime.install(active.client)
          : undefined;
      runtimeDispose = cleanup ?? active.dispose;
      if (active.client.on) {
        localDisposers.add(
          active.client.on(TRACERA_CLIENT_EVENT.REPORT, renderReport),
        );
      }
      const registered = root.querySelector<Element>("[data-registered-click]");
      if (registered && active.client.clickRegister) {
        registeredClickActive = active.client.clickRegister(registered, {
          id: "example_registered_click",
          name: "注册式示例点击",
          attributes: { exampleId: entry.id },
        }).status === "accepted";
        renderClickRegistrationState();
      }
      status.textContent = "SDK 已挂载";
      delete status.dataset.statusTone;
      if (
        runtime.reportRoute &&
        !runtime.initialRouteReported &&
        isBrowserClient(active.client)
      ) {
        runtime.reportRoute(active.client, `/${entry.id}/home`);
      } else if (isUniApp) {
        active.client.reportPageView({ route: `/${entry.id}/home` });
      }
      if (supportsPlugins) {
        void enablePlugin("record-screen", currentGeneration);
        void enablePlugin("page-spy", currentGeneration);
      }
      if (notify) showMessage("SDK 已挂载");
    } catch {
      if (active) await dispose();
      status.textContent = "SDK 初始化失败，请检查地址、密钥或活动实例。";
      status.dataset.statusTone = "error";
      if (notify) showMessage("SDK 初始化失败", "error");
    } finally {
      mounting = false;
      syncLifecycleControls();
    }
  };

  const reportExampleRoute = (route: string) => {
    const client = requireClient();
    if (!client) return;
    if (runtime.reportRoute && isBrowserClient(client)) {
      history.pushState({}, "", route);
      runtime.reportRoute(client, route);
    } else if (isUniApp) {
      client.reportPageView({ route, attributes: { exampleId: entry.id } });
    } else {
      history.pushState({}, "", route);
    }
  };

  const observeRequest = (_label: string, promise: Promise<number>) => {
    void promise.catch(() => undefined);
  };
  const hostRequest = (
    label: string,
    transport: "axios" | "xhr" | "fetch" | "uni",
    method: "GET" | "POST",
    path: string,
  ) => {
    if (transport === "uni") {
      if (!runtime.request) {
        showMessage("当前示例没有 UniApp request 运行时", "error");
        return;
      }
      observeRequest(label, runtime.request(path, method));
      return;
    }
    if (transport === "axios") {
      observeRequest(
        label,
        axios({
          url: path,
          method,
          ...(method === "POST" ? { data: { source: "axios-example" } } : {}),
          validateStatus: () => true,
        }).then((response) => response.status),
      );
      return;
    }
    if (transport === "xhr") {
      observeRequest(
        label,
        new Promise<number>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open(method, path);
          xhr.setRequestHeader("content-type", "application/json");
          xhr.onload = () => resolve(xhr.status);
          xhr.onerror = () => reject(new Error("XHR_FAILED"));
          xhr.send(method === "POST" ? JSON.stringify({ source: "xhr-example" }) : null);
        }),
      );
      return;
    }
    observeRequest(
      label,
      fetch(path, {
        method,
        ...(method === "POST"
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ source: "fetch-example" }),
            }
          : {}),
      }).then((response) => response.status),
    );
  };

  const triggerCodeErrors = (count: number, spacingMs: number) => {
    for (let index = 0; index < count; index += 1) {
      scheduleExampleTask(() => {
        window.dispatchEvent(
          new ErrorEvent("error", {
            error: new Error(`Bounded example code error ${index + 1}/${count}`),
            message: `Bounded example code error ${index + 1}/${count}`,
          }),
        );
      }, index * spacingMs);
    }
  };

  const appendMedia = (kind: "img" | "audio" | "video", succeeds: boolean) => {
    const stage = root.querySelector<HTMLElement>(
      "[data-page]:not([hidden]) [data-media-stage], [data-page]:not([hidden]) [data-resource-stage]",
    );
    if (!stage) return;
    const node = document.createElement(kind);
    if (node instanceof HTMLMediaElement) node.controls = true;
    node.src = succeeds
      ? "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='150' height='84'%3E%3Crect width='150' height='84' fill='%23067a46'/%3E%3Ctext x='20' y='47' fill='white'%3ETracera OK%3C/text%3E%3C/svg%3E"
      : `${EXAMPLE_ROUTE.assetFailure}?kind=${kind}&t=${Date.now()}`;
    stage.append(node);
  };

  const appendNetworkResource = (
    kind: "script" | "style" | "image",
    succeeds: boolean,
  ) => {
    const url = succeeds
      ? kind === "script"
        ? EXAMPLE_ROUTE.assetScript
        : kind === "style"
          ? EXAMPLE_ROUTE.assetStyle
          : EXAMPLE_ROUTE.assetImage
      : `${EXAMPLE_ROUTE.assetFailure}?kind=${kind}&t=${Date.now()}`;
    if (kind === "script") {
      const script = document.createElement("script");
      script.src = url;
      document.head.append(script);
      return;
    }
    if (kind === "style") {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = url;
      document.head.append(link);
      return;
    }
    const stage = root.querySelector<HTMLElement>("[data-resource-stage]");
    if (!stage) return;
    const image = document.createElement("img");
    image.alt = succeeds ? "Tracera local fixture" : "Broken local fixture";
    image.src = url;
    stage.append(image);
  };

  const onClick = (event: Event) => {
    const target = event.target as Element | null;
    const pageLink = target?.closest<HTMLButtonElement>(
      "button[data-page-link]",
    );
    if (pageLink) {
      const page = pageLink.dataset.pageLink;
      const wasActive = pageLink.classList.contains("active");
      root.querySelectorAll<HTMLElement>("[data-page]").forEach((node) => {
        node.hidden = node.dataset.page !== page;
      });
      root.querySelectorAll<HTMLElement>("[data-page-link]").forEach((node) => {
        node.classList.toggle("active", node === pageLink);
      });
      if (page && !wasActive) reportExampleRoute(`/${entry.id}/${page}`);
      return;
    }

    const button = target?.closest<HTMLButtonElement>("button[data-action]");
    if (!button) return;
    const action = button.dataset.action ?? "";
    if (action === "mount") {
      void mount(true);
      return;
    }
    if (action === "unmount") {
      void dispose(true);
      return;
    }
    if (action === "defaults") {
      serverInput.value = LOCAL_TRACERA_SERVER_URL;
      keyInput.value = entry.accessKey!;
      showMessage("已恢复本地默认配置");
      return;
    }
    if (action === "clear-reports") {
      reportList.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "report-empty";
      empty.dataset.reportEmpty = "";
      empty.textContent = "暂无上报记录";
      reportList.append(empty);
      showMessage("已清空实时上报内容");
      return;
    }

    const client = requireClient();
    if (!client) {
      showMessage("请先挂载 SDK", "error");
      return;
    }

    if (action === "custom") {
      showCommandResult(
        client.track("example_action", {
          exampleId: entry.id,
          sequence: ++sequence,
        }),
        "已提交自定义事件",
      );
      return;
    }
    if (action === "metric") {
      showCommandResult(
        client.reportMetric("example_render_duration", 42 + sequence++, {
          unit: "ms",
          attributes: { exampleId: entry.id },
        }),
        "已提交自定义性能指标",
      );
      return;
    }
    if (action === "route") {
      reportExampleRoute(`/${entry.id}/manual-${++sequence}`);
      showMessage("已切换逻辑路由");
      return;
    }
    if (action === "handled-error") {
      showCommandResult(
        client.reportError(new Error(`Manual ${entry.title} example error`), {
          attributes: { exampleId: entry.id },
        }),
        "已提交已处理异常",
      );
      return;
    }
    if (action === "js-error") {
      showMessage("已触发 JavaScript 错误测试");
      scheduleExampleTask(() => {
        throw new Error(`Example JavaScript error: ${entry.id}`);
      }, 0);
      return;
    }
    if (action === "promise-error") {
      showMessage("已触发 Promise 错误测试");
      void Promise.reject(new Error(`Example unhandled rejection: ${entry.id}`));
      return;
    }
    if (action === "console-error") {
      showMessage("已触发 console.error 测试");
      console.error(`Example console error: ${entry.id}`);
      return;
    }
    if (action === "blank-screen") {
      showMessage("白屏检测将在提示关闭后开始", "info", 800);
      scheduleExampleTask(() => {
        if (disposed) return;
        root.style.display = "none";
        scheduleExampleTask(() => {
          root.style.display = "";
        }, 4_000);
      }, 900);
      return;
    }

    const mediaAction = /^(bad|good)-(image|audio|video)$/u.exec(action);
    if (mediaAction) {
      const kind =
        mediaAction[2] === "image" ? "img" : (mediaAction[2] as "audio" | "video");
      appendMedia(kind, mediaAction[1] === "good");
      showMessage(
        `已插入${mediaAction[1] === "good" ? "正常" : "错误"}${mediaAction[2] === "image" ? "图片" : mediaAction[2] === "audio" ? "音频" : "视频"}`,
      );
      return;
    }

    const requestAction = /^(axios|xhr|fetch|uni)-(get|post)-(ok|fail)$/u.exec(
      action,
    );
    if (requestAction) {
      const method = requestAction[2]!.toUpperCase() as "GET" | "POST";
      const transport = requestAction[1] as "axios" | "xhr" | "fetch" | "uni";
      const succeeds = requestAction[3] === "ok";
      hostRequest(
        `${transport} ${method}`,
        transport,
        method,
        succeeds ? EXAMPLE_ROUTE.ok : EXAMPLE_ROUTE.failure,
      );
      showMessage(
        `已发起 ${transport === "uni" ? "UniApp request" : transport.toUpperCase()} ${method} ${succeeds ? "正常" : "异常"}请求`,
      );
      return;
    }
    const businessFailure = /^(fetch|uni)-business-fail$/u.exec(action);
    if (businessFailure) {
      const transport = businessFailure[1] as "fetch" | "uni";
      hostRequest(
        `${transport} business failure`,
        transport,
        "GET",
        EXAMPLE_ROUTE.businessFailure,
      );
      showMessage("已发起 HTTP 200 业务失败请求");
      return;
    }
    if (action === "fetch-get-slow") {
      hostRequest("fetch slow GET", "fetch", "GET", EXAMPLE_ROUTE.slow);
      showMessage("已发起慢请求 GET（约 3.2 秒）", "info");
      return;
    }
    if (action === "http-abort") {
      const controller = new AbortController();
      const request = fetch(EXAMPLE_ROUTE.ok, { signal: controller.signal });
      controller.abort();
      void request.catch(() => undefined);
      showMessage("已中止 Fetch 请求");
      return;
    }

    const resourceAction = /^resource-(script|style|image)-(ok|fail)$/u.exec(action);
    if (resourceAction) {
      const kind = resourceAction[1] as "script" | "style" | "image";
      const succeeds = resourceAction[2] === "ok";
      appendNetworkResource(kind, succeeds);
      showMessage(
        `已插入${succeeds ? "正确" : "错误"}${kind === "script" ? " Script" : kind === "style" ? " Stylesheet" : "网络图片"}`,
      );
      return;
    }
    if (action === "base64-image") {
      appendMedia("img", true);
      showMessage("已插入 Base64 图片；它不应产生网络资源事件");
      return;
    }

    const batchAction = /^(batch-10|batch-100|batch-async-20|batch-async-100)$/u.exec(action);
    if (batchAction) {
      const count = action.endsWith("100") ? 100 : action.endsWith("20") ? 20 : 10;
      const spacingMs = action.includes("async") ? 25 : 0;
      triggerCodeErrors(count, spacingMs);
      showMessage(`已触发 ${count} 条${spacingMs ? "异步" : "立即"}错误测试`);
      return;
    }
    if (action === "batch-mixed-10") {
      triggerCodeErrors(10, 25);
      for (let index = 0; index < 10; index += 1) {
        scheduleExampleTask(() => {
          window.dispatchEvent(
            new PromiseRejectionEvent("unhandledrejection", {
              promise: Promise.resolve(),
              reason: new Error(`Bounded rejection ${index + 1}/10`),
            }),
          );
          console.error(`Bounded console error ${index + 1}/10`);
        }, index * 25);
      }
      showMessage("已触发三类错误各 10 条的有界压力测试");
      return;
    }

    if (action === "click-demo") {
      showMessage("已触发点击事件测试");
      return;
    }
    if (action === "click-untracked") {
      showMessage("已点击未埋点节点；不应产生点击事件", "info");
      return;
    }
    if (action === "click-register" || action === "click-unregister") {
      const element = root.querySelector<Element>("[data-registered-click]");
      const method =
        action === "click-register" ? client.clickRegister : client.clickUnregister;
      if (!element || !method) {
        showMessage("当前运行时不支持注册式点击", "error");
        return;
      }
      if (action === "click-register") {
        if (registeredClickActive) {
          showMessage("注册式点击当前已启用", "info");
          return;
        }
        const result = client.clickRegister!(element, {
          id: "example_registered_click",
          name: "注册式示例点击",
          attributes: { exampleId: entry.id },
        });
        if (showCommandResult(result, "已重新注册点击节点")) {
          registeredClickActive = true;
          renderClickRegistrationState();
        }
        return;
      }
      if (!registeredClickActive) {
        showMessage("注册式点击当前未启用", "info");
        return;
      }
      const result = client.clickUnregister!(element);
      if (showCommandResult(result, "已注销注册式点击节点")) {
        registeredClickActive = false;
        renderClickRegistrationState();
      }
      return;
    }

    const exposureAction = /^exposure-(one|two)-(on|off)$/u.exec(action);
    if (exposureAction) {
      const name = exposureAction[1] as "one" | "two";
      const element = root.querySelector<Element>(
        `[data-exposure-target='${name}']`,
      );
      if (!element) return;
      if (exposureAction[2] === "on" && client.exposureObserve) {
        const result = client.exposureObserve(element, {
          id: `example_exposure_${name}`,
          name: `示例曝光区域 ${name}`,
          threshold: 0.5,
          attributes: { exampleId: entry.id },
        });
        if (showCommandResult(result, `已开始监听第${name === "one" ? "一" : "二"}块曝光区域，请滚动测试`)) {
          activeExposures.add(name);
          renderExposureState();
        }
        return;
      }
      if (exposureAction[2] === "off" && client.exposureUnobserve) {
        const result = client.exposureUnobserve(element);
        if (showCommandResult(result, `已取消第${name === "one" ? "一" : "二"}块曝光监听`)) {
          activeExposures.delete(name);
          renderExposureState();
        }
        return;
      }
    }
    if (action === "exposure-clear" && client.exposureClear) {
      if (showCommandResult(client.exposureClear(), "已取消全部曝光监听")) {
        activeExposures.clear();
        renderExposureState();
      }
      return;
    }

    if (action === "identity") {
      const user = client.setUser({
        id: `manual-user-${entry.id}`,
        name: `Manual User ${entry.id}`,
      });
      const tags = client.setTags({ manual: true, exampleId: entry.id });
      showCommandResult(
        user.status === "accepted" ? tags : user,
        "已设置用户身份与标签",
      );
      return;
    }
    if (action === "anonymous") {
      const user = client.setUser(null);
      const tags = client.setTags({ manual: null });
      showCommandResult(
        user.status === "accepted" ? tags : user,
        "已恢复匿名身份",
      );
      return;
    }
    if (action === "session") {
      showCommandResult(client.resetSession(), "已重置 Session");
      return;
    }
    if (action === "diagnosis-journey") {
      const journeyBtn = button;
      journeyBtn.disabled = true;
      const runGeneration = generation;
      const waitStep = (ms: number) =>
        new Promise<boolean>((resolve) => {
          scheduleExampleTask(() => {
            resolve(!disposed && runGeneration === generation && Boolean(active));
          }, ms);
        });
      void (async () => {
        try {
          showMessage("正在执行访问诊断全流程演练（约 9 秒）…", "info", 3_000);
          client.setUser(null);
          client.resetSession();
          if (supportsPlugins && pluginStates.get("record-screen") !== "enabled") {
            await enablePlugin("record-screen", runGeneration, false);
          }
          const firstSessionId = client.getContext().sessionId;
          reportExampleRoute(`/${entry.id}/products`);
          client.track("browse_catalog", { category: "featured" });
          hostRequest("journey catalog GET", "fetch", "GET", EXAMPLE_ROUTE.ok);
          if (!(await waitStep(1_600))) return;

          reportExampleRoute(`/${entry.id}/cart`);
          if (!(await waitStep(400))) return;
          client.setUser({
            id: `diagnosis-demo-${entry.id}`,
            name: `林晓 (${entry.title})`,
          });
          client.setTags({ journey: "diagnosis-demo", exampleId: entry.id });
          for (let idx = 1; idx <= 5; idx += 1) {
            client.track("cart_adjust_qty", { step: idx });
          }
          hostRequest("journey slow quote", "fetch", "GET", EXAMPLE_ROUTE.slow);
          if (!(await waitStep(3_500))) return;

          reportExampleRoute(`/${entry.id}/checkout`);
          hostRequest("journey checkout fail", "fetch", "POST", EXAMPLE_ROUTE.failure);
          client.track("submit_order", { attempt: 1 });
          if (!(await waitStep(450))) return;
          window.dispatchEvent(
            new ErrorEvent("error", {
              error: new Error(`Checkout payment gateway timeout (${entry.id})`),
              message: `Checkout payment gateway timeout (${entry.id})`,
            }),
          );
          if (!(await waitStep(1_200))) return;
          await client.flush();

          client.resetSession();
          const secondSessionId = client.getContext().sessionId;
          reportExampleRoute(`/${entry.id}/orders`);
          client.track("view_order_status", { retry: true });
          hostRequest("journey orders GET", "fetch", "GET", EXAMPLE_ROUTE.ok);
          if (!(await waitStep(1_300))) return;
          reportExampleRoute(`/${entry.id}/home`);
          await client.flush();

          status.textContent = `演练完成 · 用户 diagnosis-demo-${entry.id} · 会话 ${firstSessionId} / ${secondSessionId}`;
          showMessage("访问诊断全流程演练已完成并上报", "success", 3_500);
        } finally {
          journeyBtn.disabled = false;
          syncLifecycleControls();
        }
      })();
      return;
    }
    if (action === "flush") {
      showMessage("已触发 flush", "info");
      void client.flush();
      return;
    }
    if (action === "page-spy-enable") {
      void enablePlugin("page-spy", generation, true);
      return;
    }
    if (action === "page-spy-disable") {
      disablePlugin("page-spy", true);
      return;
    }
    if (action === "record-screen-enable") {
      void enablePlugin("record-screen", generation, true);
      return;
    }
    if (action === "record-screen-disable") {
      disablePlugin("record-screen", true);
    }
  };

  root.addEventListener("click", onClick);
  const statusTimer = setInterval(syncStatus, 500);
  renderClickRegistrationState();
  renderExposureState();
  syncLifecycleControls();
  void mount();
  return () => {
    if (disposed) return;
    disposed = true;
    clearInterval(statusTimer);
    if (messageTimer !== undefined) clearTimeout(messageTimer);
    message.remove();
    root.removeEventListener("click", onClick);
    void dispose();
  };
}

export function browserFactory(
  options: TraceraOptions,
): ExampleClientFactoryResult {
  return { client: createTracera(options) };
}

export function frameworkAttributes(framework: string): JsonObject {
  return { framework, example: true };
}
