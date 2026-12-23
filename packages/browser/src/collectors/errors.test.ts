// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { installErrorCollector } from "./errors";

describe("console wrappers", () => {
  it.each(["error", "warn"] as const)(
    "keep the host console.%s result while capture is off",
    (method) => {
      const native = console[method];
      const failure = new Error("host console failure");
      const host = vi.fn(() => {
        throw failure;
      });
      console[method] = host;
      const emit = vi.fn();
      const onConsoleWarn = vi.fn();
      const uninstall = installErrorCollector({
        emit,
        onConsoleWarn,
        shouldCaptureConsole: () => false,
      } as unknown as Parameters<typeof installErrorCollector>[0]);
      try {
        expect(() => console[method]("message")).toThrow(failure);
        expect(emit).not.toHaveBeenCalled();
        expect(onConsoleWarn).not.toHaveBeenCalled();
      } finally {
        uninstall();
        expect(console[method]).toBe(host);
        console[method] = native;
      }
    },
  );
});
