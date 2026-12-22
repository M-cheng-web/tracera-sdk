import { expect, test } from "@playwright/test";
import { EXAMPLE_CATALOG } from "../../examples/shared/src/catalog";

const PORTS: Readonly<Record<string, number>> = Object.freeze({
  vanilla: 7400,
  next: 7401,
  angular: 7402,
  svelte: 7403,
  "electron-renderer": 7404,
  uniapp: 7405,
  "custom-plugin": 7406,
  "custom-server": 7407,
});

const CLIENT_EXAMPLES = EXAMPLE_CATALOG.filter(
  (entry): entry is typeof entry & { accessKey: string } =>
    entry.accessKey !== null && entry.id !== "electron-renderer",
);

test.describe.configure({ mode: "serial" });

for (const entry of CLIENT_EXAMPLES) {
  test(`${entry.id} runs the shared SDK lifecycle in its real host`, async ({
    page,
  }) => {
    const baseUrl = `http://127.0.0.1:${PORTS[entry.id]}`;
    await page.route("http://127.0.0.1:7010/**", (route) => route.abort());
    await page.goto(baseUrl);

    await expect(page.locator("[data-status]")).toContainText("SDK 已挂载");
    await expect(page.getByText(entry.accessKey, { exact: true }).first()).toBeVisible();
    await expect(page.locator("[data-action='mount']")).toBeDisabled();
    await expect(page.locator("[data-action='unmount']")).toBeEnabled();
    const layout = await page.evaluate(() => {
      const business = document.querySelector<HTMLElement>(".business")!;
      const logPanel = document.querySelector<HTMLElement>(".log-panel")!;
      return {
        business: business.getBoundingClientRect().width,
        log: logPanel.getBoundingClientRect().width,
        bodyScrolls: document.body.scrollHeight > document.body.clientHeight,
        viewportHeight: window.innerHeight,
        layoutHeight: document
          .querySelector<HTMLElement>(".example-layout")!
          .getBoundingClientRect().height,
      };
    });
    expect(layout.business / (layout.business + layout.log)).toBeGreaterThan(0.65);
    expect(layout.business / (layout.business + layout.log)).toBeLessThan(0.75);
    expect(layout.bodyScrolls).toBe(false);
    expect(layout.layoutHeight).toBeLessThanOrEqual(layout.viewportHeight);
    await expect(page.locator(".topbar")).toHaveCount(0);
    await expect(page.locator(".toast-stack")).toHaveCount(0);
    await expect(page.locator(".example-message")).toHaveCount(1);
    await expect(page.getByText("仅展示普通 Collect", { exact: false })).toHaveCount(0);

    for (const navigation of await page.locator("[data-page-link]").all()) {
      const pageId = await navigation.getAttribute("data-page-link");
      expect(pageId).not.toBeNull();
      await navigation.click();
      await expect(page.locator(`[data-page='${pageId}']`)).toBeVisible();
    }

    await page.locator("[data-page-link='home']").click();
    await page.locator("[data-action='clear-reports']").click();
    await expect(page.getByText("暂无上报记录", { exact: true })).toBeVisible();
    await page.locator("[data-action='custom']").click();
    await expect(page.locator(".example-message")).toHaveText("已提交自定义事件");
    await page.locator("[data-action='flush']").click();
    const report = page.locator("[data-report-card]").last();
    await expect(report).not.toContainText("已触发发送");
    await expect(report).toContainText("公共数据");
    await expect(report).toContainText("自定义事件");
    await expect(report.locator("details").last()).not.toHaveAttribute("open", "");
    await report.locator("summary").last().click();
    await expect(report).toContainText('"name": "example_action"');
    if (entry.id === "uniapp") {
      await expect(page.getByText("当前运行时不支持 Browser 插件")).toBeVisible();
      await expect(page.locator("[data-page-link='clicks']")).toHaveCount(0);
      await expect(page.locator("[data-page-link='resources']")).toHaveCount(0);
      await expect(page.locator("[data-page-link='exposure']")).toHaveCount(0);
      await expect(page.locator("[data-action^='axios-']")).toHaveCount(0);
      await expect(page.locator("[data-action^='xhr-']")).toHaveCount(0);
      await expect(page.locator("[data-action^='fetch-']")).toHaveCount(0);
      await expect(page.locator("[data-action^='uni-']")).not.toHaveCount(0);
    } else {
      const fixtureChecks = [
        ["/tracera-example-fixtures/business-failure", 200, "application/json"],
        ["/tracera-example-fixtures/asset-script", 200, "text/javascript"],
        ["/tracera-example-fixtures/asset-style", 200, "text/css"],
        ["/tracera-example-fixtures/asset-image", 200, "image/svg+xml"],
        ["/tracera-example-fixtures/asset-failure", 404, "text/plain"],
      ] as const;
      for (const [path, status, contentType] of fixtureChecks) {
        const response = await page.request.get(`${baseUrl}${path}`);
        expect(response.status()).toBe(status);
        expect(response.headers()["content-type"]).toContain(contentType);
      }
      await expect(page.locator("[data-plugin-state='page-spy']")).toHaveText(
        "enabled",
      );
      await expect(
        page.locator("[data-plugin-state='record-screen']"),
      ).toHaveText("enabled");
    }

    await page.locator("[data-action='unmount']").click();
    await expect(page.locator("[data-status]")).toContainText("SDK 已卸载");
    await expect(page.locator("[data-action='mount']")).toBeEnabled();
    await expect(page.locator("[data-action='unmount']")).toBeDisabled();

    await page.locator("[data-action='mount']").click();
    await expect(page.locator("[data-status]")).toContainText("SDK 已挂载");
    await expect(page.locator("[data-action='mount']")).toBeDisabled();
  });
}

test("vanilla exercises deterministic click, request, resource and exposure scenarios", async ({
  page,
}) => {
  const flush = async () => {
    await page.locator("[data-page-link='home']").click();
    await page.locator("[data-action='flush']").click();
  };

  await page.route("http://127.0.0.1:7010/**", (route) => route.abort());
  await page.goto(`http://127.0.0.1:${PORTS.vanilla}`);
  await expect(page.locator("[data-status]")).toContainText("SDK 已挂载");

  await page.locator("[data-page-link='clicks']").click();
  await page.locator("[data-action='clear-reports']").click();
  await page
    .locator("[data-tracera-track-id='example_click_parent'] [data-action='click-demo']")
    .click();
  await page
    .locator("[data-tracera-track-id='example_click_inner'] [data-action='click-demo']")
    .click();
  await page.locator("[data-registered-click] [data-action='click-demo']").click();
  await page.locator("[data-action='click-untracked']").click();
  await flush();
  const clickReport = page.locator("[data-report-card]").last();
  await expect(clickReport).toContainText('"trackingId": "example_click_parent"');
  await expect(clickReport).toContainText('"trackingId": "example_click_inner"');
  await expect(clickReport).toContainText('"trackingId": "example_registered_click"');
  await expect(clickReport).toContainText('"targetPath"');
  await expect(clickReport).not.toContainText('"xpath"');
  await expect(
    clickReport.locator("summary", { hasText: "点击事件" }),
  ).toHaveCount(3);

  await page.locator("[data-page-link='requests']").click();
  await page.locator("[data-action='fetch-business-fail']").click();
  await flush();
  const requestReport = page.locator("[data-report-card]").last();
  await expect(requestReport).toContainText('"outcome": "failure"');
  await expect(requestReport).toContainText('"outcomeSource": "check_request"');

  await page.locator("[data-page-link='resources']").click();
  await page.locator("[data-action='resource-script-ok']").click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Reflect.get(globalThis, "__TRACERA_EXAMPLE_ASSET__"),
      ),
    )
    .toBe("loaded");
  await page.locator("[data-action='resource-image-ok']").click();
  await expect(page.locator("[data-resource-stage] img").last()).toHaveJSProperty(
    "complete",
    true,
  );

  await page.locator("[data-page-link='exposure']").click();
  await page.locator("[data-action='exposure-one-on']").click();
  await expect(page.locator("[data-exposure-state='one']")).toHaveText("监听中");
  await page.waitForTimeout(100);
  await page.locator(".exposure-viewport").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await page.waitForTimeout(100);
  await flush();
  await expect(page.locator("[data-report-card]").last()).toContainText(
    '"name": "exposure"',
  );

  await page.locator("[data-page-link='errors']").click();
  await page.locator("[data-action='blank-screen']").click();
  await page
    .locator("[data-action='unmount']")
    .evaluate((element: HTMLButtonElement) => element.click());
  await page.waitForTimeout(1_100);
  await expect(page.locator(".tracera-example-root")).toBeVisible();
  await expect(page.locator("[data-status]")).toContainText("SDK 已卸载");
});

test("custom-server exposes the protocol-only example", async ({ page }) => {
  await page.goto(`http://127.0.0.1:${PORTS["custom-server"]}`);
  await expect(page.getByRole("heading", { name: "Custom Server" })).toBeVisible();
  await expect(page.getByText("不是浏览器采集端", { exact: false })).toBeVisible();
});
