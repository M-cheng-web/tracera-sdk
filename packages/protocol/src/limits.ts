export const TRACERA_PROTOCOL_SCHEMA_VERSION = 2 as const;

export const TRACERA_RUNTIME_PLATFORM = Object.freeze({
  WEB: "web",
  IOS: "ios",
  ANDROID: "android",
  WECHAT_MINIAPP: "wechat_miniapp",
  WECHAT_MINIGAME: "wechat_minigame",
} as const);

export type RuntimePlatform =
  (typeof TRACERA_RUNTIME_PLATFORM)[keyof typeof TRACERA_RUNTIME_PLATFORM];

export const RUNTIME_PLATFORMS = new Set<RuntimePlatform>(
  Object.values(TRACERA_RUNTIME_PLATFORM),
);

export const TRACERA_PROTOCOL_LIMITS = Object.freeze({
  collectBytes: 240 * 1024,
  beaconBytes: 32 * 1024,
  eventBytes: 64 * 1024,
  eventCount: 200,
  pluginCount: 8,
  pluginBytes: 8 * 1024,
  allPluginsBytes: 32 * 1024,
  jsonDepth: 6,
  jsonKeys: 64,
  jsonArrayLength: 100,
  jsonStringCharacters: 4_000,
  structuredJsonDepth: 8,
  structuredJsonKeys: 4_096,
  structuredJsonArrayLength: 256,
  identifierCharacters: 120,
  pageUrlCharacters: 2_000,
  userIdCharacters: 200,
  userNameCharacters: 200,
  messageCharacters: 2_000,
  accessKeyCharacters: 256,
  attachmentCount: 8,
  eventAttributesBytes: 8 * 1024,
  trafficAttributionBytes: 1 * 1024,
  requestExtensionsBytes: 16 * 1024,
  beaconExtensionsBytes: 4 * 1024,
  controlResponseBytes: 64 * 1024,
  deliveryReceiptEventCount: 200,
  nativeThreadCount: 32,
  nativeFrameCount: 128,
  nativeStackCharacters: 32_000,
  debugArtifactBytes: 200 * 1024 * 1024,
  debugArtifactFileCount: 2_000,
} as const);

export const TRACERA_DEBUG_ARTIFACT_TYPE = Object.freeze({
  APPLE_DSYM: "apple_dsym",
  ANDROID_MAPPING: "android_mapping",
  ANDROID_NATIVE_SYMBOLS: "android_native_symbols",
  BROWSER_SOURCEMAP: "browser_sourcemap",
} as const);

export type DebugArtifactType =
  (typeof TRACERA_DEBUG_ARTIFACT_TYPE)[keyof typeof TRACERA_DEBUG_ARTIFACT_TYPE];
