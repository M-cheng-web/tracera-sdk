import {
  parseCollectRequest,
  parseCollectControlEnvelope,
  type CollectionPolicyV2,
  type CollectRequestV2,
  type DeliveryReceiptV2,
  type JsonObject,
} from "@tracera/protocol";
import { reconcileDeliveryReceipt } from "./queue";
import type { DeliveryReceiptDisposition, Transport } from "./types";
import { withTimeout } from "./utils";

export async function sendCollect(params: {
  request: CollectRequestV2;
  transport: Transport;
  onReport?: (request: Readonly<CollectRequestV2>) => void;
  onPluginControl?: (name: string, control: JsonObject) => void;
  onInvalidPluginControl?: (name: string) => void;
  pluginControlNames?: readonly string[];
  onCollectionPolicy?: (policy: CollectionPolicyV2) => void;
  onInvalidCollectionPolicy?: () => void;
  onDeliveryReceipt?: (
    receipt: DeliveryReceiptV2,
    disposition: DeliveryReceiptDisposition,
  ) => void;
  onRetryAfter?: (delayMs: number) => void;
  now?: () => number;
  budgetMs?: number;
  readControl?: boolean;
  keepalive?: boolean;
}): Promise<DeliveryReceiptDisposition | undefined> {
  const now = params.now ?? Date.now;
  const budgetMs = Math.max(1, Math.min(15_000, params.budgetMs ?? 15_000));
  const operationStartedAt = now();
  let request: CollectRequestV2;
  try {
    request = parseCollectRequest(params.request);
  } catch {
    return undefined;
  }

  const body = JSON.stringify(request);
  try {
    params.onReport?.(request);
  } catch {
    // Local observers are isolated from the only transport attempt.
  }
  try {
    const remaining = Math.max(1, budgetMs - (now() - operationStartedAt));
    const response = await withTimeout(
      (signal) =>
        params.transport(body, signal, {
          readControl: params.readControl === true,
          ...(params.keepalive ? { keepalive: true } : {}),
        }),
      Math.min(5_000, remaining),
    );
    if (response.retryAfterMs !== undefined) {
      params.onRetryAfter?.(response.retryAfterMs);
    }
    if (!params.readControl || response.body === undefined) return undefined;
    let parsed: ReturnType<typeof parseCollectControlEnvelope>;
    try {
      parsed = parseCollectControlEnvelope(
        response.body,
        response.requestId,
        params.pluginControlNames ?? [],
      );
    } catch {
      try {
        params.onInvalidCollectionPolicy?.();
      } catch {
        // Local diagnostics are isolated from the transport attempt.
      }
      try {
        params.onInvalidPluginControl?.("*");
      } catch {
        // Local diagnostics are isolated from the transport attempt.
      }
      return undefined;
    }
    try {
      if (parsed.collectionPolicy) {
        params.onCollectionPolicy?.(parsed.collectionPolicy);
      } else {
        params.onInvalidCollectionPolicy?.();
      }
    } catch {
      // Collection policy consumers are isolated from the transport attempt.
    }
    for (const name of parsed.invalidPluginControls) {
      try {
        params.onInvalidPluginControl?.(name);
      } catch {
        // Plugin diagnostics are isolated from the transport attempt.
      }
    }
    for (const [name, control] of Object.entries(parsed.pluginControls)) {
      try {
        params.onPluginControl?.(name, control);
      } catch {
        // Plugin failure is isolated from ordinary telemetry.
      }
    }
    if (parsed.deliveryReceipt) {
      const disposition = reconcileDeliveryReceipt(
        request.events.map((event) => event.eventId),
        parsed.deliveryReceipt,
      );
      try {
        params.onDeliveryReceipt?.(parsed.deliveryReceipt, disposition);
      } catch {
        // Receipt observers are isolated from ordinary telemetry.
      }
      return disposition;
    }
    return undefined;
  } catch {
    // Best-effort telemetry deliberately has no retry, requeue, or public
    // delivery state. Transport failures must never escape to the host.
    return undefined;
  }
}
