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

  // Cursor leaves a bare ${NAME} untouched and would send it literally.
  const cursor = buildMcpConfig("https://tracera.example.com", "cursor");
  assert.equal(cursor.mcpServers.tracera.headers.Authorization, "Bearer ${env:TRACERA_PAT}");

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

  // Empty baseline (null errorRate) MUST fail with insufficient_baseline unless allowEmptyBaseline is set
  const emptyBaselineFetch = async () =>
    new Response(
      JSON.stringify({
        success: true,
        code: "SUCCESS",
        message: "",
        result: {
          baseline: { errorRate: null, eventCount: 0 },
          target: { errorRate: 0.005, eventCount: 50 },
          newIssuesInTarget: [],
          regressedIssuesInTarget: [],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const emptyBaselineFail = await runReleaseCheck(
    {
      serverUrl: "https://tracera.example.com/api",
      projectId: "proj-1",
      baseline: "0.9.0-empty",
      target: "1.0.0",
      pat: "trp_testtoken123",
    },
    emptyBaselineFetch,
  );
  assert.equal(emptyBaselineFail.passed, false);
  assert.equal(emptyBaselineFail.baselineErrorRate, null);
  assert.equal(emptyBaselineFail.errorRateDelta, null);
  assert.match(emptyBaselineFail.reasons[0], /insufficient_baseline/);

  const emptyBaselineOverride = await runReleaseCheck(
    {
      serverUrl: "https://tracera.example.com/api",
      projectId: "proj-1",
      baseline: "0.9.0-empty",
      target: "1.0.0",
      allowEmptyBaseline: true,
      pat: "trp_testtoken123",
    },
    emptyBaselineFetch,
  );
  assert.equal(emptyBaselineOverride.passed, true);
  assert.equal(emptyBaselineOverride.baselineErrorRate, null);
  assert.equal(emptyBaselineOverride.errorRateDelta, null);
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

function compareResponse(result) {
  return async (_url, init) => {
    assert.equal(init.redirect, "manual");
    return new Response(JSON.stringify({ success: true, code: "SUCCESS", message: "", result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

const RELEASE = {
  serverUrl: "https://tracera.example.com",
  projectId: "proj-1",
  baseline: "1.0.0",
  target: "1.1.0",
  pat: "trp_testtoken123",
};

test("release-check stops on thresholds it cannot read instead of ignoring them", async () => {
  const neverCalled = async () => assert.fail("must not reach the server");
  for (const name of ["maxErrorRateDelta", "maxNewIssues", "minTargetEvents", "windowHours"]) {
    for (const value of [true, "1%", "0,01", "", "-1", "NaN", Number.NaN]) {
      await assert.rejects(runReleaseCheck({ ...RELEASE, [name]: value }, neverCalled), /--/u);
    }
  }
});

test("release-check fails when the response cannot decide the release", async () => {
  const complete = {
    baseline: { errorRate: 0.01, eventCount: 100 },
    target: { errorRate: 0.01, eventCount: 100 },
    newIssuesInTarget: [],
    regressedIssuesInTarget: [],
  };
  assert.equal((await runReleaseCheck(RELEASE, compareResponse(complete))).passed, true);
  for (const broken of [
    {},
    { ...complete, baseline: {} },
    { ...complete, target: { eventCount: 100 } },
    { ...complete, target: { errorRate: null, eventCount: 100 } },
    { ...complete, newIssuesInTarget: undefined },
    { ...complete, regressedIssuesInTarget: undefined },
  ]) {
    const report = await runReleaseCheck(RELEASE, compareResponse(broken));
    assert.equal(report.passed, false);
    assert.match(report.reasons.join(" "), /undecidable/u);
  }
});

test("codex gets a TOML snippet and its config file is never rewritten", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-codex-"));
  try {
    let out = "";
    const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
    const args = ["mcp", "init", "--client", "codex", "--server-url", "https://tracera.example.com"];
    assert.equal(await runCli(args, io), 0);
    assert.match(out, /^\[mcp_servers\.tracera\]$/mu);
    assert.match(out, /^url = "https:\/\/tracera\.example\.com\/api\/mcp"$/mu);
    assert.match(out, /^bearer_token_env_var = "TRACERA_PAT"$/mu);

    const configPath = path.join(tmp, "config.toml");
    fs.writeFileSync(configPath, 'model = "x"\n');
    assert.throws(
      () => runMcpInit({ client: "codex", serverUrl: RELEASE.serverUrl, writeConfig: configPath }),
      /TOML/u,
    );
    assert.equal(fs.readFileSync(configPath, "utf8"), 'model = "x"\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a mistyped --strip value is an error, not consent to delete maps", async () => {
  const io = { stdout: { write: () => {} }, stderr: { write: () => {} } };
  const args = ["symbols", "upload", "--server-url", RELEASE.serverUrl, "--symbol-key", "sym_x", "--dir", "."];
  const captured = [];
  const deps = { uploadSourceMaps: async (options) => { captured.push(options.strip); return {}; } };
  assert.equal(await runCli([...args, "--strip", "false"], io, deps), 0);
  assert.deepEqual(captured, [false]);
  await assert.rejects(runCli([...args, "--strip", "no"], io, deps), /--strip/u);
  assert.equal(captured.length, 1);
});
