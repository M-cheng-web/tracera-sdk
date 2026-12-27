---
name: tracera-application-sdk
description: 扫描现有业务项目，提出并在确认后完成同目录 Tracera 应用 SDK 的安全接入或升级；不用于系统主机 Agent 或 Tracera 服务端部署。
---

# Tracera Application SDK

同目录 SDK 文件是本次唯一安装输入。先读取目标项目最近的 `AGENTS.md`、工作区状态、包管理器、框架与版本、路由和 SSR/客户端边界、初始化与销毁入口、HTTP 封装、登录用户生命周期、现有监控、环境变量、测试和部署方式。此阶段只读，不修改文件、安装依赖或发送 Telemetry。

向用户简要报告识别结果，并询问期望接入风格：安全最小接入（推荐）、标准诊断接入或增强现场能力。随后给出具体方案，至少列出 SDK 在项目中的稳定相对存放位置、需要修改的文件、初始化和销毁 owner、`serverUrl + accessKey` 来源、PV owner、自动采集开关、隐私风险、验证命令和回退方式。每个建议埋点事件必须逐项写清稳定事件 code、中文含义、目标相对文件、真实触发时机，以及它是中间路径步骤还是已确认完成态；写入前要求用户确认这些业务含义。缺少接入凭据或业务含义时明确询问，不能虚构。

## 多端运行域隔离与凭据边界

Tracera 1.0 支持 5 个独立应用运行域：`web`、`wechat_miniapp`、`wechat_minigame`、`ios`、`android`。每个运行域必须在 Tracera 中创建独立应用并绑定各自的 `accessKey`（请求头 `X-Tracera-Access-Key`）；多端复用同一套代码的工程（例如 UniApp / Taro 同时产出 H5 与微信小程序）必须按构建期条件编译（`// #ifdef H5` / `// #ifdef MP-WEIXIN` 或 `process.env.TARO_ENV`）分别复用 `@tracera/browser` 与 `@tracera/wechat-miniapp` 并映射到不同应用的 `accessKey`，禁止混用跨运行域凭据。对于支付宝/抖音/百度/快手/鸿蒙小程序、UniApp App-Plus / UniApp X 原生壳与 Taro RN，直接明确告知当前不在 Tracera 1.0 官方支持范围内，严禁伪造适配器。

符号表与 SourceMap 上传必须使用独立生成的 `TRACERA_SYMBOL_KEY`（`sym_...`，请求头 `X-Tracera-Symbol-Key`），严禁将客户端运行时 `accessKey` 用于 CI/CD 符号上传，也不得把 `TRACERA_SYMBOL_KEY` 写入前端产物或客户端二进制。

## 采集边界与业务语义

普通浏览器页面没有框架路由 owner 时可以使用 SDK 自动 PV；React/Vue/Nuxt/Next 或自定义路由已经报告完成页面事实时必须关闭核心自动 PV（`integrations.pageView: false`），保证一个页面只产生一个 PV。SSR 框架（Next.js / Nuxt）只能在浏览器客户端边界初始化，禁止在服务端渲染阶段执行 SDK 初始化。Electron 只能接入 Renderer，不能把浏览器 SDK 放入 Main Process。Resource Timing 默认关闭，不得自行开启；只有用户明确同意，并说明采样、URL 排除、隐私和数据量边界后才允许启用。PageSpy、录屏、白屏和其他现场能力也必须单独获得明确同意。

建议的自定义事件只描述已经完成、可行动、名称稳定且低基数的业务事实，例如登录成功、搜索完成、提交完成或订单状态变化。不要为生命周期回调和内部步骤制造多个产品事件，不要遍历所有 DOM 自动埋点。认证后设置业务用户，退出时清理；不得采集密码、Token、Cookie、完整敏感 Header/Body 或其他无关个人信息。

页面命名应复用业务路由元数据或文件路由模板。只读扫描动态段、嵌套路由和目录中的不同页面，给出「实际地址 → 稳定标识 → 可选显示名」及对应文件供用户确认。Browser（含 UniApp/Taro H5）与微信小程序（含 UniApp `mp-weixin` / Taro `weapp`）项目确认后在业务仓的 `hooks.resolvePageIdentity` 返回 `{ key, name }`；无法识别的地址返回 `undefined`。以声明的路由模板合并动态实例，保留真实访问地址，避免在标识或名称中写入订单号、用户信息、查询参数或机器文件路径。验收覆盖两次不同实例访问及其各自的明细。Apple 与 Android 原生端由宿主调用 `screenView(name)` 上报屏幕名。

埋点事件设计必须先扫描路由、表单提交、成功回调和稳定业务状态，给出少量稳定的事件名，并明确哪些事实只是中间行为、哪些事实代表已经确认的业务完成态。按钮点击只能证明点击发生，不能替代提交成功、申请成功或订单完成。不要为配合 Tracera 再创建一套事件分组或路径配置；平台会在用户提问时基于真实事件 code 临时解释步骤。Browser/H5 已自动冻结标准 UTM 首触渠道，不增加手写渠道参数或复制完整 URL Query；发现推广入口时只建议标准 UTM 链接。验证时至少覆盖一个带 UTM 的新 Session、后续无 UTM 页面、一个明确完成事件，以及认证后的业务用户 ID。

## 审批、修改与离线验证闭环

在用户明确批准方案后才执行修改。把 SDK 文件保存到项目内稳定、可提交或可被构建系统可靠取得的相对目录，不能让 `package.json`、Gradle、Swift Package 或脚本引用下载目录的绝对路径。保持宿主返回值、Promise、异常、回调顺序、`this`、axios/fetch interceptor 和既有重试语义；采集失败不得阻断正常业务。保留项目已有未相关修改，不做全仓格式化。

在向目标环境发送真实流量前，先用 `POST <serverUrl>/collect-verify`（携带 `X-Tracera-Access-Key` 与符合协议的样例载荷）执行零写入 Dry-Run 探活：验证 `authOk`、`licenseState`、`protocolErrors` 与 `capabilityIssues`，确认接入配置无误且不消耗每日配额、不写入业务库、不污染拒绝环。同时在接入自检清单中确认两项排障必需配置：① 已按当前发布版本传入稳定的 `appVersion`（Web/小程序显式配置；原生 iOS/Android 默认自动读取安装包版本）；② 若需从前端失败请求穿透后端日志，后端已返回 `x-request-id` / `traceparent`（或 `traceresponse`），且浏览器跨域接口已显式暴露 `Access-Control-Expose-Headers: x-request-id, traceparent, traceresponse`。

完成后执行项目现有的类型检查、lint、测试和构建，并检查没有重复初始化、重复 PV、未释放监听器或意外生产上报。获得用户对目标环境的明确授权后，还要通过真实 SDK 运行结果分别确认事件、Session、业务用户和首触归因已经进入 Tracera；本地 `accepted`、Mock 或构建成功都不能替代这项服务端证据。没有用户明确授权时只做本地静态/构建验证与 `collect-verify` 校验，不向真实生产环境发送测试数据。升级时先识别已安装版本、现有配置和本地制品路径，展示差异并再次确认；验证成功前不删除旧制品或回退证据。

证据表述必须准确：构建、Mock、Dry-Run 探活、开发者工具、模拟器、真机和真实业务端到端是不同等级。只报告本次实际执行并观察到的结果。
