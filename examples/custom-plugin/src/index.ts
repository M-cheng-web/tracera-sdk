import type { TraceraPlugin } from "@tracera/browser/plugin";

export function visibilityPlugin(): TraceraPlugin {
  return {
    name: "visibility-example",
    apiVersion: 1,
    setup(context) {
      const listener = () => context.signal({ state: document.visibilityState }, { repeat: true });
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
  };
}
