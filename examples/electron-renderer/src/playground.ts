import { mountSdkExample } from "../../shared/src/playground";

declare global {
  interface Window {
    traceraElectronRuntime?: Readonly<{
      renderer: true;
      electronVersion: string;
      chromeVersion: string;
    }>;
  }
}

if (window.traceraElectronRuntime?.renderer !== true) {
  throw new Error("ELECTRON_RENDERER_BRIDGE_REQUIRED");
}
document.documentElement.dataset.electronRenderer = "true";

mountSdkExample("electron-renderer", {
  reportRoute: (client, route) => client.reportPageView({ route, attributes: { runtime: "electron-renderer" } }),
});
