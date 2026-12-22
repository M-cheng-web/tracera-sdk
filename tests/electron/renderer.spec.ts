import { _electron as electron, expect, test } from "@playwright/test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("Electron Renderer runs the Browser SDK lifecycle in an isolated real host", async () => {
  const application = await electron.launch({
    args: [resolve(workspace, "examples/electron-renderer/main.mjs")],
    env: {
      ...process.env,
      TRACERA_ELECTRON_RENDERER_URL: "http://127.0.0.1:7308",
    },
  });
  try {
    const page = await application.firstWindow();
    await page.route("http://127.0.0.1:7010/**", (route) => route.abort());
    await expect(page.locator("html")).toHaveAttribute(
      "data-electron-renderer",
      "true",
    );
    await expect(page.locator("[data-status]")).toContainText("SDK 已挂载");
    await expect(page.locator("[data-action='mount']")).toBeDisabled();
    await expect(page.locator("[data-action='unmount']")).toBeEnabled();
    await expect(page.locator("[data-plugin-state='page-spy']")).toHaveText(
      "enabled",
    );

    const isolation = await page.evaluate(() => ({
      nodeProcess: typeof Reflect.get(globalThis, "process"),
      require: typeof Reflect.get(globalThis, "require"),
      runtime: window.traceraElectronRuntime,
      userAgent: navigator.userAgent,
    }));
    expect(isolation.nodeProcess).toBe("undefined");
    expect(isolation.require).toBe("undefined");
    expect(isolation.runtime?.renderer).toBe(true);
    expect(isolation.userAgent).toContain("Electron/");

    await page.locator("[data-action='clear-reports']").click();
    await page.locator("[data-action='custom']").click();
    await page.locator("[data-action='flush']").click();
    const report = page.locator("[data-report-card]").last();
    await expect(report).toContainText("自定义事件");
    await report.locator("summary").last().click();
    await expect(report).toContainText('"name": "example_action"');

    await page.locator("[data-action='unmount']").click();
    await expect(page.locator("[data-status]")).toContainText("SDK 已卸载");
    await page.locator("[data-action='mount']").click();
    await expect(page.locator("[data-status]")).toContainText("SDK 已挂载");
  } finally {
    await application.close();
  }
});
