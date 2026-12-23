import { stripControlChars } from "@tracera/internal-core";
import {
  TRACERA_RUNTIME_PLATFORM,
  type CollectMetaV2,
  type RuntimePlatform,
} from "@tracera/protocol";
import type { UniLike } from "./types";

type UniSystemMeta = Pick<CollectMetaV2, "runtimePlatform" | "framework"> &
  Partial<
    Pick<
      CollectMetaV2,
      | "deviceType"
      | "deviceModel"
      | "os"
      | "networkType"
      | "screenWidth"
      | "screenHeight"
    >
  >;

export class UnsupportedUniPlatformError extends Error {
  constructor(platform: string) {
    super(
      `uni runtime platform must be one of web, iOS, Android or WeChat MiniApp, received ${platform.slice(0, 40)}`,
    );
  }
}

function normalizeToken(value: unknown): string {
  return typeof value === "string"
    ? stripControlChars(value).trim().toLowerCase()
    : "";
}

function tokenMatches(candidate: string, values: readonly string[]): boolean {
  return (
    candidate.length > 0 &&
    values.some((value) => candidate === value || candidate.startsWith(`${value}-`))
  );
}

function isBrowserH5Environment(): boolean {
  const g = globalThis as {
    window?: unknown;
    document?: unknown;
    plus?: unknown;
    wx?: { getSystemInfoSync?: unknown };
  };
  return (
    typeof g.window !== "undefined" &&
    typeof g.document !== "undefined" &&
    typeof g.plus === "undefined" &&
    typeof g.wx?.getSystemInfoSync !== "function"
  );
}

function mapPlatform(info: Record<string, unknown>): RuntimePlatform {
  const uniPlatform = normalizeToken(info.uniPlatform);
  const platform = normalizeToken(info.platform);
  const osName = normalizeToken(info.osName);

  // 1. Prioritize authoritative UniApp compile target (`uniPlatform`) so H5 running
  // on an iOS/Android mobile browser is NEVER misdetected as native iOS/Android.
  if (uniPlatform) {
    if (tokenMatches(uniPlatform, ["web", "h5"])) {
      return TRACERA_RUNTIME_PLATFORM.WEB;
    }
    if (tokenMatches(uniPlatform, ["mp-weixin", "weixin", "wechat"])) {
      return TRACERA_RUNTIME_PLATFORM.WECHAT_MINIAPP;
    }
    if (tokenMatches(uniPlatform, ["app-ios", "ios"])) {
      return TRACERA_RUNTIME_PLATFORM.IOS;
    }
    if (tokenMatches(uniPlatform, ["app-android", "android"])) {
      return TRACERA_RUNTIME_PLATFORM.ANDROID;
    }
    if (tokenMatches(uniPlatform, ["app", "app-plus", "app-harmony"])) {
      if (tokenMatches(osName, ["ios"]) || tokenMatches(platform, ["ios"])) {
        return TRACERA_RUNTIME_PLATFORM.IOS;
      }
      if (
        tokenMatches(osName, ["android"]) ||
        tokenMatches(platform, ["android"])
      ) {
        return TRACERA_RUNTIME_PLATFORM.ANDROID;
      }
    }
  }

  // A known compile target that is not supported must never be guessed from the
  // phone's OS: servers bind an application to its first reported platform.
  if (uniPlatform) throw new UnsupportedUniPlatformError(uniPlatform);

  // 2. When uniPlatform is omitted, distinguish H5 DOM runtime before inspecting OS fields.
  const secondary = [platform, osName].filter(Boolean);
  if (secondary.some((candidate) => tokenMatches(candidate, ["web", "h5"]))) {
    return TRACERA_RUNTIME_PLATFORM.WEB;
  }
  if (
    secondary.some((candidate) =>
      tokenMatches(candidate, ["mp-weixin", "weixin", "wechat"]),
    )
  ) {
    return TRACERA_RUNTIME_PLATFORM.WECHAT_MINIAPP;
  }
  if (isBrowserH5Environment()) {
    return TRACERA_RUNTIME_PLATFORM.WEB;
  }
  if (
    secondary.some((candidate) => tokenMatches(candidate, ["app-ios", "ios"]))
  ) {
    return TRACERA_RUNTIME_PLATFORM.IOS;
  }
  if (
    secondary.some((candidate) =>
      tokenMatches(candidate, ["app-android", "android"]),
    )
  ) {
    return TRACERA_RUNTIME_PLATFORM.ANDROID;
  }

  throw new UnsupportedUniPlatformError("unknown");
}

export function systemMeta(uni: UniLike): UniSystemMeta {
  const readInfo = () => {
    try {
      return typeof uni.getSystemInfoSync === "function"
        ? uni.getSystemInfoSync()
        : undefined;
    } catch {
      throw new UnsupportedUniPlatformError("unreadable system info");
    }
  };
  const rawInfo = readInfo();
  const info: Record<string, unknown> =
    rawInfo && typeof rawInfo === "object" ? rawInfo : {};
  const text = (key: string, maximum = 120) => {
    const value = info[key];
    if (typeof value !== "string") return undefined;
    const cleaned = stripControlChars(value).trim();
    return cleaned ? cleaned.slice(0, maximum) : undefined;
  };
  const deviceType = text("deviceType");
  const deviceModel = text("model");
  const os = text("system");
  const networkType = text("networkType", 80);
  return {
    runtimePlatform: mapPlatform(info),
    framework: "uniapp",
    ...(deviceType ? { deviceType } : {}),
    ...(deviceModel ? { deviceModel } : {}),
    ...(os ? { os } : {}),
    ...(networkType ? { networkType } : {}),
    ...(Number.isFinite(info.screenWidth)
      ? { screenWidth: Math.max(0, Math.round(Number(info.screenWidth))) }
      : {}),
    ...(Number.isFinite(info.screenHeight)
      ? { screenHeight: Math.max(0, Math.round(Number(info.screenHeight))) }
      : {}),
  };
}
