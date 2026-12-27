import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pnpm } from "./pnpm.mjs";

const root = path.resolve(import.meta.dirname, "..");
const exampleDir = path.join(root, "examples", "wechat-miniapp");
const CLI_PATH =
  String(process.env.WECHAT_DEVTOOLS_CLI || "").trim() ||
  "/Applications/wechatwebdevtools.app/Contents/MacOS/cli";

function requireEnv(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function connectAutomatorWs(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const ws = await new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`);
        const timer = setTimeout(() => {
          socket.close();
          reject(new Error("WS connect timeout"));
        }, 2_000);
        socket.addEventListener("open", () => {
          clearTimeout(timer);
          resolve(socket);
        });
        socket.addEventListener("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      return ws;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(
    `Unable to connect to WeChat DevTools Automator WebSocket on port ${port}: ${String(lastError)}`,
  );
}

function createAutomatorRpc(ws, onEvent) {
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(String(event.data));
      if (msg && msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      } else if (msg && msg.method && typeof onEvent === "function") {
        onEvent(msg);
      }
    } catch {
      // ignore non-JSON frames
    }
  });
  return {
    send(method, params = {}) {
      const id = `tracera-wx-${nextId++}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`WeChat Automator RPC timed out: ${method}`));
        }, 20_000);
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

function detectCachedWeChatLibVersion() {
  const explicit = String(process.env.WECHAT_LIB_VERSION || "").trim();
  if (explicit) return explicit;
  const base = path.join(os.homedir(), "Library", "Application Support", "微信开发者工具");
  if (fs.existsSync(base)) {
    const versions = [];
    for (const profile of fs.readdirSync(base)) {
      const vendorDir = path.join(base, profile, "WeappVendor", "s");
      if (!fs.existsSync(vendorDir)) continue;
      for (const entry of fs.readdirSync(vendorDir)) {
        const match = entry.match(/^(\d+\.\d+\.\d+)\.wxvpkg$/u);
        if (match) versions.push(match[1]);
      }
    }
    if (versions.length > 0) {
      versions.sort((a, b) => {
        const pa = a.split(".").map(Number);
        const pb = b.split(".").map(Number);
        for (let i = 0; i < 3; i++) {
          if (pa[i] !== pb[i]) return pb[i] - pa[i];
        }
        return 0;
      });
      return versions[0];
    }
  }
  return "3.10.1";
}

async function main() {
  if (!fs.existsSync(CLI_PATH)) {
    throw new Error(`WeChat DevTools CLI not found at ${CLI_PATH}`);
  }
  const serverUrl = requireEnv("TRACERA_LIVE_SERVER_URL");
  const accessKey = requireEnv("TRACERA_LIVE_ACCESS_KEY");
  const symbolKey = requireEnv("TRACERA_SYMBOL_KEY");
  const marker = String(process.env.TRACERA_LIVE_MARKER || `wxapp-${Date.now()}`).trim();

  // 1. Build isolated temporary WeChat MiniApp project with live probe defines + real sourcemaps
  const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-wx-miniapp-probe-"));
  const distDir = path.join(tempProject, "dist");
  const pages = ["index", "detail"];
  for (const page of pages) {
    fs.mkdirSync(path.join(distDir, "pages", page), { recursive: true });
  }

  let autoChild = null;
  let ws = null;
  let probeResult = null;
  let resolveProbeResult = null;
  const probeResultPromise = new Promise((resolve) => {
    resolveProbeResult = resolve;
  });
  const localHits = [];
  const localServer = http.createServer((req, res) => {
    localHits.push(`${req.method} ${req.url}`);
    if (req.url === "/business/checkout" || req.url === "/business/error") {
      const isErrorEndpoint = req.url === "/business/error";
      res.writeHead(isErrorEndpoint ? 500 : 200, {
        "content-type": "application/json",
        "x-request-id": String(req.headers["x-request-id"] || `wx-biz-${marker}`),
        traceparent: String(
          req.headers.traceparent || "00-7bd92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        ),
      });
      res.end(JSON.stringify(isErrorEndpoint ? { ok: false, error: "probe_http_500", marker } : { ok: true, marker }));
      return;
    }
    if (req.url === "/probe-done" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          probeResult = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolveProbeResult?.(probeResult);
        } catch {
          // ignore malformed payload
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => localServer.listen(0, "127.0.0.1", resolve));
  const localPort = localServer.address().port;
  const businessUrl = `http://127.0.0.1:${localPort}/business/checkout`;
  const callbackUrl = `http://127.0.0.1:${localPort}/probe-done`;
  try {
    const commonDefines = [
      `--define:__TRACERA_PROBE_SERVER_URL__=${JSON.stringify(serverUrl)}`,
      `--define:__TRACERA_PROBE_BUSINESS_URL__=${JSON.stringify(businessUrl)}`,
      `--define:__TRACERA_PROBE_CALLBACK_URL__=${JSON.stringify(callbackUrl)}`,
      `--define:__TRACERA_PROBE_ACCESS_KEY__=${JSON.stringify(accessKey)}`,
      `--define:__TRACERA_PROBE_MARKER__=${JSON.stringify(marker)}`,
      `--define:__TRACERA_PROBE_AUTO_RUN__=true`,
    ];
    const redactSecrets = (text) => {
      let out = String(text ?? "");
      for (const secret of [accessKey, symbolKey]) {
        if (secret) out = out.split(secret).join("[REDACTED]");
      }
      return out;
    };
    const runEsbuild = (...args) => {
      try {
        return execFileSync(...pnpm("exec", "esbuild", ...args), {
          cwd: root,
          env: process.env,
          stdio: "inherit",
        });
      } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        throw new Error(`WeChat probe esbuild failed: ${redactSecrets(rawMsg)}`);
      }
    };

    runEsbuild(
      path.join(exampleDir, "app.ts"),
      "--bundle",
      "--minify",
      "--platform=browser",
      "--format=cjs",
      "--target=es2018",
      "--sourcemap",
      ...commonDefines,
      `--outfile=${path.join(distDir, "app.js")}`,
    );
    for (const page of pages) {
      runEsbuild(
        path.join(exampleDir, "pages", page, "index.ts"),
        "--bundle",
        "--minify",
        "--external:../../app",
        "--platform=browser",
        "--format=cjs",
        "--target=es2018",
        "--sourcemap",
        `--banner:js=/* tracera-wechat-probe:${marker} */`,
        ...commonDefines,
        `--outfile=${path.join(distDir, "pages", page, "index.js")}`,
      );
      for (const asset of ["index.json", "index.wxml", "index.wxss"]) {
        fs.copyFileSync(
          path.join(exampleDir, "pages", page, asset),
          path.join(distDir, "pages", page, asset),
        );
      }
    }
    const libVersion = detectCachedWeChatLibVersion();
    fs.copyFileSync(path.join(exampleDir, "app.json"), path.join(distDir, "app.json"));
    fs.writeFileSync(
      path.join(distDir, "sitemap.json"),
      `${JSON.stringify(
        {
          desc: "Tracera live probe sitemap",
          rules: [{ action: "allow", page: "*" }],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempProject, "project.config.json"),
      `${JSON.stringify(
        {
          appid: String(process.env.TRACERA_WECHAT_APPID || "").trim() || "touristappid",
          compileType: "miniprogram",
          libVersion,
          miniprogramRoot: "dist/",
          projectname: `tracera-wx-probe-${marker}`,
          setting: {
            es6: false,
            es7: false,
            minified: false,
            urlCheck: false,
            enhance: false,
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    fs.writeFileSync(
      path.join(tempProject, "project.private.config.json"),
      `${JSON.stringify(
        {
          libVersion,
          setting: {
            urlCheck: false,
            compileHotReLoad: false,
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    // 2. Inject paired debugIds into dist/*.js + *.js.map and upload real SourceMap bundle via tracera-cli
    const injectStdout = execFileSync(
      process.execPath,
      [
        path.join(root, "tools", "tracera-sourcemaps.mjs"),
        "inject",
        "--dir",
        distDir,
      ],
      { encoding: "utf8" },
    );
    const smManifest = JSON.parse(injectStdout);
    execFileSync(
      process.execPath,
      [
        path.join(root, "tools", "tracera-cli.mjs"),
        "symbols",
        "upload",
        "--server-url",
        serverUrl,
        "--dir",
        distDir,
        "--release",
        "1.0.0",
      ],
      {
        env: { ...process.env, TRACERA_SYMBOL_KEY: symbolKey },
        stdio: "inherit",
      },
    );

    // Strip .map files and manifest from distDir BEFORE opening WeChat DevTools
    for (const rel of [
      "tracera-debug-id-manifest.json",
      "app.js.map",
      "pages/index/index.js.map",
      "pages/detail/index.js.map",
    ]) {
      fs.rmSync(path.join(distDir, rel), { force: true });
    }

    // 3. Launch WeChat DevTools with native Automator WebSocket port
    const autoPort = await getFreePort();
    autoChild = spawn(
      CLI_PATH,
      ["auto", "--project", tempProject, "--auto-port", String(autoPort), "--trust-project"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let cliOutput = "";
    autoChild.stdout.on("data", (d) => {
      cliOutput += String(d);
    });
    autoChild.stderr.on("data", (d) => {
      cliOutput += String(d);
    });

    // Wait for MiniApp onReady auto-run callback (/probe-done) while keeping Automator WS alive for logs
    ws = await connectAutomatorWs(autoPort, 45_000).catch(() => null);
    const wsEvents = [];
    let rpcDiag = "";
    if (ws) {
      const rpc = createAutomatorRpc(ws, (ev) => {
        if (wsEvents.length < 40) wsEvents.push(JSON.stringify(ev).slice(0, 400));
      });
      let readyInfo = null;
      for (let attempt = 0; attempt < 25; attempt++) {
        const info = await rpc.send("Tool.getInfo", {}).catch((e) => ({ err: String(e) }));
        readyInfo = info;
        if (info && typeof info === "object" && "SDKVersion" in info && info.SDKVersion) {
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      rpcDiag += `toolInfo:${JSON.stringify(readyInfo)} `;
      await rpc.send("App.enableLog", {}).catch((e) => {
        rpcDiag += `enableLog:${String(e)} `;
      });
      const pageRes = await rpc.send("App.getCurrentPage", {}).catch((e) => ({ err: String(e) }));
      rpcDiag += `getCurrentPage:${JSON.stringify(pageRes)} `;
    }

    const completed = await Promise.race([
      probeResultPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 20_000)),
    ]);

    if (!completed) {
      const configuredAppId = String(process.env.TRACERA_WECHAT_APPID || "").trim() || "touristappid";
      const hint =
        configuredAppId === "touristappid"
          ? "Hint: WeChat DevTools restricts AppService/Automator execution under touristappid (errcode 41002). Set TRACERA_WECHAT_APPID=<registered_or_test_appid> and verify the IDE simulator launches normally."
          : "Hint: Verify WeChat DevTools simulator AppService boots cleanly on this host.";
      throw new Error(
        `WeChat MiniApp probe did not invoke /probe-done within timeout (appid=${configuredAppId}).\n${hint}\nlocalHits: ${JSON.stringify(localHits)}\nrpcDiag: ${rpcDiag}\nwsEvents: ${JSON.stringify(wsEvents.slice(-15))}\nCLI output:\n${cliOutput.slice(-1200)}`,
      );
    }
    probeResult = completed;

    const summary = {
      target: "wechat_miniapp",
      ok: Boolean(probeResult.ok),
      marker,
      sourcemap: {
        entries: Array.isArray(smManifest?.entries) ? smManifest.entries.length : 0,
        debugIds: Array.isArray(smManifest?.entries)
          ? smManifest.entries.map((e) => e.debugId).filter(Boolean)
          : [],
      },
      probeResult,
      expectedSymbolFunction: "triggerWeChatProbeMappedError",
    };

    const outputPath = String(process.env.TRACERA_PROBE_SUMMARY_OUT || "").trim();
    if (outputPath) {
      fs.writeFileSync(outputPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (!summary.ok) {
      process.exitCode = 1;
    }
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    try {
      execFileSync(CLI_PATH, ["close", "--project", tempProject], {
        stdio: "ignore",
        timeout: 15_000,
      });
    } catch {
      // ignore
    }
    if (autoChild && autoChild.exitCode === null) {
      autoChild.kill("SIGTERM");
    }
    localServer.closeAllConnections?.();
    await Promise.race([
      new Promise((resolve) => localServer.close(() => resolve())),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
    fs.rmSync(tempProject, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[wechat-miniapp-live-probe] FAILED:", error);
  process.exit(1);
});
