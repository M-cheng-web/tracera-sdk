import {
  createTraceraWeChatMiniGame,
  wrapRequest,
} from "@tracera/wechat-miniapp";

const serverUrl =
  typeof __TRACERA_PROBE_SERVER_URL__ === "string" &&
  __TRACERA_PROBE_SERVER_URL__.length > 0
    ? __TRACERA_PROBE_SERVER_URL__
    : "https://tracera.example.com/api";
const accessKey =
  typeof __TRACERA_PROBE_ACCESS_KEY__ === "string" &&
  __TRACERA_PROBE_ACCESS_KEY__.length > 0
    ? __TRACERA_PROBE_ACCESS_KEY__
    : "replace-with-application-access-key";
const marker =
  typeof __TRACERA_PROBE_MARKER__ === "string" &&
  __TRACERA_PROBE_MARKER__.length > 0
    ? __TRACERA_PROBE_MARKER__
    : "minigame-example";

export const tracera = createTraceraWeChatMiniGame({
  serverUrl,
  accessKey,
  environment: "development",
  appVersion: "1.0.0",
});

export const request =
  tracera.getStatus().requestInstrumentation === "readonly_host"
    ? wrapRequest(tracera, wx.request.bind(wx))
    : wx.request.bind(wx);

function triggerMiniGameHandledError(probeMarker: string): Error {
  const err = new Error(`TRACERA_WECHAT_MINIGAME_PROBE_ERROR_${probeMarker}`);
  err.name = "MiniGameProbeError";
  return err;
}

export async function runMiniGameAutoProbe(): Promise<void> {
  tracera.setUser({ id: `minigame-user-${marker}` });
  tracera.setTags({ channel: "wechat_minigame_example", marker });
  tracera.addBreadcrumb({
    category: "lifecycle",
    message: `minigame_boot_${marker}`,
  });
  tracera.track("minigame_probe_boot", { marker });
  tracera.reportMetric("minigame_frame_budget", 16.6, { unit: "ms" });
  tracera.reportError(triggerMiniGameHandledError(marker), {
    severity: "error",
    attributes: { scene: "minigame_auto_probe", marker },
  });

  await new Promise<void>((resolve) => {
    request({
      url: `${serverUrl.replace(/\/+$/u, "")}/healthz`,
      method: "GET",
      header: {
        "x-request-id": `wxgame-probe-req-${marker}`,
      },
      success: () => resolve(),
      fail: () => resolve(),
    });
  });

  await tracera.flush();
  console.log(
    `[tracera-minigame-probe] marker=${marker} status=${JSON.stringify(tracera.getStatus())}`,
  );
}

void runMiniGameAutoProbe();
