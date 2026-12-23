import type { DebugArtifactType, RuntimePlatform } from "../limits";
import type {
  CollectionPolicyStateV2,
  CollectionPolicyV2,
  DeliveryReceiptV2,
  DurableDeliveryV2,
  JsonObject,
  TechnicalBuildIdentityV2,
  TrafficAttributionV2,
} from "./common";
import type { CollectEventV2, PageEndEventV2 } from "./events";

export type CollectMetaV2 = Readonly<{
  sentAt: number;
  sdkName: string;
  sdkVersion: string;
  runtimePlatform: RuntimePlatform;
  framework?: string;
  sessionId: string;
  clientId: string;
  userId?: string;
  userName?: string;
  environment?: string;
  appVersion?: string;
  deviceType?: string;
  deviceModel?: string;
  os?: string;
  browserType?: string;
  networkType?: string;
  screenWidth?: number;
  screenHeight?: number;
  tags?: JsonObject;
  attribution?: TrafficAttributionV2;
  collectionPolicy?: CollectionPolicyStateV2;
  build?: TechnicalBuildIdentityV2;
}>;

export type CollectRequestV2 = Readonly<{
  schemaVersion: 2;
  meta: CollectMetaV2;
  events: readonly CollectEventV2[];
  pluginSignals?: Readonly<Record<string, JsonObject>>;
  extensions?: JsonObject;
  delivery?: DurableDeliveryV2;
}>;

export type CollectResponseV2 = Readonly<{
  schemaVersion: 2;
  collectionPolicy: CollectionPolicyV2;
  pluginControls: Readonly<Record<string, JsonObject>>;
  deliveryReceipt?: DeliveryReceiptV2;
}>;

/** What a client can rely on after reading a response; servers must still send a policy. */
export type ParsedCollectResponseV2 = Omit<CollectResponseV2, "collectionPolicy"> &
  Readonly<{ collectionPolicy: CollectionPolicyV2 | null }>;

export type BeaconRequestV2 = Readonly<{
  schemaVersion: 2;
  accessKey?: string;
  extensions?: JsonObject;
  meta: CollectMetaV2;
  event: PageEndEventV2;
}>;

export type TolerantRejectedEventV2 = Readonly<{
  index: number;
  eventId: string | null;
  field: string;
  code: string;
  message: string;
}>;

export type TolerantSkippedEventV2 = Readonly<{
  index: number;
  eventId: string;
  type: string;
  name: string;
}>;

export type TolerantCollectRequestV2 = Readonly<{
  schemaVersion: 2;
  meta: CollectMetaV2;
  events: readonly CollectEventV2[];
  skippedUnsupportedEvents: readonly TolerantSkippedEventV2[];
  rejectedInvalidEvents: readonly TolerantRejectedEventV2[];
  pluginSignals?: Readonly<Record<string, JsonObject>>;
  extensions?: JsonObject;
  delivery?: DurableDeliveryV2;
}>;

type ArtifactTicketBaseV2 = Readonly<{
  schemaVersion: 2;
  artifactId: string;
  contentType:
    | "application/gzip"
    | "application/zip"
    | "application/json"
    | "application/octet-stream"
    | "application/x-ndjson";
  sizeBytes: number;
  sha256: string;
}>;

export type ArtifactUploadTicketRequestV2 =
  | (ArtifactTicketBaseV2 &
      Readonly<{
        artifactType: "record_screen";
        sessionId: string;
      }>)
  | (ArtifactTicketBaseV2 &
      Readonly<{
        artifactType: DebugArtifactType;
        debugArtifactId: string;
        applicationId: string;
        applicationVersion: string;
        buildNumber: string;
      }>);

export type DebugArtifactManifestFileV2 = Readonly<{
  path: string;
  sizeBytes: number;
  sha256: string;
}>;

export type DebugArtifactManifestV2 = Readonly<{
  schemaVersion: 2;
  artifactType: DebugArtifactType;
  debugArtifactId: string;
  applicationId: string;
  applicationVersion: string;
  buildNumber: string;
  files: readonly DebugArtifactManifestFileV2[];
}>;

export type ArtifactUploadTicketResponseV2 =
  | Readonly<{ status: "committed"; artifactId: string }>
  | Readonly<{
      status: "upload_required";
      artifactId: string;
      ticketId: string;
      ticketToken: string;
      uploadUrl: string;
      expiresAt: string;
    }>;

export type ArtifactUploadResponseV2 = Readonly<{ status: "uploaded" }>;
export type ArtifactCompleteResponseV2 = Readonly<{
  status: "committed";
  artifactId: string;
}>;

export type PageSpyPresenceSignalV2 = Readonly<{
  schemaVersion: 2;
  action: "presence";
}>;
export type PageSpyActivationSignalV2 = Readonly<{
  schemaVersion: 2;
  action: "activate";
  signalId: string;
  roomAddress: string;
}>;
export type PageSpySignalV2 =
  | PageSpyPresenceSignalV2
  | PageSpyActivationSignalV2;

export type PageSpyControlV2 =
  | Readonly<{ schemaVersion: 2; state: "idle" }>
  | Readonly<{
      schemaVersion: 2;
      state: "ready";
      roomAddress: string;
      roomName: string;
      expiresAt: string;
      clientUrl: string;
    }>
  | Readonly<{
      schemaVersion: 2;
      state: "ready";
      activationSignalId: string;
      roomAddress: string;
      roomName: string;
      expiresAt: string;
      clientUrl: string;
      ticket: string;
      ticketExpiresAt: string;
      roomJoinUrl: string;
      apiBase: string;
      roomProject: string;
    }>
  | Readonly<{
      schemaVersion: 2;
      state: "unavailable" | "access_revoked";
    }>;
