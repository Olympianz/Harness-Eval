import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../tools/dsh-trace.mjs");
const SECRET_MARKERS = [
  "SECRET_USER_MARKER",
  "SECRET_ASSISTANT_MARKER",
  "SECRET_REASONING_MARKER",
  "SECRET_TOOL_ARG_MARKER",
  "SECRET_TOOL_OUTPUT_MARKER",
  "SECRET_OPEN_MARKER",
];

function tempDir(prefix = "dsh-trace-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function baseEnv(home, extra = {}) {
  const env = { ...process.env };
  for (const key of [
    "HARNESS_EVAL_URL",
    "TRACE_INGEST_TOKEN",
    "PROJECT_ID",
    "CF_ACCESS_CLIENT_ID",
    "CF_ACCESS_CLIENT_SECRET",
    "DSH_TRACE_CONFIG",
    "DSH_HOME",
  ]) {
    delete env[key];
  }
  env.HOME = home;
  env.DSH_HOME = path.join(home, ".dsh");
  Object.assign(env, extra);
  return env;
}

function runTool(args, { home, env = {} }) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    env: baseEnv(home, env),
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
}

function runToolAsync(args, { home, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TOOL, ...args], {
      env: baseEnv(home, env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

function assistantMessage(seq, time, turn, tokens, extraText = "SECRET_ASSISTANT_MARKER") {
  return {
    type: "assistant/message",
    seq,
    time,
    data: {
      turn,
      step: 1,
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "SECRET_REASONING_MARKER" },
          { type: "text", text: extraText },
        ],
        source: { kind: "model" },
        id: `assistant-${seq}`,
      },
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: tokens,
      },
    },
  };
}

function toolResult(seq, time, turn, callId, isError, extraText = "SECRET_TOOL_OUTPUT_MARKER") {
  return {
    type: "tool/result",
    seq,
    time,
    data: {
      turn,
      step: 1,
      message: {
        role: "tool",
        source: { kind: "tool" },
        toolCallId: callId,
        content: [{ type: "text", text: extraText }],
        isError,
        id: `result-${seq}`,
      },
      meta: { cwd: "/tmp/synthetic" },
    },
  };
}

function syntheticSessionEvents({ sessionId = "sess-abc", title = "DSH 合成会话", model = "deepseek-flash" } = {}) {
  const events = [
    { type: "session", version: 4, id: sessionId, createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 910, data: { provider: "deepseek", model } },
    { type: "session/title", seq: 2, time: 920, data: { title, messageSeqs: [], source: { kind: "provider" } } },
    { type: "user/message", seq: 3, time: 930, data: { role: "user", content: [{ type: "text", text: "SECRET_USER_MARKER" }], source: { kind: "user" }, id: "u0" } },

    // Turn 1: completed, two tools (one ok, one error), token usage across two messages.
    { type: "turn/start", seq: 4, time: 1000, data: { turn: 1 } },
    { type: "step/start", seq: 5, time: 1010, data: { turn: 1, step: 1 } },
    assistantMessage(6, 1100, 1, 15),
    { type: "tool/call", seq: 7, time: 1200, data: { turn: 1, step: 1, callId: "c1", name: "read_file", arguments: "{\"path\":\"SECRET_TOOL_ARG_MARKER\"}" } },
    toolResult(8, 1300, 1, "c1", false),
    assistantMessage(9, 1400, 1, 25),
    { type: "tool/call", seq: 10, time: 1450, data: { turn: 1, step: 2, callId: "c2", name: "shell", arguments: "{\"cmd\":\"SECRET_TOOL_ARG_MARKER\"}" } },
    toolResult(11, 1500, 1, "c2", true),
    { type: "turn/end", seq: 12, time: 2000, data: { turn: 1, reason: { kind: "completed" } } },

    // Turn 2: failed, one failing tool, 7 tokens.
    { type: "turn/start", seq: 13, time: 3000, data: { turn: 2 } },
    assistantMessage(14, 3500, 2, 7),
    { type: "tool/call", seq: 15, time: 3600, data: { turn: 2, step: 1, callId: "c3", name: "write_file", arguments: "SECRET_TOOL_ARG_MARKER" } },
    toolResult(16, 3700, 2, "c3", true),
    { type: "turn/end", seq: 17, time: 4500, data: { turn: 2, reason: { kind: "error" } } },

    // Turn 3: cancelled -> interrupted, no assistant usage (tokens omitted).
    { type: "turn/start", seq: 18, time: 5000, data: { turn: 3 } },
    { type: "tool/call", seq: 19, time: 5200, data: { turn: 3, step: 1, callId: "c4", name: "search", arguments: "SECRET_TOOL_ARG_MARKER" } },
    toolResult(20, 5300, 3, "c4", false),
    { type: "turn/end", seq: 21, time: 5600, data: { turn: 3, reason: { kind: "cancelled" } } },

    // Turn 4: still open (no turn/end), must never be exported.
    { type: "turn/start", seq: 22, time: 6000, data: { turn: 4 } },
    { type: "user/message", seq: 23, time: 6010, data: { role: "user", content: [{ type: "text", text: "SECRET_OPEN_MARKER" }], source: { kind: "user" }, id: "u4" } },
    assistantMessage(24, 6100, 4, 999, "SECRET_OPEN_MARKER"),
    { type: "tool/call", seq: 25, time: 6200, data: { turn: 4, step: 1, callId: "c5", name: "open_only", arguments: "SECRET_OPEN_MARKER" } },
  ];
  return events;
}

function writeSession(dshHome, workspace, sessionId, events) {
  const dir = path.join(dshHome, "sessions", workspace, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  const jsonl = events.map((event) => JSON.stringify(event)).join("\n") + "\n";
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(jsonl, "utf8")));
  return file;
}

function readTraces(dir) {
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".trace.json"))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
}

function assertNoSecrets(text, extra = []) {
  for (const marker of [...SECRET_MARKERS, ...extra]) {
    assert.equal(text.includes(marker), false, `unexpected secret marker in output: ${marker}`);
  }
}

test("sync --local splits turns, exports only ended turns, and rejects private content", () => {
  const home = tempDir();
  writeSession(home + "/.dsh", "workspace-a", "sess-abc", syntheticSessionEvents());
  const outbox = path.join(home, "outbox");

  const result = runTool(["sync", "--all", "--local", "--project", "proj-local", "--outbox", outbox, "--json"], { home });
  assert.equal(result.status, 0, result.stderr);
  assertNoSecrets(result.stdout + result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.sessions, 1);
  assert.equal(summary.exported, 3);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.items.map((item) => item.runId), [
    "sess-abc-turn-1",
    "sess-abc-turn-2",
    "sess-abc-turn-3",
  ]);

  const traces = readTraces(outbox);
  assert.equal(traces.length, 3);
  const byRun = new Map(traces.map((trace) => [trace.runId, trace]));
  assert.equal(byRun.has("sess-abc-turn-4"), false);

  const first = byRun.get("sess-abc-turn-1");
  assert.equal(first.schema, "harness.local-run/v1");
  assert.equal(first.projectId, "proj-local");
  assert.equal(first.source, "deepseek-harness");
  assert.equal(first.state, "completed");
  assert.equal(first.caseId, "DSH 合成会话");
  assert.equal(first.version, "deepseek-flash");
  assert.equal(first.title, "DeepSeek Harness · DSH 合成会话 · turn 1");
  assert.equal(first.tokens, 40);
  assert.equal(first.durationMs, 1000);
  assert.deepEqual(first.steps, [
    { stage: "Tool", name: "read_file", status: "ok" },
    { stage: "Tool", name: "shell", status: "error" },
  ]);
  assert.equal("inputSummary" in first, false);
  assert.equal("outputSummary" in first, false);

  const second = byRun.get("sess-abc-turn-2");
  assert.equal(second.state, "failed");
  assert.equal(second.tokens, 7);
  assert.equal(second.durationMs, 1500);
  assert.deepEqual(second.steps, [{ stage: "Tool", name: "write_file", status: "error" }]);

  const third = byRun.get("sess-abc-turn-3");
  assert.equal(third.state, "interrupted");
  assert.equal("tokens" in third, false);
  assert.equal(third.durationMs, 600);
  assert.deepEqual(third.steps, [{ stage: "Tool", name: "search", status: "ok" }]);

  for (const trace of traces) assertNoSecrets(JSON.stringify(trace));
});

test("repeated local sync keeps stable runId and identical trace files", () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-abc", syntheticSessionEvents());
  const outbox = path.join(home, "outbox");
  const args = ["sync", "--session", sessionFile, "--local", "--project", "proj-idem", "--outbox", outbox, "--json"];

  const first = runTool(args, { home });
  assert.equal(first.status, 0, first.stderr);
  const names = fs.readdirSync(outbox).sort();
  const bodies = names.map((name) => fs.readFileSync(path.join(outbox, name), "utf8"));

  const second = runTool(args, { home });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(fs.readdirSync(outbox).sort(), names);
  assert.deepEqual(names.map((name) => fs.readFileSync(path.join(outbox, name), "utf8")), bodies);
  assert.deepEqual(
    JSON.parse(second.stdout).items.map((item) => item.runId),
    JSON.parse(first.stdout).items.map((item) => item.runId),
  );
  assert.equal(names.length, 3);
});

test("sync uploads via push-trace, preserves failed files, retries, and avoids duplicate traces", async () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-abc", syntheticSessionEvents());
  const outbox = path.join(home, "outbox");
  const token = "test-ingest-token-secret-marker";
  const accessId = "test-access-client-id";
  const accessSecret = "test-access-client-secret-marker";
  const seen = new Map();
  const requests = [];
  let deny = true;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const record = JSON.parse(body);
      requests.push({
        method: req.method,
        pathname: url.pathname,
        query: Object.fromEntries(url.searchParams),
        authorization: req.headers.authorization,
        accessId: req.headers["cf-access-client-id"],
        accessSecret: req.headers["cf-access-client-secret"],
        record,
      });
      if (deny) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "synthetic reject" }));
        return;
      }
      if (seen.has(record.runId)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "duplicate", traceId: seen.get(record.runId) }));
      } else {
        const traceId = `trace-${record.runId}`;
        seen.set(record.runId, traceId);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "created", traceId, revision: 1 }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const env = {
      HARNESS_EVAL_URL: url,
      TRACE_INGEST_TOKEN: token,
      PROJECT_ID: "proj-remote",
      CF_ACCESS_CLIENT_ID: accessId,
      CF_ACCESS_CLIENT_SECRET: accessSecret,
    };
    const args = ["sync", "--session", sessionFile, "--outbox", outbox, "--json"];

    const failedRun = await runToolAsync(args, { home, env });
    assert.equal(failedRun.status, 1);
    assertNoSecrets(failedRun.stdout + failedRun.stderr, [token, accessSecret]);
    const failedSummary = JSON.parse(failedRun.stdout);
    assert.equal(failedSummary.failed, 3);
    assert.equal(failedSummary.exported, 0);
    assert.ok(failedSummary.items.every((item) => item.status === "failed" && item.file));
    assert.equal(seen.size, 0);
    for (const item of failedSummary.items) assert.equal(fs.existsSync(item.file), true);
    assert.equal(fs.readdirSync(outbox).filter((name) => name.endsWith(".trace.json")).length, 3);

    deny = false;
    const retryRun = await runToolAsync(args, { home, env });
    assert.equal(retryRun.status, 0, retryRun.stderr);
    assertNoSecrets(retryRun.stdout + retryRun.stderr, [token, accessSecret]);
    const retrySummary = JSON.parse(retryRun.stdout);
    assert.equal(retrySummary.exported, 3);
    assert.equal(retrySummary.failed, 0);
    assert.ok(retrySummary.items.every((item) => item.status === "created"));
    assert.equal(seen.size, 3);
    assert.deepEqual([...seen.keys()].sort(), ["sess-abc-turn-1", "sess-abc-turn-2", "sess-abc-turn-3"]);

    const duplicateRun = await runToolAsync(args, { home, env });
    assert.equal(duplicateRun.status, 0, duplicateRun.stderr);
    const duplicateSummary = JSON.parse(duplicateRun.stdout);
    assert.equal(duplicateSummary.exported, 3);
    assert.ok(duplicateSummary.items.every((item) => item.status === "duplicate"));
    assert.equal(seen.size, 3);
    assert.equal(fs.readdirSync(outbox).filter((name) => name.endsWith(".trace.json")).length, 3);

    assert.equal(requests.length, 9);
    for (const request of requests) {
      assert.equal(request.method, "POST");
      assert.equal(request.pathname, "/api/traces");
      assert.equal(request.query.project, "proj-remote");
      assert.equal(request.authorization, `Bearer ${token}`);
      assert.equal(request.accessId, accessId);
      assert.equal(request.accessSecret, accessSecret);
      assert.equal(request.record.schema, "harness.local-run/v1");
      assert.equal(request.record.source, "deepseek-harness");
      assertNoSecrets(JSON.stringify(request.record));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("init writes 0600 config without printing secrets and env overrides config", () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-abc", syntheticSessionEvents());
  const token = "init-secret-token-marker";
  const accessSecret = "init-access-secret-marker";
  const initEnv = {
    HARNESS_EVAL_URL: "https://eval.example.test",
    TRACE_INGEST_TOKEN: token,
    PROJECT_ID: "proj-init",
    CF_ACCESS_CLIENT_ID: "init-access-id",
    CF_ACCESS_CLIENT_SECRET: accessSecret,
  };
  const initResult = runTool(["init"], { home, env: initEnv });
  assert.equal(initResult.status, 0, initResult.stderr);
  assertNoSecrets(initResult.stdout + initResult.stderr, [token, accessSecret]);

  const configPath = path.join(home, ".config", "harness-eval", "dsh-trace.json");
  assert.equal(fs.existsSync(configPath), true);
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(config.url, "https://eval.example.test");
  assert.equal(config.token, token);
  assert.equal(config.projectId, "proj-init");
  assert.equal(config.cfAccessClientId, "init-access-id");
  assert.equal(config.cfAccessClientSecret, accessSecret);

  const fromConfig = runTool(
    ["sync", "--session", sessionFile, "--local", "--outbox", path.join(home, "outbox-config"), "--json"],
    { home },
  );
  assert.equal(fromConfig.status, 0, fromConfig.stderr);
  assert.equal(JSON.parse(fromConfig.stdout).project, "proj-init");
  const configTraces = readTraces(path.join(home, "outbox-config"));
  assert.ok(configTraces.every((trace) => trace.projectId === "proj-init"));

  const fromEnv = runTool(
    ["sync", "--session", sessionFile, "--local", "--outbox", path.join(home, "outbox-env"), "--json"],
    { home, env: { PROJECT_ID: "proj-env" } },
  );
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.equal(JSON.parse(fromEnv.stdout).project, "proj-env");
  const envTraces = readTraces(path.join(home, "outbox-env"));
  assert.ok(envTraces.every((trace) => trace.projectId === "proj-env"));
});

test("sync supports --since, --case, --version, --dry-run, and reviewed --context", () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-abc", syntheticSessionEvents());
  const dryOutbox = path.join(home, "outbox-dry");

  const dry = runTool([
    "sync", "--session", sessionFile, "--project", "proj-dry", "--outbox", dryOutbox,
    "--since", "1970-01-01T00:00:04.000Z", "--dry-run", "--json",
  ], { home });
  assert.equal(dry.status, 0, dry.stderr);
  assertNoSecrets(dry.stdout + dry.stderr);
  const drySummary = JSON.parse(dry.stdout);
  assert.equal(drySummary.dryRun, true);
  assert.equal(drySummary.exported, 2);
  assert.equal(drySummary.skipped, 1);
  assert.deepEqual(drySummary.items.map((item) => item.runId), ["sess-abc-turn-2", "sess-abc-turn-3"]);
  assert.equal(fs.existsSync(dryOutbox), false);

  const overridden = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-override",
    "--case", "SemanticCase", "--version", "custom-v1",
    "--outbox", path.join(home, "outbox-override"), "--json",
  ], { home });
  assert.equal(overridden.status, 0, overridden.stderr);
  const overrideTraces = readTraces(path.join(home, "outbox-override"));
  assert.equal(overrideTraces.length, 3);
  for (const trace of overrideTraces) {
    assert.equal(trace.caseId, "SemanticCase");
    assert.equal(trace.version, "custom-v1");
    assert.match(trace.title, /^DeepSeek Harness · SemanticCase · turn [123]$/);
  }

  const reviewFile = path.join(home, "review.json");
  fs.writeFileSync(reviewFile, JSON.stringify({
    inputSummary: "脱敏输入摘要",
    outputSummary: "脱敏结果摘要",
  }));
  const withContext = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-context",
    "--case", "ContextCase", "--context", reviewFile,
    "--outbox", path.join(home, "outbox-context"), "--json",
  ], { home });
  assert.equal(withContext.status, 0, withContext.stderr);
  const contextTraces = readTraces(path.join(home, "outbox-context"));
  assert.equal(contextTraces.length, 3);
  for (const trace of contextTraces) {
    assert.equal(trace.inputSummary, "脱敏输入摘要");
    assert.equal(trace.outputSummary, "脱敏结果摘要");
    assertNoSecrets(JSON.stringify(trace));
  }
});

test("model and caseId fall back to request header and session id", () => {
  const home = tempDir();
  const events = [
    { type: "session", version: 4, id: "sess-fallback", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "request/header", seq: 1, time: 950, data: { header: { config: { provider: "deepseek-official", model: "deepseek-v4-flash" }, tools: [] }, reason: "turn" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
    { type: "tool/call", seq: 3, time: 1200, data: { turn: 1, step: 1, callId: "c1", name: "read_file", arguments: "SECRET_TOOL_ARG_MARKER" } },
    toolResult(4, 1300, 1, "c1", false),
    { type: "turn/end", seq: 5, time: 1500, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-fallback", events);
  const outbox = path.join(home, "outbox-fallback");
  const result = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-fallback",
    "--outbox", outbox, "--json",
  ], { home });
  assert.equal(result.status, 0, result.stderr);
  const traces = readTraces(outbox);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].runId, "sess-fallback-turn-1");
  assert.equal(traces[0].caseId, "sess-fallback");
  assert.equal(traces[0].version, "deepseek-v4-flash");
  assert.equal(traces[0].title, "DeepSeek Harness · sess-fallback · turn 1");
  assert.equal(traces[0].tokens, undefined);
  assert.equal(traces[0].durationMs, 500);
  assertNoSecrets(JSON.stringify(traces[0]));
});
