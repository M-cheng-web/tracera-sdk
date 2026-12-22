import { parseApplicationPageIdentity, type ApplicationPageIdentity } from "@tracera/protocol";
import type { ResolvePageIdentity } from "./types";

export function capturePageIdentity(
  resolve: ResolvePageIdentity | undefined,
  location: Parameters<ResolvePageIdentity>[0],
  onInvalid: () => void,
): ApplicationPageIdentity | undefined {
  if (!resolve) return undefined;
  try {
    const identity = resolve(location);
    return identity == null ? undefined : Object.freeze(parseApplicationPageIdentity(identity));
  } catch {
    onInvalid();
    return undefined;
  }
}
