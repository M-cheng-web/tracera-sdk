import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

// Loads the production H5 consumer: tree shaking and missing host APIs only
// show up in a release build, never in development.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const directory = path.join(root, "consumers/uniapp/dist/build/h5");
const contentTypes = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
};
const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  if (pathname === "/business") {
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
    return;
  }
  const file = path.join(directory, pathname === "/" ? "index.html" : pathname);
  try {
    if (!file.startsWith(directory)) throw new Error("outside the build");
    const content = await readFile(file);
    response
      .writeHead(200, {
        "content-type": contentTypes[path.extname(file)] ?? "application/octet-stream",
      })
      .end(content);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const executablePath = process.env.TRACERA_CHROMIUM_PATH;
const browser = await chromium.launch(executablePath ? { executablePath } : {});
try {
  const page = await browser.newPage();
  const failures = [];
  const events = [];
  page.on("pageerror", (error) => failures.push(error.message));
  await page.route("https://tracera.example.com/**", async (route) => {
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
    };
    const body = route.request().postData();
    if (body) events.push(...JSON.parse(body).events);
    await route.fulfill({ status: 202, headers, body: "" });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.getByText("Tracera UniApp Consumer").first().waitFor({ timeout: 10_000 });
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        globalThis.uni.request({ url: "/business", complete: resolve });
      }),
  );
  const deadline = Date.now() + 15_000;
  const count = (name) => events.filter((event) => event.name === name).length;
  while (count("http") === 0 && Date.now() < deadline) await page.waitForTimeout(200);
  if (failures.length > 0) throw new Error(`Uncaught page errors: ${failures.join("; ")}`);
  for (const name of ["page_view", "http"]) {
    if (count(name) !== 1) {
      throw new Error(`Expected exactly one ${name} event, received ${count(name)}`);
    }
  }
  console.log("UniApp H5 release build mounts and reports one page view and one request.");
} finally {
  await browser.close();
  server.close();
}
