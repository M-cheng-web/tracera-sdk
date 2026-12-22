import { defineConfig } from "vitepress";

export default defineConfig({
  title: "Tracera SDK",
  description: "面向生产环境的 Browser、小程序与原生遥测 SDK 套件",
  base: "/tracera-sdk/",
  cleanUrls: true,
  lastUpdated: true,
  themeConfig: {
    nav: [
      { text: "指南", link: "/guide" },
      { text: "平台", link: "/platforms" },
      { text: "系统 Agent", link: "https://github.com/M-cheng-web/tracera-sdk/blob/main/agent/system/README.md" },
      { text: "API", link: "/api" },
      { text: "协议", link: "/protocol" },
      { text: "GitHub", link: "https://github.com/M-cheng-web/tracera-sdk" },
    ],
    sidebar: [
      { text: "开始接入", items: [{ text: "选择平台", link: "/platforms" }, { text: "应用 SDK", link: "/guide" }, { text: "框架与运行时", link: "/frameworks" }, { text: "插件", link: "/plugins" }, { text: "系统 Agent", link: "https://github.com/M-cheng-web/tracera-sdk/blob/main/agent/system/README.md" }] },
      { text: "SDK 参考", items: [{ text: "Client API 与 Hook", link: "/api" }, { text: "Pipeline 架构", link: "/architecture" }, { text: "本地示例", link: "/examples" }, { text: "设计背景", link: "/design-principles" }] },
      { text: "集成", items: [{ text: "线协议", link: "/protocol" }, { text: "原生可靠性与 Artifact", link: "/native" }, { text: "服务端实现与交接", link: "/server" }, { text: "限制、隐私与运维", link: "/operations" }, { text: "Suite 发布手册", link: "/releasing" }] },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/M-cheng-web/tracera-sdk" }],
    search: { provider: "local" },
  },
});
