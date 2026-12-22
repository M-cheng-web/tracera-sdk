import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildMcpConfig,
  runCli,
  runMcpInit,
  runReleaseCheck,
  runVerify,
} from "./tracera-cli.mjs";

test("buildMcpConfig emits token-free Streamable HTTP MCP config for Claude/Cursor and Codex", () => {
  const claude = buildMcpConfig("https://tracera.example.com", "claude");
  assert.equal(claude.mcpServers.tracera.url, "https://tracera.example.com/api/mcp");
  assert.equal(claude.mcpServers.tracera.headers.Authorization, "Bearer ${TRACERA_PAT}");

  const codex = buildMcpConfig("https://tracera.example.com/api", "codex");
  assert.equal(codex.mcp_servers.tracera.url, "https://tracera.example.com/api/mcp");
  assert.equal(codex.mcp_servers.tracera.bearer_token_env_var, "TRACERA_PAT");
});

test("runReleaseCheck evaluates errorRate delta, targetOnlyIssues, and regressedIssues", async () => {
  const passFetch = async (url, init) => {
    assert.match(String(url), /\/api\/ci\/versions\/compare\?/);
    assert.equal(init.headers.Authorization, "Bearer trp_testtoken123");
    return new Response(
      JSON.stringify({
        success: true,
        code: "SUCCESS",
        message: "",
        result: {
          baseline: { errorRate: 0.01, eventCount: 100 },
          target: { errorRate: 0.012, eventCount: 80 },
          newIssuesInTarget: [],
          regressedIssuesInTarget: [],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const pass = await runReleaseCheck(
    {
      serverUrl: "https://tracera.example.com/api",
      projectId: "proj-1",
      baseline: "1.0.0",
      target: "1.1.0",
      pat: "trp_testtoken123",
    },
    passFetch,
  );
  assert.equal(pass.passed, true);

  const failFetch = async () =>
    new Response(
      JSON.stringify({
        success: true,
        code: "SUCCESS",
        message: "",
        result: {
          baseline: { errorRate: 0.01, eventCount: 100 },
          target: { errorRate: 0.05, eventCount: 50 },
          newIssuesInTarget: [{ issueId: "iss-1" }],
          regressedIssuesInTarget: [{ issueId: "iss-old" }],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const fail = await runReleaseCheck(
    {
      serverUrl: "https://tracera.example.com/api",
      projectId: "proj-1",
      baseline: "1.0.0",
      target: "1.1.0",
      pat: "trp_testtoken123",
    },
    failFetch,
  );
  assert.equal(fail.passed, false);
  assert.equal(fail.reasons.length, 3);

  // Zero-traffic target MUST fail with insufficient_sample unless --min-target-events 0
  const zeroTrafficFetch = async () =>
    new Response(
      JSON.stringify({
        success: true,
        code: "SUCCESS",
        message: "",
        result: {
          baseline: { errorRate: 0.01, eventCount: 100 },
          target: { errorRate: null, eventCount: 0 },
          newIssuesInTarget: [],
          regressedIssuesInTarget: [],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const zeroFail = await runReleaseCheck(
    {
      serverUrl: "https://tracera.example.com/api",
      projectId: "proj-1",
      baseline: "1.0.0",
      target: "9.9.9-typo",
      pat: "trp_testtoken123",
    },
    zeroTrafficFetch,
  );
  assert.equal(zeroFail.passed, false);
  assert.equal(zeroFail.targetEventCount, 0);
  assert.match(zeroFail.reasons[0], /insufficient_sample/);

  const zeroOverride = await runReleaseCheck(
    {
      serverUrl: "https://tracera.example.com/api",
      projectId: "proj-1",
      baseline: "1.0.0",
      target: "9.9.9-typo",
      minTargetEvents: 0,
      pat: "trp_testtoken123",
    },
    zeroTrafficFetch,
  );
  assert.equal(zeroOverride.passed, true);
});

test("runVerify posts a read-only protocol-v2 probe to /api/collect-verify", async () => {
  const mockFetch = async (url, init) => {
    assert.equal(String(url), "https://tracera.example.com/api/collect-verify");
    assert.equal(init.headers["x-tracera-access-key"], "pk_live_123");
    const parsed = JSON.parse(String(init.body));
    assert.equal(parsed.schemaVersion, 2);
    assert.equal(parsed.events[0].name, "cli_verify_probe");
    return new Response(
      JSON.stringify({
        success: true,
        code: "SUCCESS",
        message: "",
        requestId: "req-verify-1",
        result: {
          ok: true,
          authOk: true,
          licenseState: "ACTIVE",
          protocolErrors: [],
          capabilityIssues: [],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const result = await runVerify(
    { serverUrl: "https://tracera.example.com", accessKey: "pk_live_123" },
    mockFetch,
  );
  assert.equal(result.ok, true);
  assert.equal(result.authOk, true);
  assert.equal(result.licenseState, "ACTIVE");
  assert.deepEqual(result.protocolErrors, []);
  assert.deepEqual(result.capabilityIssues, []);

  const failFetch = async () =>
    new Response(
      JSON.stringify({
        success: true,
        code: "SUCCESS",
        message: "",
        requestId: "req-verify-2",
        result: {
          ok: false,
          authOk: false,
          licenseState: "ACTIVE",
          protocolErrors: [],
          capabilityIssues: [],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const failed = await runVerify(
    { serverUrl: "https://tracera.example.com", accessKey: "pk_bad" },
    failFetch,
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.authOk, false);
});

test("runMcpInit merges existing config and copies skills cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-cli-test-"));
  try {
    const cfgPath = path.join(tmp, "mcp.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ mcpServers: { other: { url: "https://other" } } }));
    const skillsDir = path.join(tmp, "skills");
    const res = runMcpInit({
      client: "cursor",
      serverUrl: "https://tracera.example.com",
      writeConfig: cfgPath,
      installSkills: skillsDir,
    });
    const written = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(written.mcpServers.other.url, "https://other");
    assert.equal(written.mcpServers.tracera.url, "https://tracera.example.com/api/mcp");
    assert.equal(res.installedSkills.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCli prints help and routes native upload hint", async () => {
  let out = "";
  let err = "";
  const io = {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  };
  assert.equal(await runCli(["--help"], io), 0);
  assert.match(out, /Tracera CLI v1\.0\.0/);
  assert.equal(await runCli(["symbols", "upload", "--native"], io), 2);
  assert.match(err, /tracera-artifacts/);
});

test("runCli symbols upload forwards canonical uploadSourceMaps option keys and succeeds end-to-end", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-cli-symbols-"));
  try {
    fs.writeFileSync(path.join(tmp, "app.js"), "console.log('ok');\n//# sourceMappingURL=app.js.map\n");
    fs.writeFileSync(
      path.join(tmp, "app.js.map"),
      JSON.stringify({
        version: 3,
        file: "app.js",
        sources: ["src/app.ts"],
        sourcesContent: ["console.log('ok');"],
        mappings: "AAAA",
      }),
    );
    let capturedOptions = null;
    let out = "";
    const io = {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: () => {} },
    };
    const code = await runCli(
      [
        "symbols",
        "upload",
        "--server-url",
        "https://tracera.example.com",
        "--symbol-key",
        "sym_cli_test_001",
        "--dir",
        tmp,
        "--release",
        "1.2.3",
        "--strip",
        "--strip-comment",
      ],
      io,
      {
        uploadSourceMaps: async (opts) => {
          capturedOptions = opts;
          return { status: "committed", artifactId: "sym_1", strippedMaps: ["app.js.map"] };
        },
      },
    );
    assert.equal(code, 0);
    assert.equal(capturedOptions.serverUrl, "https://tracera.example.com/api");
    assert.equal(capturedOptions.symbolKey, "sym_cli_test_001");
    assert.equal(capturedOptions.dir, path.resolve(tmp));
    assert.equal(capturedOptions.releaseVersion, "1.2.3");
    assert.equal(capturedOptions.strip, true);
    assert.equal(capturedOptions.stripComment, true);
    assert.equal(JSON.parse(out).status, "committed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
