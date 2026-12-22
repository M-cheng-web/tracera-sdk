import {
  createTraceraUniApp,
  type UniLike,
  type UniRequestResult,
} from "@tracera/uniapp";
import { mountSdkExample } from "../../shared/src/playground";

type UniCallbacks = Readonly<{
  success?: (result: UniRequestResult) => void;
  fail?: (result: UniRequestResult) => void;
}>;

const storage = new Map<string, unknown>();
const uni: UniLike = {
  request(rawOptions) {
    const options = rawOptions as Record<string, unknown> & UniCallbacks;
    const controller = new AbortController();
    const url = String(options.url || "");
    const method = String(options.method || "GET");
    const headers = (options.header || {}) as Record<string, string>;
    const body = options.data === undefined
      ? undefined
      : typeof options.data === "string"
        ? options.data
        : JSON.stringify(options.data);
    const requestInit: RequestInit = {
      method,
      headers,
      signal: controller.signal,
      ...(body === undefined ? {} : { body }),
    };
    void fetch(url, requestInit)
      .then(async (response) => {
        const text = await response.text();
        let data: unknown = text;
        try { data = text ? JSON.parse(text) : null; } catch { /* text body */ }
        options.success?.({
          statusCode: response.status,
          data,
          header: Object.fromEntries(response.headers.entries()),
        });
      })
      .catch((error: unknown) => {
        options.fail?.({ errMsg: error instanceof Error ? error.message : String(error) });
      });
    return { abort: () => controller.abort() };
  },
  getStorageSync: (key) => storage.get(key),
  setStorageSync: (key, value) => storage.set(key, value),
  getSystemInfoSync: () => ({
    platform: "h5",
    deviceType: "desktop",
    model: "browser-fixture",
    system: navigator.platform,
    screenWidth: window.screen.width,
    screenHeight: window.screen.height,
  }),
};

function uniRequestStatus(
  path: string,
  method: "GET" | "POST",
): Promise<number> {
  return new Promise((resolve, reject) => {
    uni.request({
      url: new URL(path, location.origin).toString(),
      method,
      ...(method === "POST" ? { data: { source: "uniapp-example" } } : {}),
      success: (result: UniRequestResult) => resolve(result.statusCode ?? 0),
      fail: (result: UniRequestResult) => reject(new Error(result.errMsg || "UNI_REQUEST_FAILED")),
    });
  });
}

mountSdkExample("uniapp", {
  platform: "uniapp",
  createClient(options) {
    if (!options.accessKey) {
      throw new Error("CLIENT_EXAMPLE_ACCESS_KEY_REQUIRED");
    }
    return {
      client: createTraceraUniApp({
        uni,
        serverUrl: options.serverUrl,
        accessKey: options.accessKey,
        ...(options.environment ? { environment: options.environment } : {}),
        ...(options.session ? { session: options.session } : {}),
        ...(options.tags ? { tags: options.tags } : {}),
        ...(options.batch ? { batch: options.batch } : {}),
        ...(options.hooks
          ? {
              hooks: {
                ...(options.hooks.checkRequest
                  ? { checkRequest: options.hooks.checkRequest }
                  : {}),
                ...(options.hooks.beforeEvent
                  ? { beforeEvent: options.hooks.beforeEvent }
                  : {}),
              },
            }
          : {}),
      }),
    };
  },
  request: uniRequestStatus,
});
