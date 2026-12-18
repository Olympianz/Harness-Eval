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
const PUSH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../tools/push-trace.py");
const PYTHON = process.env.PYTHON || "python3";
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

function runPushAsync(traceFile, url, { home, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [PUSH, traceFile, "--url", url], {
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

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      let record = null;
      try { record = JSON.parse(body); } catch { record = null; }
      const entry = {
        method: req.method,
        pathname: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: req.headers,
        body,
        record,
      };
      requests.push(entry);
      handler(entry, res, requests.length);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      requests,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function digestHandler(rows, conflicts, deny = () => false) {
  return (entry, res) => {
    if (deny()) {
      sendJson(res, 400, { error: "synthetic reject" });
      return;
    }
    const record = entry.record;
    if (rows.has(record.runId)) {
      if (stableStringify(rows.get(record.runId)) === stableStringify(record)) {
        sendJson(res, 200, { status: "duplicate", id: `trace-${record.runId}` });
      } else {
        conflicts.push(record.runId);
        sendJson(res, 409, { error: "相同来源和运行 ID 已存在，内容不一致" });
      }
      return;
    }
    rows.set(record.runId, record);
    sendJson(res, 201, { status: "created", id: `trace-${record.runId}`, revision: rows.size });
  };
}

function stableBaseEvents() {
  return [
    { type: "session", version: 4, id: "sess-stable", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 910, data: { provider: "deepseek", model: "model-a" } },
    { type: "session/title", seq: 2, time: 920, data: { title: "初始会话标题", messageSeqs: [], source: { kind: "provider" } } },
    { type: "turn/start", seq: 3, time: 1000, data: { turn: 1 } },
    assistantMessage(4, 1100, 1, 10),
    { type: "tool/call", seq: 5, time: 1200, data: { turn: 1, step: 1, callId: "c1", name: "read_file" } },
    toolResult(6, 1300, 1, "c1", false),
    { type: "turn/end", seq: 7, time: 2000, data: { turn: 1, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 8, time: 3000, data: { turn: 2 } },
    assistantMessage(9, 3100, 2, 20),
    { type: "turn/end", seq: 10, time: 4000, data: { turn: 2, reason: { kind: "completed" } } },
  ];
}

function stableAppendedEvents() {
  return [
    { type: "session/title", seq: 11, time: 4100, data: { title: "SECRET_CHANGED_SESSION_TITLE", messageSeqs: [], source: { kind: "provider" } } },
    { type: "model/selection", seq: 12, time: 4200, data: { provider: "deepseek", model: "model-b" } },
    { type: "turn/start", seq: 13, time: 5000, data: { turn: 3 } },
    {
      type: "request/header",
      seq: 14,
      time: 5100,
      data: { turn: 3, header: { config: { provider: "deepseek-official", model: "model-c" }, tools: [] }, reason: "turn" },
    },
    assistantMessage(15, 5200, 3, 30),
    { type: "tool/call", seq: 16, time: 5300, data: { turn: 3, step: 1, callId: "c2", name: "write_file" } },
    toolResult(17, 5400, 3, "c2", false),
    { type: "turn/end", seq: 18, time: 6000, data: { turn: 3, reason: { kind: "completed" } } },
  ];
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
  assert.equal(first.caseId, "sess-abc");
  assert.equal(first.version, "deepseek-flash");
  assert.equal(first.title, "DeepSeek Harness · sess-abc · turn 1");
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

  for (const trace of traces) {
    assertNoSecrets(JSON.stringify(trace));
    assert.equal(JSON.stringify(trace).includes("DSH 合成会话"), false);
  }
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
  assert.equal(fs.statSync(path.dirname(configPath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(config.url, "https://eval.example.test");
  assert.equal(config.origin, "https://eval.example.test");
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

test("unknown flags, missing values, and invalid combinations fail closed without uploading", async () => {
  const home = tempDir();
  const sessionFile = writeSession(
    home + "/.dsh", "workspace-a", "sess-strict",
    syntheticSessionEvents({ sessionId: "sess-strict" }),
  );
  const server = await startServer((entry, res) => sendJson(res, 201, { status: "created", id: "x", revision: 1 }));
  try {
    const env = {
      HARNESS_EVAL_URL: server.url,
      TRACE_INGEST_TOKEN: "strict-token-secret",
      PROJECT_ID: "proj-strict",
    };
    const outVariant = path.join(home, "out-variant");
    const outEmptyProject = path.join(home, "out-empty-project");
    const outDuplicate = path.join(home, "out-duplicate");
    const badCases = [
      ["sync", "--sesion", sessionFile, "--outbox", path.join(home, "out-strict"), "--json"],
      ["sync", "--session"],
      ["sync", "--session", "--local"],
      ["sync", "--session", "", "--local"],
      ["sync", "--session=", "--local"],
      ["sync", "--all", "--session", sessionFile, "--local", "--outbox", path.join(home, "out-mutual"), "--json"],
      ["sync", "--project"],
      ["sync", "--dry-run=1"],
      ["sync", "--dry-run", "--outbox"],
      ["sync", "--unknown-flag", "x", "--local"],
      ["sync", "--lcoal", "--local"],
      ["sync", "--sesion=foo", "--local"],
      ["sync", "--session", sessionFile, "--dry-run", "--dryRun=", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--dry-run", "--dryRun=false", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--dry-run", "--dryRun=0", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--dry-run", "--dryRun", "false", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--dry-run", "--dry-run", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--local", "--local", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--local", "--dry_run", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--local=1", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--json=1", "--outbox", outVariant, "--json"],
      ["sync", "--all=false", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--project=", "--dry-run", "--outbox", outVariant, "--json"],
      ["sync", "--session", sessionFile, "--project=", "--outbox", outEmptyProject, "--json"],
      ["sync", "--session", sessionFile, "--project", "", "--outbox", outEmptyProject, "--json"],
      ["sync", "--session", sessionFile, "--project", "proj-strict", "--project", "other", "--outbox", outDuplicate, "--json"],
      ["sync", "--session", sessionFile, "--projectId", "proj-strict", "--local"],
      ["sync", "--session", sessionFile, "--dry-run", "--", "--local"],
    ];
    for (const args of badCases) {
      const result = await runToolAsync(args, { home, env });
      assert.equal(result.status, 2, `args=${args.join(" ")} stderr=${result.stderr}`);
      assert.ok(result.stderr.trim().length > 0);
    }
    const initBadCases = [
      ["init", "--toke", "strict-token-secret"],
      ["init", "--token", "init-cli-secret-marker"],
      ["init", "--token=init-cli-secret-marker"],
      ["init", "--client-id", "init-cli-id-marker"],
      ["init", "--client-id=init-cli-id-marker"],
      ["init", "--client-secret", "init-cli-secret-marker"],
      ["init", "--client-secret=init-cli-secret-marker"],
      ["init", "--project="],
      ["init", "--client-id="],
      ["init", "--url", "https://a.example.test", "--url", "https://b.example.test"],
      ["init", "--json=1"],
    ];
    for (const args of initBadCases) {
      const initBad = runTool(args, {
        home,
        env: { HARNESS_EVAL_URL: "https://eval.example.test", PROJECT_ID: "proj-strict" },
      });
      assert.equal(initBad.status, 2, `args=${args.join(" ")} stderr=${initBad.stderr}`);
      assert.ok(initBad.stderr.trim().length > 0);
      const initBadText = initBad.stdout + initBad.stderr;
      assert.equal(initBadText.includes("init-cli-secret-marker"), false, args.join(" "));
      assert.equal(initBadText.includes("init-cli-id-marker"), false, args.join(" "));
    }
    assert.equal(fs.existsSync(path.join(home, ".config", "harness-eval", "dsh-trace.json")), false);
    assert.equal(server.requests.length, 0);
    assert.equal(fs.existsSync(path.join(home, "out-strict")), false);
    assert.equal(fs.existsSync(path.join(home, "out-mutual")), false);
    assert.equal(fs.existsSync(outVariant), false);
    assert.equal(fs.existsSync(outEmptyProject), false);
    assert.equal(fs.existsSync(outDuplicate), false);
    assert.equal(fs.existsSync(path.join(home, "HarnessEvalInbox")), false);
  } finally {
    await server.close();
  }
});

test("--local and --dry-run never make network requests even with credentials configured", async () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-zero", syntheticSessionEvents({ sessionId: "sess-zero" }));
  const server = await startServer((entry, res) => sendJson(res, 201, { status: "created", id: "x", revision: 1 }));
  try {
    const env = {
      HARNESS_EVAL_URL: server.url,
      TRACE_INGEST_TOKEN: "zero-token-secret-marker",
      PROJECT_ID: "proj-zero",
      CF_ACCESS_CLIENT_ID: "zero-client-id",
      CF_ACCESS_CLIENT_SECRET: "zero-client-secret-marker",
    };
    const localOut = path.join(home, "out-local");
    const local = await runToolAsync([
      "sync", "--session", sessionFile, "--local", "--project", "proj-zero", "--outbox", localOut, "--json",
    ], { home, env });
    assert.equal(local.status, 0, local.stderr);
    assert.equal(JSON.parse(local.stdout).local, true);
    assert.equal(JSON.parse(local.stdout).dryRun, false);
    assert.equal(readTraces(localOut).length, 3);
    assert.equal(server.requests.length, 0);

    const dryOut = path.join(home, "out-dry");
    const dry = await runToolAsync([
      "sync", "--session", sessionFile, "--dry-run", "--project", "proj-zero", "--outbox", dryOut, "--json",
    ], { home, env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).dryRun, true);
    assert.equal(JSON.parse(dry.stdout).exported, 3);
    assert.equal(fs.existsSync(dryOut), false);
    assert.equal(server.requests.length, 0);

    const bothOut = path.join(home, "out-both");
    const both = await runToolAsync([
      "sync", "--session", sessionFile, "--local", "--dry-run", "--project", "proj-zero",
      "--outbox", bothOut, "--json",
    ], { home, env });
    assert.equal(both.status, 0, both.stderr);
    const bothSummary = JSON.parse(both.stdout);
    assert.equal(bothSummary.dryRun, true);
    assert.equal(bothSummary.local, true);
    assert.equal(fs.existsSync(bothOut), false);
    assert.equal(server.requests.length, 0);

    for (const extra of [["--dryRun="], ["--dryRun=false"], ["--dry-run"], ["--dry-run=false"], ["--local=1"]]) {
      const args = ["sync", "--session", sessionFile, "--dry-run", ...extra, "--outbox", bothOut, "--json"];
      const rejected = await runToolAsync(args, { home, env });
      assert.equal(rejected.status, 2, `args=${args.join(" ")} stderr=${rejected.stderr}`);
    }
    const localThenDryVariant = await runToolAsync([
      "sync", "--session", sessionFile, "--local", "--dryRun=", "--outbox", bothOut, "--json",
    ], { home, env });
    assert.equal(localThenDryVariant.status, 2, localThenDryVariant.stderr);
    const emptyProject = await runToolAsync([
      "sync", "--session", sessionFile, "--project=", "--outbox", bothOut, "--json",
    ], { home, env });
    assert.equal(emptyProject.status, 2, emptyProject.stderr);
    assert.equal(server.requests.length, 0);
    assert.equal(fs.existsSync(bothOut), false);
    assert.equal(fs.existsSync(path.join(home, "HarnessEvalInbox")), false);
  } finally {
    await server.close();
  }
});

test("sync --all processes sessions from multiple workspaces and default selection scans all", () => {
  const home = tempDir();
  writeSession(
    home + "/.dsh", "workspace-a", "sess-a",
    syntheticSessionEvents({ sessionId: "sess-a", title: "Workspace A" }),
  );
  writeSession(
    home + "/.dsh", "workspace-b", "sess-b",
    syntheticSessionEvents({ sessionId: "sess-b", title: "Workspace B" }),
  );
  const outAll = path.join(home, "out-all");
  const all = runTool([
    "sync", "--all", "--local", "--project", "proj-multi", "--outbox", outAll, "--json",
  ], { home });
  assert.equal(all.status, 0, all.stderr);
  const allSummary = JSON.parse(all.stdout);
  assert.equal(allSummary.sessions, 2);
  assert.equal(allSummary.exported, 6);
  assert.equal(allSummary.failed, 0);
  const allRunIds = allSummary.items.map((item) => item.runId);
  assert.ok(allRunIds.includes("sess-a-turn-1"));
  assert.ok(allRunIds.includes("sess-b-turn-1"));
  assert.equal(readTraces(outAll).length, 6);

  const outDefault = path.join(home, "out-default-all");
  const defaultAll = runTool([
    "sync", "--local", "--project", "proj-multi", "--outbox", outDefault, "--json",
  ], { home });
  assert.equal(defaultAll.status, 0, defaultAll.stderr);
  assert.equal(JSON.parse(defaultAll.stdout).sessions, 2);
  assert.equal(JSON.parse(defaultAll.stdout).exported, 6);

  const outOne = path.join(home, "out-one");
  const one = runTool([
    "sync", "--session", "sess-a", "--local", "--project", "proj-multi", "--outbox", outOne, "--json",
  ], { home });
  assert.equal(one.status, 0, one.stderr);
  assert.equal(JSON.parse(one.stdout).sessions, 1);
  assert.ok(readTraces(outOne).every((trace) => trace.runId.startsWith("sess-a-turn-")));
});

test("server errors and receipts redact tokens and Cloudflare secrets from terminal and JSON output", async () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-redact", syntheticSessionEvents({ sessionId: "sess-redact" }));
  const token = "super-secret-ingest-token-marker";
  const accessId = "cf-client-id-marker";
  const accessSecret = "cf-client-secret-marker";
  let mode = "error";
  const server = await startServer((entry, res) => {
    if (mode === "error") {
      sendJson(res, 400, { error: `rejected ${token} / ${accessId} / ${accessSecret}` });
      return;
    }
    const nestedReceipt = JSON.stringify({ authorization: `Bearer ${token}`, secret: accessSecret });
    sendJson(res, 201, {
      status: "created",
      id: `receipt-${token}-${accessSecret}`,
      revision: 1,
      [token]: accessSecret,
      [`key-${accessSecret}`]: `value-${token}`,
      echo: { authorization: `Bearer ${token}`, secret: accessSecret, client: accessId },
      nested: {
        [accessId]: `Bearer ${token}`,
        detail: JSON.stringify(nestedReceipt),
        list: [{ [`${token}-key`]: `v-${accessSecret}` }],
      },
    });
  });
  try {
    const outbox = path.join(home, "out-redact");
    const env = {
      HARNESS_EVAL_URL: server.url,
      TRACE_INGEST_TOKEN: token,
      PROJECT_ID: "proj-redact",
      CF_ACCESS_CLIENT_ID: accessId,
      CF_ACCESS_CLIENT_SECRET: accessSecret,
    };
    const args = ["sync", "--session", sessionFile, "--outbox", outbox, "--json"];
    const failed = await runToolAsync(args, { home, env });
    assert.equal(failed.status, 1);
    const failedText = failed.stdout + failed.stderr;
    for (const marker of [token, accessId, accessSecret]) assert.equal(failedText.includes(marker), false);
    const failedSummary = JSON.parse(failed.stdout);
    assert.equal(failedSummary.failed, 3);
    assert.equal(failedSummary.exported, 0);
    for (const item of failedSummary.items) {
      assert.match(item.error, /^HTTP 400 /);
      for (const marker of [token, accessId, accessSecret]) assert.equal(item.error.includes(marker), false);
    }
    assert.equal(fs.readdirSync(outbox).filter((name) => name.endsWith(".trace.json")).length, 3);

    mode = "success";
    const ok = await runToolAsync(args, { home, env });
    assert.equal(ok.status, 0, ok.stderr);
    const okText = ok.stdout + ok.stderr;
    for (const marker of [token, accessId, accessSecret]) assert.equal(okText.includes(marker), false);
    const okSummary = JSON.parse(ok.stdout);
    assert.equal(okSummary.failed, 0);
    assert.equal(okSummary.exported, 3);
    for (const item of okSummary.items) {
      assert.equal(item.status, "created");
      assert.deepEqual(Object.keys(item.receipt).sort(), ["id", "revision", "status"]);
      assert.equal(item.receipt.status, "created");
      assert.equal(item.receipt.revision, 1);
      assert.match(item.receipt.id, /\[REDACTED\]/);
      for (const marker of [token, accessId, accessSecret]) {
        assert.equal(JSON.stringify(item.receipt).includes(marker), false);
      }
    }
  } finally {
    await server.close();
  }
});

test("receipt keys, escaped credentials, and uncertain server errors never echo secrets", async () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-redact-deep", syntheticSessionEvents({ sessionId: "sess-redact-deep" }));
  const token = 'tok"quote\\slash-marker';
  const accessId = "cf-client-id-marker";
  const accessSecret = 'cf"secret\\marker';
  function escapedForms(value) {
    const forms = new Set();
    let current = value;
    for (let depth = 0; depth < 6; depth += 1) {
      forms.add(current);
      const next = JSON.stringify(current).slice(1, -1);
      if (next === current) break;
      current = next;
    }
    return [...forms];
  }
  const forbidden = [...new Set([
    ...escapedForms(token),
    ...escapedForms(accessId),
    ...escapedForms(accessSecret),
  ])];
  let mode = "double-error";
  const server = await startServer((entry, res) => {
    if (mode === "double-error") {
      const inner = JSON.stringify({ message: `leaked ${token}`, secret: accessSecret });
      sendJson(res, 400, { error: JSON.stringify(inner) });
      return;
    }
    if (mode === "object-error") {
      sendJson(res, 400, {
        error: { [token]: token, nested: [`Bearer ${token}`, { [accessSecret]: accessSecret }] },
      });
      return;
    }
    if (mode === "plain-error") {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(`RAW_RESPONSE_BODY ${token} ${accessSecret}`);
      return;
    }
    const nested = JSON.stringify({
      [token]: `Bearer ${token}`,
      payload: { [accessSecret]: `v-${accessSecret}` },
    });
    sendJson(res, 201, {
      status: "created",
      id: `id-${token}-${accessSecret}`,
      revision: 1,
      [token]: accessSecret,
      [`key-${accessSecret}`]: `value-${token}`,
      nested: { [accessId]: `Bearer ${token}`, detail: JSON.stringify(nested), again: nested },
      list: [`x-${token}`, { [`${accessSecret}-k`]: `v-${accessSecret}` }],
    });
  });
  try {
    const env = {
      HARNESS_EVAL_URL: server.url,
      TRACE_INGEST_TOKEN: token,
      PROJECT_ID: "proj-redact-deep",
      CF_ACCESS_CLIENT_ID: accessId,
      CF_ACCESS_CLIENT_SECRET: accessSecret,
    };
    const outbox = path.join(home, "out-redact-deep");
    for (const [nextMode, JSONargs] of [
      ["double-error", ["--json"]],
      ["double-error", []],
      ["object-error", ["--json"]],
      ["plain-error", ["--json"]],
    ]) {
      mode = nextMode;
      const result = await runToolAsync([
        "sync", "--session", sessionFile, "--project", "proj-redact-deep",
        "--outbox", outbox, ...JSONargs,
      ], { home, env });
      assert.equal(result.status, 1, result.stderr);
      const text = result.stdout + result.stderr;
      for (const form of forbidden) {
        assert.equal(text.includes(form), false, `leaked ${nextMode} form: ${form}`);
      }
      assert.equal(text.includes("RAW_RESPONSE_BODY"), false);
      if (nextMode === "object-error" || nextMode === "plain-error") {
        assert.equal(text.includes("HTTP 400"), true);
        assert.equal(text.includes("leaked"), false);
      }
      if (JSONargs.length) {
        const summary = JSON.parse(result.stdout);
        assert.equal(summary.failed, 3);
        for (const item of summary.items) {
          assert.match(item.error, /^HTTP 400 /);
          assert.equal(forbidden.some((form) => JSON.stringify(item).includes(form)), false);
        }
      }
    }

    mode = "success";
    const ok = await runToolAsync([
      "sync", "--session", sessionFile, "--project", "proj-redact-deep",
      "--outbox", outbox, "--json",
    ], { home, env });
    assert.equal(ok.status, 0, ok.stderr);
    const okText = ok.stdout + ok.stderr;
    for (const form of forbidden) assert.equal(okText.includes(form), false, `leaked receipt form: ${form}`);
    assert.equal(okText.includes("RAW_RESPONSE_BODY"), false);
    const okSummary = JSON.parse(ok.stdout);
    assert.equal(okSummary.failed, 0);
    assert.equal(okSummary.exported, 3);
    for (const item of okSummary.items) {
      assert.equal(item.status, "created");
      assert.deepEqual(Object.keys(item.receipt).sort(), ["id", "revision", "status"]);
      assert.match(JSON.stringify(item.receipt), /\[REDACTED\]/);
      for (const form of forbidden) {
        assert.equal(JSON.stringify(item.receipt).includes(form), false);
      }
    }

    const traceFile = okSummary.items[0].file;
    const direct = await new Promise((resolve, reject) => {
      const child = spawn(PYTHON, [PUSH, traceFile, "--url", server.url], {
        env: baseEnv(home, {
          TRACE_INGEST_TOKEN: token,
          HARNESS_EVAL_URL: server.url,
          CF_ACCESS_CLIENT_ID: accessId,
          CF_ACCESS_CLIENT_SECRET: accessSecret,
        }),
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
    assert.equal(direct.status, 0, direct.stderr);
    assert.match(direct.stdout, /\[REDACTED\]/);
    const directReceipt = JSON.parse(direct.stdout);
    assert.deepEqual(Object.keys(directReceipt).sort(), ["id", "revision", "status"]);
    assert.equal(directReceipt.status, "created");
    for (const form of forbidden) {
      assert.equal(direct.stdout.includes(form), false, `direct push leaked form: ${form}`);
    }
  } finally {
    await server.close();
  }
});

test("tokens and Cloudflare secrets with newline or control characters are rejected without echo", async () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-newline", syntheticSessionEvents({ sessionId: "sess-newline" }));
  const server = await startServer((entry, res) => sendJson(res, 201, { status: "created", id: "x", revision: 1 }));
  try {
    const badToken = "token-prefix\nSECRET_NEWLINE_TOKEN";
    const mjs = await runToolAsync([
      "sync", "--session", sessionFile, "--outbox", path.join(home, "out-newline"), "--json",
    ], {
      home,
      env: { HARNESS_EVAL_URL: server.url, TRACE_INGEST_TOKEN: badToken, PROJECT_ID: "proj-newline" },
    });
    assert.notEqual(mjs.status, 0);
    const mjsText = mjs.stdout + mjs.stderr;
    assert.equal(mjsText.includes("SECRET_NEWLINE_TOKEN"), false);
    assert.equal(mjsText.includes("token-prefix"), false);
    assert.equal(server.requests.length, 0);
    assert.equal(fs.existsSync(path.join(home, "out-newline")), false);

    const localOut = path.join(home, "out-local-push");
    const local = await runToolAsync([
      "sync", "--session", sessionFile, "--local", "--project", "proj-newline", "--outbox", localOut, "--json",
    ], { home });
    assert.equal(local.status, 0, local.stderr);
    const traceFile = path.join(localOut, fs.readdirSync(localOut).find((name) => name.endsWith(".trace.json")));

    const pyToken = spawnSync(PYTHON, [PUSH, traceFile, "--url", server.url], {
      env: baseEnv(home, { TRACE_INGEST_TOKEN: badToken, HARNESS_EVAL_URL: server.url }),
      encoding: "utf8",
    });
    assert.notEqual(pyToken.status, 0);
    const pyTokenText = pyToken.stdout + pyToken.stderr;
    assert.equal(pyTokenText.includes("SECRET_NEWLINE_TOKEN"), false);
    assert.equal(pyTokenText.includes("token-prefix"), false);
    assert.equal(server.requests.length, 0);

    const badCfSecret = "cf-prefix\nSECRET_CF_NEWLINE";
    const pyCf = spawnSync(PYTHON, [PUSH, traceFile, "--url", server.url], {
      env: baseEnv(home, {
        TRACE_INGEST_TOKEN: "valid-token-marker",
        HARNESS_EVAL_URL: server.url,
        CF_ACCESS_CLIENT_ID: "valid-client-id",
        CF_ACCESS_CLIENT_SECRET: badCfSecret,
      }),
      encoding: "utf8",
    });
    assert.notEqual(pyCf.status, 0);
    const pyCfText = pyCf.stdout + pyCf.stderr;
    assert.equal(pyCfText.includes("SECRET_CF_NEWLINE"), false);
    assert.equal(pyCfText.includes("cf-prefix"), false);
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test("config credentials stay bound to the init origin across URL changes", async () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-origin", syntheticSessionEvents({ sessionId: "sess-origin" }));
  const serverA = await startServer((entry, res) => sendJson(res, 201, { status: "created", id: "a", revision: 1 }));
  const serverB = await startServer((entry, res) => sendJson(res, 201, { status: "created", id: "b", revision: 1 }));
  const tokenA = "origin-token-a-marker";
  const idA = "origin-client-id-a";
  const secretA = "origin-client-secret-a-marker";
  const tokenB = "origin-token-b-marker";
  const idB = "origin-client-id-b";
  const secretB = "origin-client-secret-b-marker";
  try {
    const init = runTool(["init", "--json"], {
      home,
      env: {
        HARNESS_EVAL_URL: serverA.url,
        TRACE_INGEST_TOKEN: tokenA,
        PROJECT_ID: "proj-a",
        CF_ACCESS_CLIENT_ID: idA,
        CF_ACCESS_CLIENT_SECRET: secretA,
      },
    });
    assert.equal(init.status, 0, init.stderr);
    const configPath = path.join(home, ".config", "harness-eval", "dsh-trace.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(config.origin, serverA.url);
    assert.equal(config.token, tokenA);
    assert.equal(config.cfAccessClientSecret, secretA);
    assert.equal(init.stdout.includes(tokenA) || init.stdout.includes(secretA), false);

    const blocked = await runToolAsync([
      "sync", "--session", sessionFile, "--project", "proj-b", "--outbox", path.join(home, "out-blocked"), "--json",
    ], { home, env: { HARNESS_EVAL_URL: serverB.url } });
    assert.equal(blocked.status, 2, blocked.stderr);
    assert.match(blocked.stderr, /绑定|重新运行/);
    const blockedText = blocked.stdout + blocked.stderr;
    for (const marker of [tokenA, idA, secretA]) assert.equal(blockedText.includes(marker), false);
    assert.equal(serverA.requests.length, 0);
    assert.equal(serverB.requests.length, 0);
    assert.equal(fs.existsSync(path.join(home, "out-blocked")), false);

    const local = await runToolAsync([
      "sync", "--session", sessionFile, "--local", "--project", "proj-b",
      "--outbox", path.join(home, "out-origin-local"), "--json",
    ], { home, env: { HARNESS_EVAL_URL: serverB.url } });
    assert.equal(local.status, 0, local.stderr);
    assert.equal(serverA.requests.length, 0);
    assert.equal(serverB.requests.length, 0);

    const explicit = await runToolAsync([
      "sync", "--session", sessionFile, "--project", "proj-b", "--outbox", path.join(home, "out-explicit"), "--json",
    ], {
      home,
      env: {
        HARNESS_EVAL_URL: serverB.url,
        TRACE_INGEST_TOKEN: tokenB,
        CF_ACCESS_CLIENT_ID: idB,
        CF_ACCESS_CLIENT_SECRET: secretB,
      },
    });
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(serverB.requests.length, 3);
    assert.equal(serverA.requests.length, 0);
    for (const request of serverB.requests) {
      assert.equal(request.headers.authorization, `Bearer ${tokenB}`);
      assert.equal(request.headers["cf-access-client-id"], idB);
      assert.equal(request.headers["cf-access-client-secret"], secretB);
      assert.equal(request.body.includes(tokenA) || request.body.includes(secretA), false);
    }

    const sameOrigin = await runToolAsync([
      "sync", "--session", sessionFile, "--project", "proj-a", "--outbox", path.join(home, "out-same"), "--json",
    ], { home, env: { HARNESS_EVAL_URL: serverA.url } });
    assert.equal(sameOrigin.status, 0, sameOrigin.stderr);
    assert.equal(serverA.requests.length, 3);
    for (const request of serverA.requests) {
      assert.equal(request.headers.authorization, `Bearer ${tokenA}`);
      assert.equal(request.headers["cf-access-client-id"], idA);
      assert.equal(request.headers["cf-access-client-secret"], secretA);
    }

    const before = fs.readFileSync(configPath, "utf8");
    const switchBad = runTool(["init"], {
      home,
      env: { HARNESS_EVAL_URL: serverB.url, PROJECT_ID: "proj-b" },
    });
    assert.equal(switchBad.status, 2, switchBad.stderr);
    assert.match(switchBad.stderr, /TRACE_INGEST_TOKEN/);
    assert.equal(fs.readFileSync(configPath, "utf8"), before);

    const switchOk = runTool(["init", "--json"], {
      home,
      env: {
        HARNESS_EVAL_URL: serverB.url,
        TRACE_INGEST_TOKEN: tokenB,
        PROJECT_ID: "proj-b",
        CF_ACCESS_CLIENT_ID: idB,
        CF_ACCESS_CLIENT_SECRET: secretB,
      },
    });
    assert.equal(switchOk.status, 0, switchOk.stderr);
    const rawConfig = fs.readFileSync(configPath, "utf8");
    const configB = JSON.parse(rawConfig);
    assert.equal(configB.origin, serverB.url);
    assert.equal(configB.token, tokenB);
    assert.equal(configB.cfAccessClientId, idB);
    assert.equal(configB.cfAccessClientSecret, secretB);
    for (const marker of [tokenA, idA, secretA]) {
      assert.equal(rawConfig.includes(marker), false);
      assert.equal(switchOk.stdout.includes(marker), false);
    }
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test("init corrects existing config directory permissions to 0700", () => {
  const home = tempDir();
  const dir = path.join(home, ".config", "harness-eval");
  const configPath = path.join(dir, "dsh-trace.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(configPath, "{}\n");
  fs.chmodSync(configPath, 0o644);
  const result = runTool(["init"], {
    home,
    env: {
      HARNESS_EVAL_URL: "https://eval.example.test",
      TRACE_INGEST_TOKEN: "mode-token-marker",
      PROJECT_ID: "default",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(config.origin, "https://eval.example.test");
  assert.equal(result.stdout.includes("mode-token-marker"), false);
});

test("custom config paths never change shared directory permissions", () => {
  const home = tempDir();
  const sharedDir = path.join(home, "shared-config-dir");
  fs.mkdirSync(sharedDir);
  fs.chmodSync(sharedDir, 0o755);
  const sharedConfig = path.join(sharedDir, "dsh-trace.json");
  const initEnv = {
    HARNESS_EVAL_URL: "https://eval.example.test",
    TRACE_INGEST_TOKEN: "custom-config-token-marker",
    PROJECT_ID: "default",
  };
  const shared = runTool(["init", "--config", sharedConfig], { home, env: initEnv });
  assert.equal(shared.status, 0, shared.stderr);
  assert.equal(fs.statSync(sharedDir).mode & 0o777, 0o755);
  assert.equal(fs.statSync(sharedConfig).mode & 0o777, 0o600);
  assert.equal(shared.stdout.includes("custom-config-token-marker"), false);

  const existingParent = path.join(home, "existing-parent");
  fs.mkdirSync(existingParent);
  fs.chmodSync(existingParent, 0o755);
  const nestedDir = path.join(existingParent, "private-config");
  const nestedConfig = path.join(nestedDir, "dsh-trace.json");
  const nested = runTool(["init", "--config", nestedConfig], { home, env: initEnv });
  assert.equal(nested.status, 0, nested.stderr);
  assert.equal(fs.statSync(existingParent).mode & 0o777, 0o755);
  assert.equal(fs.statSync(nestedDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(nestedConfig).mode & 0o777, 0o600);
});

test("appending turns or changing title/model keeps finished traces stable and avoids HTTP 409", async () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-stable", stableBaseEvents());
  const outbox = path.join(home, "out-stable");
  const localArgs = ["sync", "--session", sessionFile, "--local", "--project", "proj-stable", "--outbox", outbox, "--json"];
  const first = runTool(localArgs, { home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.includes("初始会话标题"), false);
  const firstNames = fs.readdirSync(outbox).filter((name) => name.endsWith(".trace.json")).sort();
  assert.equal(firstNames.length, 2);
  const firstBodies = new Map(firstNames.map((name) => [name, fs.readFileSync(path.join(outbox, name), "utf8")]));
  const firstTraces = new Map(readTraces(outbox).map((trace) => [trace.runId, trace]));
  assert.equal(firstTraces.get("sess-stable-turn-1").caseId, "sess-stable");
  assert.equal(firstTraces.get("sess-stable-turn-1").version, "model-a");
  assert.equal(firstTraces.get("sess-stable-turn-1").title, "DeepSeek Harness · sess-stable · turn 1");
  assert.equal(JSON.stringify(firstTraces.get("sess-stable-turn-1")).includes("初始会话标题"), false);

  writeSession(home + "/.dsh", "workspace-a", "sess-stable", [...stableBaseEvents(), ...stableAppendedEvents()]);
  const second = runTool(localArgs, { home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.includes("SECRET_CHANGED_SESSION_TITLE"), false);
  const secondSummary = JSON.parse(second.stdout);
  assert.equal(secondSummary.failed, 0);
  assert.equal(secondSummary.exported, 3);
  const secondNames = fs.readdirSync(outbox).filter((name) => name.endsWith(".trace.json")).sort();
  assert.equal(secondNames.length, 3);
  for (const [name, body] of firstBodies) {
    assert.ok(secondNames.includes(name));
    assert.equal(fs.readFileSync(path.join(outbox, name), "utf8"), body);
  }
  const secondTraces = new Map(readTraces(outbox).map((trace) => [trace.runId, trace]));
  assert.equal(secondTraces.get("sess-stable-turn-1").version, "model-a");
  assert.equal(secondTraces.get("sess-stable-turn-2").version, "model-a");
  assert.equal(secondTraces.get("sess-stable-turn-3").version, "model-c");
  assert.equal(secondTraces.get("sess-stable-turn-3").caseId, "sess-stable");
  assert.equal(secondTraces.get("sess-stable-turn-3").title, "DeepSeek Harness · sess-stable · turn 3");
  assert.equal(secondTraces.get("sess-stable-turn-3").tokens, 30);
  assert.deepEqual(secondTraces.get("sess-stable-turn-3").steps, [
    { stage: "Tool", name: "write_file", status: "ok" },
  ]);
  for (const trace of secondTraces.values()) {
    assert.equal(JSON.stringify(trace).includes("SECRET_CHANGED_SESSION_TITLE"), false);
    assertNoSecrets(JSON.stringify(trace));
  }

  const home2 = tempDir();
  const remoteSession = writeSession(home2 + "/.dsh", "workspace-a", "sess-stable", stableBaseEvents());
  const rows = new Map();
  const conflicts = [];
  const server = await startServer(digestHandler(rows, conflicts));
  try {
    const env = { HARNESS_EVAL_URL: server.url, TRACE_INGEST_TOKEN: "stable-token", PROJECT_ID: "proj-stable" };
    const remoteArgs = [
      "sync", "--session", remoteSession, "--project", "proj-stable",
      "--outbox", path.join(home2, "out-remote"), "--json",
    ];
    const up1 = await runToolAsync(remoteArgs, { home: home2, env });
    assert.equal(up1.status, 0, up1.stderr);
    assert.equal(JSON.parse(up1.stdout).exported, 2);
    assert.equal(rows.size, 2);
    assert.equal(conflicts.length, 0);

    writeSession(home2 + "/.dsh", "workspace-a", "sess-stable", [...stableBaseEvents(), ...stableAppendedEvents()]);
    const up2 = await runToolAsync(remoteArgs, { home: home2, env });
    assert.equal(up2.status, 0, up2.stderr);
    const summary2 = JSON.parse(up2.stdout);
    assert.equal(summary2.failed, 0);
    assert.equal(summary2.exported, 3);
    const statuses = new Map(summary2.items.map((item) => [item.runId, item.status]));
    assert.equal(statuses.get("sess-stable-turn-1"), "duplicate");
    assert.equal(statuses.get("sess-stable-turn-2"), "duplicate");
    assert.equal(statuses.get("sess-stable-turn-3"), "created");
    assert.equal(conflicts.length, 0);
    assert.equal(rows.size, 3);
    assert.equal(stableStringify(rows.get("sess-stable-turn-1")), stableStringify(firstTraces.get("sess-stable-turn-1")));
    for (const record of rows.values()) {
      assert.equal(JSON.stringify(record).includes("SECRET_CHANGED_SESSION_TITLE"), false);
      assertNoSecrets(JSON.stringify(record));
    }
  } finally {
    await server.close();
  }
});

test("failed upload preserves local files and retry succeeds after appending a new turn", async () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-stable", stableBaseEvents());
  const outbox = path.join(home, "out-retry");
  const rows = new Map();
  const conflicts = [];
  let deny = true;
  const server = await startServer(digestHandler(rows, conflicts, () => deny));
  try {
    const env = { HARNESS_EVAL_URL: server.url, TRACE_INGEST_TOKEN: "retry-token", PROJECT_ID: "proj-retry" };
    const args = [
      "sync", "--session", sessionFile, "--project", "proj-retry", "--outbox", outbox, "--json",
    ];
    const failed = await runToolAsync(args, { home, env });
    assert.equal(failed.status, 1);
    const failedSummary = JSON.parse(failed.stdout);
    assert.equal(failedSummary.failed, 2);
    assert.equal(failedSummary.exported, 0);
    const namesBefore = fs.readdirSync(outbox).filter((name) => name.endsWith(".trace.json")).sort();
    assert.equal(namesBefore.length, 2);
    const bodiesBefore = new Map(namesBefore.map((name) => [name, fs.readFileSync(path.join(outbox, name), "utf8")]));

    writeSession(home + "/.dsh", "workspace-a", "sess-stable", [...stableBaseEvents(), ...stableAppendedEvents()]);
    deny = false;
    const retry = await runToolAsync(args, { home, env });
    assert.equal(retry.status, 0, retry.stderr);
    const retrySummary = JSON.parse(retry.stdout);
    assert.equal(retrySummary.failed, 0);
    assert.equal(retrySummary.exported, 3);
    assert.ok(retrySummary.items.every((item) => item.status === "created"));
    assert.equal(conflicts.length, 0);
    assert.equal(rows.size, 3);
    for (const [name, body] of bodiesBefore) {
      assert.equal(fs.readFileSync(path.join(outbox, name), "utf8"), body);
    }
    assert.equal(fs.readdirSync(outbox).filter((name) => name.endsWith(".trace.json")).length, 3);

    const replay = await runToolAsync(args, { home, env });
    assert.equal(replay.status, 0, replay.stderr);
    const replaySummary = JSON.parse(replay.stdout);
    assert.ok(replaySummary.items.every((item) => item.status === "duplicate"));
    assert.equal(rows.size, 3);
    assert.equal(conflicts.length, 0);
  } finally {
    await server.close();
  }
});

test("interleaved turns are filtered strictly by turn number", () => {
  const home = tempDir();
  const events = [
    { type: "session", version: 4, id: "sess-interleave", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-m" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
    assistantMessage(3, 1100, 1, 10),
    { type: "tool/call", seq: 4, time: 1200, data: { turn: 1, step: 1, callId: "shared", name: "first_tool" } },
    { type: "turn/start", seq: 5, time: 2000, data: { turn: 2 } },
    assistantMessage(6, 2100, 2, 50),
    { type: "tool/call", seq: 7, time: 2200, data: { turn: 2, step: 1, callId: "shared", name: "second_tool" } },
    toolResult(8, 2300, 2, "shared", false),
    { type: "turn/end", seq: 9, time: 2400, data: { turn: 2, reason: { kind: "completed" } } },
    toolResult(10, 1300, 1, "shared", true),
    { type: "turn/end", seq: 11, time: 1500, data: { turn: 1, reason: { kind: "error" } } },
  ];
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-interleave", events);
  const outbox = path.join(home, "out-interleave");
  const result = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-interleave", "--outbox", outbox, "--json",
  ], { home });
  assert.equal(result.status, 0, result.stderr);
  const traces = new Map(readTraces(outbox).map((trace) => [trace.runId, trace]));
  assert.equal(traces.size, 2);
  const first = traces.get("sess-interleave-turn-1");
  const second = traces.get("sess-interleave-turn-2");
  assert.equal(first.tokens, 10);
  assert.equal(first.state, "failed");
  assert.equal(first.durationMs, 500);
  assert.deepEqual(first.steps, [{ stage: "Tool", name: "first_tool", status: "error" }]);
  assert.equal(second.tokens, 50);
  assert.equal(second.state, "completed");
  assert.equal(second.durationMs, 400);
  assert.deepEqual(second.steps, [{ stage: "Tool", name: "second_tool", status: "ok" }]);
  assert.equal(JSON.stringify(first).includes("second_tool"), false);
  assert.equal(JSON.stringify(second).includes("first_tool"), false);
});

test("duplicate tool ids, missing timestamps, and abnormal turn/end values stay conservative and deterministic", () => {
  const home = tempDir();
  const events = [
    { type: "session", version: 4, id: "sess-edge", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-edge" } },
    // Turn 1: duplicate call IDs paired in order; start/tool events have no timestamps.
    { type: "turn/start", seq: 2, data: { turn: 1 } },
    { type: "tool/call", seq: 3, data: { turn: 1, step: 1, callId: "dup", name: "first" } },
    { type: "tool/call", seq: 4, data: { turn: 1, step: 1, callId: "dup", name: "second" } },
    { type: "tool/result", seq: 5, data: { turn: 1, message: { toolCallId: "dup", isError: false } } },
    { type: "tool/result", seq: 6, data: { turn: 1, message: { toolCallId: "dup", isError: true } } },
    assistantMessage(7, 1100, 1, 5),
    { type: "turn/end", seq: 8, time: 1200, data: { turn: 1, reason: { kind: "completed" } } },
    { type: "turn/end", seq: 9, time: 1300, data: { turn: 1, reason: { kind: "error" } } },
    // Turn 2: no timestamps at all -> duration omitted, run still exports.
    { type: "turn/start", seq: 10, data: { turn: 2 } },
    { type: "tool/call", seq: 11, data: { turn: 2, callId: "t2", name: "no_time_tool" } },
    { type: "tool/result", seq: 12, data: { turn: 2, message: { toolCallId: "t2", isError: false } } },
    { type: "turn/end", seq: 13, data: { turn: 2, reason: { kind: "completed" } } },
    // Turn 3: missing reason maps to failed.
    { type: "turn/start", seq: 14, time: 3000, data: { turn: 3 } },
    { type: "turn/end", seq: 15, time: 3500, data: { turn: 3 } },
    // Turn 4: mismatched turn/end must not close this turn.
    { type: "turn/start", seq: 16, time: 4000, data: { turn: 4 } },
    { type: "turn/end", seq: 17, time: 4100, data: { turn: 99, reason: { kind: "completed" } } },
    // Turn 5: unknown reason containing a known word must fail conservatively.
    { type: "turn/start", seq: 18, time: 5000, data: { turn: 5 } },
    { type: "turn/end", seq: 19, time: 5200, data: { turn: 5, reason: { kind: "stopped_by_policy" } } },
    // Turn 6: non-string reason kind must fail conservatively.
    { type: "turn/start", seq: 20, time: 6000, data: { turn: 6 } },
    { type: "turn/end", seq: 21, time: 6100, data: { turn: 6, reason: { kind: 42 } } },
    // Turn 7: missing turn/end timestamp -> duration omitted and --since skips it.
    { type: "turn/start", seq: 22, time: 7000, data: { turn: 7 } },
    assistantMessage(23, 7100, 7, 3),
    { type: "turn/end", seq: 24, data: { turn: 7, reason: { kind: "completed" } } },
  ];
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-edge", events);
  const outbox = path.join(home, "out-edge");
  const result = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-edge", "--outbox", outbox, "--json",
  ], { home });
  assert.equal(result.status, 0, result.stderr);
  const traces = new Map(readTraces(outbox).map((trace) => [trace.runId, trace]));
  assert.deepEqual([...traces.keys()].sort(), [
    "sess-edge-turn-1", "sess-edge-turn-2", "sess-edge-turn-3",
    "sess-edge-turn-5", "sess-edge-turn-6", "sess-edge-turn-7",
  ]);
  assert.equal(traces.has("sess-edge-turn-4"), false);
  const first = traces.get("sess-edge-turn-1");
  assert.equal(first.state, "completed");
  assert.equal(first.tokens, 5);
  assert.equal("durationMs" in first, false);
  assert.deepEqual(first.steps, [
    { stage: "Tool", name: "first", status: "ok" },
    { stage: "Tool", name: "second", status: "error" },
  ]);
  const second = traces.get("sess-edge-turn-2");
  assert.equal(second.state, "completed");
  assert.equal("durationMs" in second, false);
  assert.deepEqual(second.steps, [{ stage: "Tool", name: "no_time_tool", status: "ok" }]);
  const third = traces.get("sess-edge-turn-3");
  assert.equal(third.state, "failed");
  assert.equal(third.durationMs, 500);
  const fifth = traces.get("sess-edge-turn-5");
  assert.equal(fifth.state, "failed");
  assert.equal(fifth.durationMs, 200);
  const sixth = traces.get("sess-edge-turn-6");
  assert.equal(sixth.state, "failed");
  assert.equal(sixth.durationMs, 100);
  const seventh = traces.get("sess-edge-turn-7");
  assert.equal(seventh.state, "completed");
  assert.equal(seventh.tokens, 3);
  assert.equal("durationMs" in seventh, false);

  const sinceDry = runTool([
    "sync", "--session", sessionFile, "--project", "proj-edge", "--outbox", path.join(home, "out-edge-since"),
    "--dry-run", "--since", "1970-01-01T00:00:00.000Z", "--json",
  ], { home });
  assert.equal(sinceDry.status, 0, sinceDry.stderr);
  const sinceSummary = JSON.parse(sinceDry.stdout);
  assert.equal(sinceSummary.skipped, 2);
  assert.equal(sinceSummary.exported, 4);
  assert.deepEqual(sinceSummary.items.map((item) => item.runId), [
    "sess-edge-turn-1", "sess-edge-turn-3", "sess-edge-turn-5", "sess-edge-turn-6",
  ]);
  assert.equal("durationMs" in sinceSummary.items.find((item) => item.runId === "sess-edge-turn-1"), false);
});

test("invalid turn numbers and malformed events reject the whole session without polluted traces", () => {
  const home = tempDir();
  const baseSession = {
    type: "session", version: 4, id: "sess-bad-turn", createdAt: 900,
    cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0,
  };
  const selection = { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-bad" } };
  const cases = [
    {
      name: "invalid-turn-start",
      events: [
        { ...baseSession, id: "sess-bad-start" },
        selection,
        { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
        assistantMessage(3, 1100, 1, 2),
        { type: "turn/start", seq: 4, time: 2000, data: { turn: "2x-SECRET_TURN_MARKER" } },
        assistantMessage(5, 2100, 1, 99),
        { type: "turn/end", seq: 6, time: 2200, data: { turn: 1, reason: { kind: "completed" } } },
      ],
      pattern: /非法 turn 编号/,
    },
    {
      name: "missing-turn-start-number",
      events: [
        { ...baseSession, id: "sess-bad-start-missing" },
        selection,
        { type: "turn/start", seq: 2, time: 1000, data: {} },
        assistantMessage(3, 1100, 1, 2),
        { type: "turn/end", seq: 4, time: 1200, data: { turn: 1, reason: { kind: "completed" } } },
      ],
      pattern: /缺少有效的 turn 编号/,
    },
    {
      name: "invalid-turn-end",
      events: [
        { ...baseSession, id: "sess-bad-end" },
        selection,
        { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
        assistantMessage(3, 1100, 1, 7),
        { type: "turn/end", seq: 4, time: 1200, data: { turn: null, reason: { kind: "completed" } } },
      ],
      pattern: /非法 turn 编号/,
    },
    {
      name: "missing-turn-end-number",
      events: [
        { ...baseSession, id: "sess-bad-end-missing" },
        selection,
        { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
        assistantMessage(3, 1100, 1, 7),
        { type: "turn/end", seq: 4, time: 1200, data: { reason: { kind: "completed" } } },
      ],
      pattern: /缺少有效的 turn 编号/,
    },
    {
      name: "invalid-turn-on-message",
      events: [
        { ...baseSession, id: "sess-bad-message-turn" },
        selection,
        { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
        assistantMessage(3, 1100, 1, 2),
        {
          type: "assistant/message",
          seq: 4,
          time: 1200,
          data: {
            turn: 1.5,
            step: 1,
            message: { role: "assistant", content: [], source: { kind: "model" }, id: "a4" },
            usage: { totalTokens: 99 },
          },
        },
        { type: "turn/end", seq: 5, time: 1300, data: { turn: 1, reason: { kind: "completed" } } },
      ],
      pattern: /非法 turn 编号/,
    },
    {
      name: "malformed-event-data",
      events: [
        { ...baseSession, id: "sess-bad-data" },
        selection,
        { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
        { type: "tool/call", seq: 3, time: 1100, data: "SECRET_EVENT_DATA_MARKER" },
        { type: "turn/end", seq: 4, time: 1200, data: { turn: 1, reason: { kind: "completed" } } },
      ],
      pattern: /data 不是有效事件对象/,
    },
    {
      name: "missing-event-type",
      events: [
        { ...baseSession, id: "sess-missing-type" },
        { seq: 2, time: 950 },
        { type: "turn/start", seq: 3, time: 1000, data: { turn: 1 } },
        { type: "turn/end", seq: 4, time: 1200, data: { turn: 1, reason: { kind: "completed" } } },
      ],
      pattern: /缺少有效的事件类型/,
    },
  ];
  for (const { name, events, pattern } of cases) {
    const file = writeSession(home + "/.dsh", "workspace-a", name, events);
    const outbox = path.join(home, `out-${name}`);
    const result = runTool([
      "sync", "--session", file, "--local", "--project", "proj-bad-turn", "--outbox", outbox, "--json",
    ], { home });
    assert.equal(result.status, 1, `${name}: ${result.stderr}`);
    const text = result.stdout + result.stderr;
    assert.equal(text.includes("SECRET_TURN_MARKER"), false, name);
    assert.equal(text.includes("SECRET_EVENT_DATA_MARKER"), false, name);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, false, name);
    assert.equal(summary.failed, 1, name);
    assert.equal(summary.exported, 0, name);
    assert.equal(summary.items[0].status, "failed", name);
    assert.match(summary.items[0].error, pattern, name);
    assert.equal(fs.existsSync(outbox), false, name);
  }
});

test("damaged session logs fail clearly without generating partial traces", () => {
  const home = tempDir();
  const dir = path.join(home, ".dsh", "sessions", "workspace-a", "sess-corrupt");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  const lines = [
    JSON.stringify({ type: "session", version: 4, id: "sess-corrupt" }),
    JSON.stringify({ type: "turn/start", seq: 1, time: 1000, data: { turn: 1 } }),
    JSON.stringify({ type: "turn/end", seq: 2, time: 2000, data: { turn: 1, reason: { kind: "completed" } } }),
    "{\"type\":\"tool/call\",\"data\":{\"secret\":\"SECRET_CORRUPT_MARKER\"",
  ].join("\n");
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(lines, "utf8")));
  const outbox = path.join(home, "out-corrupt");
  const result = runTool([
    "sync", "--session", file, "--local", "--project", "proj-corrupt", "--outbox", outbox, "--json",
  ], { home });
  assert.equal(result.status, 1);
  const text = result.stdout + result.stderr;
  assert.equal(text.includes("SECRET_CORRUPT_MARKER"), false);
  assert.match(text, /第 4 行不是有效 JSON/);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.ok, false);
  assert.equal(summary.failed, 1);
  assert.equal(summary.exported, 0);
  assert.equal(summary.items[0].status, "failed");
  assert.equal(fs.existsSync(outbox), false);
});

test("invalid project IDs, path options, and control characters are rejected before writing", () => {
  const home = tempDir();
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-valid", syntheticSessionEvents({ sessionId: "sess-valid" }));
  const inside = path.join(home, "inside-outbox");
  const badCases = [
    ["sync", "--session", sessionFile, "--local", "--project", "../../escape", "--outbox", inside, "--json"],
    ["sync", "--session", sessionFile, "--local", "--project", "bad/id", "--outbox", inside, "--json"],
    ["sync", "--session", sessionFile, "--local", "--project", "proj-valid", "--outbox=", "--json"],
    ["sync", "--session", sessionFile, "--local", "--project", "proj-valid", "--sessions-root=", "--json"],
    ["sync", "--session", sessionFile, "--local", "--project", "proj-valid", "--context=", "--json"],
    ["sync", "--session", sessionFile, "--local", "--project", "proj-valid", "--case", "line\nbreak", "--outbox", inside, "--json"],
    ["sync", "--session", sessionFile, "--local", "--project", "proj-valid", "--version", "line\nbreak", "--outbox", inside, "--json"],
  ];
  for (const args of badCases) {
    const result = runTool(args, { home });
    assert.equal(result.status, 2, `args=${JSON.stringify(args)} stderr=${result.stderr}`);
    assert.ok(result.stderr.trim().length > 0);
  }
  assert.equal(fs.existsSync(inside), false);
  assert.equal(fs.existsSync(path.join(home, "HarnessEvalInbox")), false);

  const defaultOutboxArgs = [
    "sync", "--session", sessionFile, "--local", "--project", "../../escape", "--json",
  ];
  const defaultOutbox = runTool(defaultOutboxArgs, { home });
  assert.equal(defaultOutbox.status, 2);
  assert.match(defaultOutbox.stderr, /项目 ID/);
  assert.equal(fs.existsSync(path.join(home, "HarnessEvalInbox")), false);

  const initBad = runTool(["init"], {
    home,
    env: {
      HARNESS_EVAL_URL: "https://eval.example.test",
      TRACE_INGEST_TOKEN: "project-token-marker",
      PROJECT_ID: "../../escape",
    },
  });
  assert.equal(initBad.status, 2);
  assert.match(initBad.stderr, /项目 ID/);
  assert.equal(fs.existsSync(path.join(home, ".config", "harness-eval", "dsh-trace.json")), false);
});

test("Unicode field limits match server validation and --context is validated and sanitized", () => {
  const home = tempDir();
  const longTitle = `标题${"😀".repeat(300)}`;
  const events = [
    { type: "session", version: 4, id: "sess-unicode", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 910, data: { provider: "deepseek", model: "model-u" } },
    { type: "session/title", seq: 2, time: 920, data: { title: longTitle, messageSeqs: [], source: { kind: "provider" } } },
    { type: "turn/start", seq: 3, time: 1000, data: { turn: 1 } },
    assistantMessage(4, 1100, 1, 8),
    { type: "turn/end", seq: 5, time: 1500, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-unicode", events);
  const outDefault = path.join(home, "out-unicode-default");
  const defaultRun = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-unicode", "--outbox", outDefault, "--json",
  ], { home });
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  const defaultTrace = readTraces(outDefault)[0];
  assert.equal(defaultTrace.caseId, "sess-unicode");
  assert.equal(defaultTrace.title, "DeepSeek Harness · sess-unicode · turn 1");
  assert.equal(JSON.stringify(defaultTrace).includes("😀"), false);

  const maxCase = "😀".repeat(120);
  const boundary = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-unicode",
    "--case", maxCase, "--outbox", path.join(home, "out-boundary"), "--json",
  ], { home });
  assert.equal(boundary.status, 0, boundary.stderr);
  const boundaryTrace = readTraces(path.join(home, "out-boundary"))[0];
  assert.equal(boundaryTrace.caseId.length, 240);
  assert.ok(boundaryTrace.title.length > 0 && boundaryTrace.title.length <= 240);

  const tooLong = "😀".repeat(121);
  for (const [flag, label] of [["--case", "caseId"], ["--version", "version"]]) {
    const result = runTool([
      "sync", "--session", sessionFile, "--local", "--project", "proj-unicode",
      flag, tooLong, "--outbox", path.join(home, `out-too-long-${label}`), "--json",
    ], { home });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /不能超过 240/);
    assert.equal(fs.existsSync(path.join(home, `out-too-long-${label}`)), false);
  }

  const badContexts = [
    ["{bad", /不是有效 JSON/],
    ["[]", /必须是 JSON 对象/],
    [JSON.stringify({ inputSummary: "" }), /必须是非空字符串/],
    [JSON.stringify({ outputSummary: 123 }), /必须是非空字符串/],
    [JSON.stringify({ inputSummary: "😀".repeat(8001) }), /不能超过 16000/],
    [JSON.stringify({ inputSummary: "bad\ud800" }), /无效的 Unicode/],
  ];
  for (let index = 0; index < badContexts.length; index += 1) {
    const [content, pattern] = badContexts[index];
    const contextFile = path.join(home, `bad-context-${index}.json`);
    fs.writeFileSync(contextFile, content);
    const outbox = path.join(home, `out-bad-context-${index}`);
    const result = runTool([
      "sync", "--session", sessionFile, "--local", "--project", "proj-unicode",
      "--context", contextFile, "--outbox", outbox, "--json",
    ], { home });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, pattern);
    assert.equal(fs.existsSync(outbox), false);
  }
  const missingContext = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-unicode",
    "--context", path.join(home, "does-not-exist.json"), "--outbox", path.join(home, "out-missing-context"), "--json",
  ], { home });
  assert.equal(missingContext.status, 2);
  assert.match(missingContext.stderr, /无法读取 --context/);

  const reviewFile = path.join(home, "review-extra.json");
  fs.writeFileSync(reviewFile, JSON.stringify({
    inputSummary: "已脱敏输入摘要",
    outputSummary: "已脱敏交付摘要",
    rawPrompt: "SECRET_CONTEXT_MARKER",
    authorization: "SECRET_CONTEXT_TOKEN",
  }));
  const contextOut = path.join(home, "out-context-safe");
  const withContext = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-unicode",
    "--context", reviewFile, "--outbox", contextOut, "--json",
  ], { home });
  assert.equal(withContext.status, 0, withContext.stderr);
  const contextTrace = readTraces(contextOut)[0];
  assert.equal(contextTrace.inputSummary, "已脱敏输入摘要");
  assert.equal(contextTrace.outputSummary, "已脱敏交付摘要");
  const contextOutput = withContext.stdout + withContext.stderr;
  assert.equal(JSON.stringify(contextTrace).includes("SECRET_CONTEXT_MARKER"), false);
  assert.equal(JSON.stringify(contextTrace).includes("SECRET_CONTEXT_TOKEN"), false);
  assert.equal(contextOutput.includes("SECRET_CONTEXT_MARKER"), false);
  assert.equal(contextOutput.includes("SECRET_CONTEXT_TOKEN"), false);
});

test("--dry-run performs the same field, step-count, and size validation as real generation", () => {
  const home = tempDir();
  const tooManySteps = [
    { type: "session", version: 4, id: "sess-too-many-steps", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 910, data: { provider: "deepseek", model: "model-limit" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
  ];
  for (let index = 0; index < 5001; index += 1) {
    tooManySteps.push({
      type: "tool/call",
      seq: index + 3,
      time: 1000 + index,
      data: { turn: 1, step: 1, callId: `c${index}`, name: `tool_${index}` },
    });
  }
  tooManySteps.push({ type: "turn/end", seq: 5004, time: 7000, data: { turn: 1, reason: { kind: "completed" } } });
  const tooManyFile = writeSession(home + "/.dsh", "workspace-a", "sess-too-many-steps", tooManySteps);
  const dryLimitOutbox = path.join(home, "out-dry-step-limit");
  const dryLimit = runTool([
    "sync", "--session", tooManyFile, "--project", "proj-limit", "--outbox", dryLimitOutbox, "--dry-run", "--json",
  ], { home });
  assert.equal(dryLimit.status, 1, dryLimit.stderr);
  const dryLimitSummary = JSON.parse(dryLimit.stdout);
  assert.equal(dryLimitSummary.dryRun, true);
  assert.equal(dryLimitSummary.ok, false);
  assert.equal(dryLimitSummary.failed, 1);
  assert.equal(dryLimitSummary.exported, 0);
  assert.match(dryLimitSummary.items[0].error, /5000/);
  assert.equal(fs.existsSync(dryLimitOutbox), false);
  const realLimit = runTool([
    "sync", "--session", tooManyFile, "--local", "--project", "proj-limit",
    "--outbox", dryLimitOutbox, "--json",
  ], { home });
  assert.equal(realLimit.status, 1, realLimit.stderr);
  const realLimitSummary = JSON.parse(realLimit.stdout);
  assert.equal(realLimitSummary.failed, 1);
  assert.equal(realLimitSummary.exported, 0);
  assert.match(realLimitSummary.items[0].error, /5000/);
  assert.equal(fs.existsSync(dryLimitOutbox), false);

  const longName = "汉".repeat(500);
  const oversized = [
    { type: "session", version: 4, id: "sess-oversized", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 910, data: { provider: "deepseek", model: "model-limit" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
  ];
  for (let index = 0; index < 5000; index += 1) {
    oversized.push({
      type: "tool/call",
      seq: index + 3,
      time: 1000 + index,
      data: { turn: 1, step: 1, callId: `big${index}`, name: longName },
    });
  }
  oversized.push({ type: "turn/end", seq: 5003, time: 7000, data: { turn: 1, reason: { kind: "completed" } } });
  const oversizedFile = writeSession(home + "/.dsh", "workspace-a", "sess-oversized", oversized);
  const drySizeOutbox = path.join(home, "out-dry-size-limit");
  const drySize = runTool([
    "sync", "--session", oversizedFile, "--project", "proj-limit", "--outbox", drySizeOutbox, "--dry-run", "--json",
  ], { home });
  assert.equal(drySize.status, 1, drySize.stderr);
  const drySizeSummary = JSON.parse(drySize.stdout);
  assert.equal(drySizeSummary.failed, 1);
  assert.equal(drySizeSummary.exported, 0);
  assert.match(drySizeSummary.items[0].error, /5 MiB/);
  assert.equal(fs.existsSync(drySizeOutbox), false);
  const realSize = runTool([
    "sync", "--session", oversizedFile, "--local", "--project", "proj-limit",
    "--outbox", drySizeOutbox, "--json",
  ], { home });
  assert.equal(realSize.status, 1, realSize.stderr);
  assert.match(JSON.parse(realSize.stdout).items[0].error, /5 MiB/);
  assert.equal(fs.existsSync(drySizeOutbox), false);

  const longSessionId = "s".repeat(240);
  const badFieldFile = writeSession(home + "/.dsh", "workspace-a", longSessionId, [
    { type: "session", version: 4, id: longSessionId },
    { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-limit" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
    { type: "turn/end", seq: 3, time: 1200, data: { turn: 1, reason: { kind: "completed" } } },
  ]);
  const dryFieldOutbox = path.join(home, "out-dry-field");
  const dryField = runTool([
    "sync", "--session", badFieldFile, "--project", "proj-limit", "--outbox", dryFieldOutbox, "--dry-run", "--json",
  ], { home });
  assert.equal(dryField.status, 1, dryField.stderr);
  const dryFieldSummary = JSON.parse(dryField.stdout);
  assert.equal(dryFieldSummary.failed, 1);
  assert.equal(dryFieldSummary.exported, 0);
  assert.match(dryFieldSummary.items[0].error, /runId.*240/);
  assert.equal(fs.existsSync(dryFieldOutbox), false);

  const badUnicodeFile = writeSession(home + "/.dsh", "workspace-a", "sess-bad-unicode", [
    { type: "session", version: 4, id: "sess-\ud800bad" },
    { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-limit" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
    { type: "turn/end", seq: 3, time: 1200, data: { turn: 1, reason: { kind: "completed" } } },
  ]);
  const dryUnicodeOutbox = path.join(home, "out-dry-unicode");
  const dryUnicode = runTool([
    "sync", "--session", badUnicodeFile, "--project", "proj-limit",
    "--outbox", dryUnicodeOutbox, "--dry-run", "--json",
  ], { home });
  assert.equal(dryUnicode.status, 1, dryUnicode.stderr);
  const dryUnicodeSummary = JSON.parse(dryUnicode.stdout);
  assert.equal(dryUnicodeSummary.failed, 1);
  assert.equal(dryUnicodeSummary.exported, 0);
  assert.match(dryUnicodeSummary.items[0].error, /无效的 Unicode/);
  assert.equal(fs.existsSync(dryUnicodeOutbox), false);
});

test("adversarial server responses cannot echo credentials or inject receipt fields", async () => {
  const home = tempDir();
  const sessionFile = writeSession(
    home + "/.dsh", "workspace-a", "sess-adversarial",
    syntheticSessionEvents({ sessionId: "sess-adversarial" }),
  );
  const token = "adv-token-marker";
  const accessId = "adv-client-id-marker";
  const accessSecret = "adv-client-secret-marker";
  const unicodeEscape = (value, upper = false) => [...value].map((character) => {
    const hex = character.charCodeAt(0).toString(16).padStart(4, "0");
    return `\\u${upper ? hex.toUpperCase() : hex}`;
  }).join("");
  let mode = "html-error";
  const server = await startServer((entry, res) => {
    if (mode === "unicode-receipt") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: "created",
        id: unicodeEscape(token),
        revision: 7,
        [token]: accessSecret,
        echo: `Bearer ${token}`,
      }));
      return;
    }
    if (mode === "mixed-receipt") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: "created",
        id: "receipt-plain",
        revision: 2,
        ["__proto__"]: { polluted: true, secret: accessSecret },
        [token]: { nested: [accessId, accessSecret] },
        html: `<b>${token}</b>`,
      }));
      return;
    }
    if (mode === "invalid-id" || mode === "invalid-revision" || mode === "invalid-status") {
      const payload = { status: "created", id: "receipt-1", revision: 1 };
      if (mode === "invalid-id") payload.id = { echo: token };
      if (mode === "invalid-revision") payload.revision = "1";
      if (mode === "invalid-status") payload.status = `created-${token}`;
      sendJson(res, 201, payload);
      return;
    }
    if (mode === "html-success") {
      res.writeHead(201, { "Content-Type": "text/html" });
      res.end(`<html><body>RAW_HTML_SUCCESS ${token} ${accessSecret}</body></html>`);
      return;
    }
    if (mode === "html-error") {
      res.writeHead(400, { "Content-Type": "text/html" });
      res.end(`<html><body>RAW_HTML_ERROR ${token} ${accessSecret}</body></html>`);
      return;
    }
    if (mode === "plain-error") {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(`RAW_TEXT_ERROR ${token} ${accessSecret}`);
      return;
    }
    if (mode === "escaped-error") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: `${unicodeEscape(token)} ${unicodeEscape(accessSecret, true)} ${token}`,
        echo: `Bearer ${token}`,
      }));
    }
  });
  try {
    const env = {
      HARNESS_EVAL_URL: server.url,
      TRACE_INGEST_TOKEN: token,
      PROJECT_ID: "proj-adversarial",
      CF_ACCESS_CLIENT_ID: accessId,
      CF_ACCESS_CLIENT_SECRET: accessSecret,
    };
    const maliciousMarkers = [
      token,
      accessId,
      accessSecret,
      unicodeEscape(token),
      unicodeEscape(token, true),
      unicodeEscape(accessSecret),
      unicodeEscape(accessSecret, true),
      "RAW_HTML_SUCCESS",
      "RAW_HTML_ERROR",
      "RAW_TEXT_ERROR",
    ];
    const outbox = path.join(home, "out-adversarial");
    const args = ["sync", "--session", sessionFile, "--outbox", outbox, "--json"];
    const missing = await runToolAsync(args, { home, env });
    assert.equal(missing.status, 1, missing.stderr);
    for (const marker of maliciousMarkers) {
      assert.equal((missing.stdout + missing.stderr).includes(marker), false, `missing marker ${marker}`);
    }
    const missingSummary = JSON.parse(missing.stdout);
    assert.equal(missingSummary.failed, 3);
    for (const item of missingSummary.items) {
      assert.equal(item.status, "failed");
      for (const marker of maliciousMarkers) {
        assert.equal(JSON.stringify(item).includes(marker), false, `missing item marker ${marker}`);
      }
    }

    mode = "unicode-receipt";
    const unicode = await runToolAsync([
      "sync", "--session", sessionFile, "--project", "proj-adversarial", "--outbox", outbox, "--json",
    ], { home, env });
    assert.equal(unicode.status, 0, unicode.stderr);
    for (const marker of maliciousMarkers) {
      assert.equal((unicode.stdout + unicode.stderr).includes(marker), false, `unicode marker ${marker}`);
    }
    const unicodeSummary = JSON.parse(unicode.stdout);
    for (const item of unicodeSummary.items) {
      assert.equal(item.status, "created");
      assert.deepEqual(Object.keys(item.receipt).sort(), ["id", "revision", "status"]);
      assert.equal(item.receipt.status, "created");
      assert.equal(item.receipt.revision, 7);
      assert.match(item.receipt.id, /\[REDACTED\]/);
    }
    const unicodeTerminal = await runToolAsync([
      "sync", "--session", sessionFile, "--project", "proj-adversarial", "--outbox", outbox,
    ], { home, env });
    assert.equal(unicodeTerminal.status, 0, unicodeTerminal.stderr);
    for (const marker of maliciousMarkers) {
      assert.equal((unicodeTerminal.stdout + unicodeTerminal.stderr).includes(marker), false,
        `terminal marker ${marker}`);
    }
    const direct = await runPushAsync(unicodeSummary.items[0].file, server.url, {
      home,
      env: {
        TRACE_INGEST_TOKEN: token,
        CF_ACCESS_CLIENT_ID: accessId,
        CF_ACCESS_CLIENT_SECRET: accessSecret,
      },
    });
    assert.equal(direct.status, 0, direct.stderr);
    const directReceipt = JSON.parse(direct.stdout);
    assert.deepEqual(Object.keys(directReceipt).sort(), ["id", "revision", "status"]);
    assert.match(directReceipt.id, /\[REDACTED\]/);
    for (const marker of maliciousMarkers) {
      assert.equal((direct.stdout + direct.stderr).includes(marker), false, `direct marker ${marker}`);
    }

    mode = "mixed-receipt";
    const mixed = await runToolAsync(args, { home, env });
    assert.equal(mixed.status, 0, mixed.stderr);
    const mixedSummary = JSON.parse(mixed.stdout);
    for (const item of mixedSummary.items) {
      assert.deepEqual(Object.keys(item.receipt).sort(), ["id", "revision", "status"]);
      assert.equal(item.receipt.id, "receipt-plain");
      assert.equal(item.receipt.revision, 2);
      assert.equal(JSON.stringify(item.receipt).includes("polluted"), false);
      for (const marker of maliciousMarkers) {
        assert.equal(JSON.stringify(item.receipt).includes(marker), false, `mixed marker ${marker}`);
      }
    }

    for (const failureMode of [
      "invalid-id", "invalid-revision", "invalid-status",
      "html-success", "html-error", "plain-error", "escaped-error",
    ]) {
      mode = failureMode;
      const failed = await runToolAsync(args, { home, env });
      assert.equal(failed.status, 1, `${failureMode}: ${failed.stderr}`);
      const text = failed.stdout + failed.stderr;
      for (const marker of maliciousMarkers) {
        assert.equal(text.includes(marker), false, `${failureMode} marker ${marker}`);
      }
      const summary = JSON.parse(failed.stdout);
      assert.equal(summary.failed, 3, failureMode);
      for (const item of summary.items) {
        assert.equal(item.status, "failed", failureMode);
        assert.equal(item.error.includes("RAW_"), false, failureMode);
        assert.equal(item.error.includes("<html>"), false, failureMode);
        assert.equal(item.error.includes("ECHO"), false, failureMode);
        if (failureMode.endsWith("-error") && failureMode !== "html-success") {
          assert.match(item.error, /^HTTP 400 /, failureMode);
        } else {
          assert.match(item.error, /回执无效/, failureMode);
        }
      }
    }
  } finally {
    await server.close();
  }
});

test("child process stderr and stdout never echo raw credentials from push failures", async () => {
  const home = tempDir();
  const sessionFile = writeSession(
    home + "/.dsh", "workspace-a", "sess-child",
    syntheticSessionEvents({ sessionId: "sess-child" }),
  );
  const token = "child-token-marker";
  const accessSecret = "child-secret-marker";
  const server = await startServer((entry, res) => sendJson(res, 201, { status: "created", id: "x", revision: 1 }));
  const wrapper = path.join(home, "fake-python.sh");
  fs.writeFileSync(wrapper, `#!/bin/sh
case "$1" in
  *push-trace.py)
    echo "RAW_CHILD_STDERR ${token} ${accessSecret}" >&2
    echo "RAW_CHILD_STDOUT ${token} ${accessSecret}"
    exit 1
    ;;
esac
exec python3 "$@"
`, { mode: 0o755 });
  try {
    const env = {
      HARNESS_EVAL_URL: server.url,
      TRACE_INGEST_TOKEN: token,
      PROJECT_ID: "proj-child",
      CF_ACCESS_CLIENT_ID: "child-client-id",
      CF_ACCESS_CLIENT_SECRET: accessSecret,
      PYTHON: wrapper,
    };
    for (const extra of [["--json"], []]) {
      const result = await runToolAsync([
        "sync", "--session", sessionFile, "--project", "proj-child",
        "--outbox", path.join(home, "out-child"), ...extra,
      ], { home, env });
      assert.equal(result.status, 1, result.stderr);
      const text = result.stdout + result.stderr;
      assert.equal(text.includes(token), false);
      assert.equal(text.includes(accessSecret), false);
      assert.equal(text.includes("RAW_CHILD_STDERR"), false);
      assert.equal(text.includes("RAW_CHILD_STDOUT"), false);
      if (extra.length) {
        const summary = JSON.parse(result.stdout);
        assert.equal(summary.failed, 3);
        for (const item of summary.items) {
          assert.equal(item.status, "failed");
          assert.match(item.error, /push-trace\.py 失败/);
          assert.equal(JSON.stringify(item).includes(token), false);
        }
      }
    }
  } finally {
    await server.close();
  }
});

test("events before turn/start or after turn/end never pollute any turn", () => {
  const home = tempDir();
  const events = [
    { type: "session", version: 4, id: "sess-window", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-window" } },
    // Pre-start pollution: tokens, tool results/calls, and events without a turn marker.
    assistantMessage(2, 910, 1, 77),
    { type: "assistant/message", seq: 3, time: 915, data: { step: 1, message: { role: "assistant", content: [], source: { kind: "model" }, id: "a0" }, usage: { totalTokens: 888 } } },
    { type: "tool/result", seq: 4, time: 920, data: { turn: 1, message: { toolCallId: "c1", isError: false } } },
    { type: "tool/call", seq: 5, time: 930, data: { turn: 1, callId: "pre", name: "pre_start_tool" } },
    { type: "turn/start", seq: 6, time: 1000, data: { turn: 1 } },
    assistantMessage(7, 1100, 1, 10),
    { type: "tool/call", seq: 8, time: 1200, data: { turn: 1, callId: "c1", name: "real_tool" } },
    { type: "turn/end", seq: 9, time: 2000, data: { turn: 1, reason: { kind: "completed" } } },
    // Post-end pollution for turn 1 must never re-enter turn 1 or leak into turn 2.
    assistantMessage(10, 2100, 1, 999),
    { type: "tool/call", seq: 11, time: 2200, data: { turn: 1, callId: "post", name: "post_end_tool" } },
    { type: "tool/result", seq: 12, time: 2250, data: { turn: 1, message: { toolCallId: "post", isError: false } } },
    { type: "assistant/message", seq: 13, time: 2260, data: { step: 1, message: { role: "assistant", content: [], source: { kind: "model" }, id: "a2" }, usage: { totalTokens: 555 } } },
    { type: "turn/start", seq: 14, time: 3000, data: { turn: 2 } },
    assistantMessage(15, 3100, 2, 5),
    { type: "turn/end", seq: 16, time: 3500, data: { turn: 2, reason: { kind: "completed" } } },
  ];
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-window", events);
  const outbox = path.join(home, "out-window");
  const result = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-window", "--outbox", outbox, "--json",
  ], { home });
  assert.equal(result.status, 0, result.stderr);
  const traces = new Map(readTraces(outbox).map((trace) => [trace.runId, trace]));
  assert.equal(traces.size, 2);
  const first = traces.get("sess-window-turn-1");
  assert.equal(first.tokens, 10);
  assert.equal(first.durationMs, 1000);
  assert.deepEqual(first.steps, [{ stage: "Tool", name: "real_tool", status: "error" }]);
  const second = traces.get("sess-window-turn-2");
  assert.equal(second.tokens, 5);
  assert.equal(second.durationMs, 500);
  assert.deepEqual(second.steps, []);
  const serialized = JSON.stringify([...traces.values()]);
  assert.equal(serialized.includes("pre_start_tool"), false);
  assert.equal(serialized.includes("post_end_tool"), false);
  assert.equal(serialized.includes("77"), false);
  assert.equal(serialized.includes("888"), false);
  assert.equal(serialized.includes("555"), false);
});

test("NUL characters are rejected by dry-run, local generation, and context validation", () => {
  const home = tempDir();
  const nulEvents = [
    { type: "session", version: 4, id: "sess-nul", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-nul" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
    { type: "tool/call", seq: 3, time: 1100, data: { turn: 1, callId: "c1", name: "bad\u0000tool" } },
    { type: "turn/end", seq: 4, time: 1200, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const nulSession = writeSession(home + "/.dsh", "workspace-a", "sess-nul", nulEvents);
  for (const mode of ["--dry-run", "--local"]) {
    const outbox = path.join(home, `out-nul-${mode}`);
    const result = runTool([
      "sync", "--session", nulSession, "--project", "proj-nul", "--outbox", outbox, mode, "--json",
    ], { home });
    assert.equal(result.status, 1, `${mode}: ${result.stderr}`);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.failed, 1, mode);
    assert.equal(summary.exported, 0, mode);
    assert.match(summary.items[0].error, /NUL/, mode);
    assert.equal(fs.existsSync(outbox), false, mode);
  }

  const normalEvents = [
    { type: "session", version: 4, id: "sess-nul-context", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-nul" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
    assistantMessage(3, 1100, 1, 3),
    { type: "turn/end", seq: 4, time: 1200, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const normalSession = writeSession(home + "/.dsh", "workspace-a", "sess-nul-context", normalEvents);
  for (const field of ["inputSummary", "outputSummary"]) {
    const contextFile = path.join(home, `nul-context-${field}.json`);
    fs.writeFileSync(contextFile, JSON.stringify({ [field]: "summary\u0000with-nul" }));
    for (const mode of ["--dry-run", "--local"]) {
      const outbox = path.join(home, `out-nul-context-${field}-${mode}`);
      const result = runTool([
        "sync", "--session", normalSession, "--project", "proj-nul",
        "--context", contextFile, "--outbox", outbox, mode, "--json",
      ], { home });
      assert.equal(result.status, 2, `${field} ${mode}: ${result.stderr}`);
      assert.match(result.stderr, /NUL/);
      assert.equal(fs.existsSync(outbox), false);
    }
  }
});

test("corrupted config origin fails safely and never falls back to old credentials", async () => {
  const home = tempDir();
  const sessionFile = writeSession(
    home + "/.dsh", "workspace-a", "sess-origin-corrupt",
    syntheticSessionEvents({ sessionId: "sess-origin-corrupt" }),
  );
  const server = await startServer((entry, res) => sendJson(res, 201, { status: "created", id: "x", revision: 1 }));
  const tokenA = "corrupt-old-token-marker";
  const idA = "corrupt-old-client-id";
  const secretA = "corrupt-old-client-secret-marker";
  const tokenB = "corrupt-new-token-marker";
  const configDir = path.join(home, ".config", "harness-eval");
  const configPath = path.join(configDir, "dsh-trace.json");
  fs.mkdirSync(configDir, { recursive: true });
  try {
    for (const origin of ["not-a-url", `${server.url}/extra`, 123, ""]) {
      fs.writeFileSync(configPath, JSON.stringify({
        url: server.url,
        origin,
        projectId: "proj-origin",
        token: tokenA,
        cfAccessClientId: idA,
        cfAccessClientSecret: secretA,
      }), { mode: 0o600 });
      const outbox = path.join(home, `out-corrupt-${String(origin).replace(/[^a-z0-9]/gi, "_")}`);
      const result = await runToolAsync([
        "sync", "--session", sessionFile, "--project", "proj-origin", "--outbox", outbox, "--json",
      ], { home });
      assert.equal(result.status, 2, `origin=${origin} stderr=${result.stderr}`);
      assert.match(result.stderr, /origin|重新运行/);
      const text = result.stdout + result.stderr;
      for (const marker of [tokenA, idA, secretA]) assert.equal(text.includes(marker), false);
      assert.equal(server.requests.length, 0);
      assert.equal(fs.existsSync(outbox), false);
    }

    fs.writeFileSync(configPath, JSON.stringify({
      url: server.url,
      origin: "not-a-url",
      projectId: "proj-origin",
      token: tokenA,
    }), { mode: 0o600 });
    const before = fs.readFileSync(configPath, "utf8");
    const reinitMissing = await runToolAsync(["init"], {
      home,
      env: { HARNESS_EVAL_URL: server.url, PROJECT_ID: "proj-origin" },
    });
    assert.equal(reinitMissing.status, 2, reinitMissing.stderr);
    assert.match(reinitMissing.stderr, /origin|重新运行|TRACE_INGEST_TOKEN/);
    assert.equal(fs.readFileSync(configPath, "utf8"), before);
    assert.equal((reinitMissing.stdout + reinitMissing.stderr).includes(tokenA), false);
    assert.equal(server.requests.length, 0);

    const reinit = await runToolAsync(["init", "--json"], {
      home,
      env: {
        HARNESS_EVAL_URL: server.url,
        TRACE_INGEST_TOKEN: tokenB,
        PROJECT_ID: "proj-origin",
      },
    });
    assert.equal(reinit.status, 0, reinit.stderr);
    const repaired = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(repaired.origin, server.url);
    assert.equal(repaired.token, tokenB);
    assert.equal(JSON.stringify(repaired).includes(tokenA), false);
    assert.equal(JSON.stringify(repaired).includes(secretA), false);
    assert.equal((reinit.stdout + reinit.stderr).includes(tokenB), false);

    const syncOk = await runToolAsync([
      "sync", "--session", sessionFile, "--project", "proj-origin",
      "--outbox", path.join(home, "out-origin-repaired"), "--json",
    ], { home });
    assert.equal(syncOk.status, 0, syncOk.stderr);
    assert.equal(JSON.parse(syncOk.stdout).failed, 0);
    assert.equal(server.requests.every((request) => request.headers.authorization === `Bearer ${tokenB}`), true);
  } finally {
    await server.close();
  }
});

test("timestamps require strict units or ISO-8601 and reject short numeric years", () => {
  const home = tempDir();
  const events = [
    { type: "session", version: 4, id: "sess-time", createdAt: 900, cwd: "/tmp/synthetic", isSeeded: false, delegationDepth: 0 },
    { type: "model/selection", seq: 1, time: 900, data: { provider: "deepseek", model: "model-time" } },
    { type: "turn/start", seq: 2, time: 1000, data: { turn: 1 } },
    { type: "turn/end", seq: 3, time: "2026", data: { turn: 1, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 4, time: "2026", data: { turn: 2 } },
    { type: "turn/end", seq: 5, time: 2000, data: { turn: 2, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 6, time: "2026-12-18T10:00:00Z", data: { turn: 3 } },
    { type: "turn/end", seq: 7, time: "2026-12-18T10:00:01.500Z", data: { turn: 3, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 8, time: "2026-12-18T12:00:00+02:00", data: { turn: 4 } },
    { type: "turn/end", seq: 9, time: "2026-12-18T10:00:02Z", data: { turn: 4, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 10, time: 1000.5, data: { turn: 5 } },
    { type: "turn/end", seq: 11, time: 2000, data: { turn: 5, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 12, time: -1000, data: { turn: 6 } },
    { type: "turn/end", seq: 13, time: 2000, data: { turn: 6, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 14, time: 1e20, data: { turn: 7 } },
    { type: "turn/end", seq: 15, time: 2000, data: { turn: 7, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 16, time: "2026-02-30T00:00:00Z", data: { turn: 8 } },
    { type: "turn/end", seq: 17, time: "2026-03-01T00:00:00Z", data: { turn: 8, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 18, time: 1000, data: { turn: 9 } },
    { type: "turn/end", seq: 19, time: 2000, data: { turn: 9, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 20, timestamp: 1500, data: { turn: 10 } },
    { type: "turn/end", seq: 21, timestamp: 2500, data: { turn: 10, reason: { kind: "completed" } } },
  ];
  const sessionFile = writeSession(home + "/.dsh", "workspace-a", "sess-time", events);
  const outbox = path.join(home, "out-time");
  const result = runTool([
    "sync", "--session", sessionFile, "--local", "--project", "proj-time", "--outbox", outbox, "--json",
  ], { home });
  assert.equal(result.status, 0, result.stderr);
  const traces = new Map(readTraces(outbox).map((trace) => [trace.runId, trace]));
  assert.equal(traces.size, 10);
  for (const turn of [1, 2, 5, 6, 7, 8]) {
    assert.equal("durationMs" in traces.get(`sess-time-turn-${turn}`), false, `turn ${turn}`);
  }
  assert.equal(traces.get("sess-time-turn-3").durationMs, 1500);
  assert.equal(traces.get("sess-time-turn-4").durationMs, 2000);
  assert.equal(traces.get("sess-time-turn-9").durationMs, 1000);
  assert.equal(traces.get("sess-time-turn-10").durationMs, 1000);

  const shortSince = runTool([
    "sync", "--session", sessionFile, "--dry-run", "--since", "2026", "--json",
  ], { home });
  assert.equal(shortSince.status, 2, shortSince.stderr);
  assert.match(shortSince.stderr, /--since/);
  const isoSince = runTool([
    "sync", "--session", sessionFile, "--dry-run", "--since", "2026-12-18T10:00:01Z", "--json",
  ], { home });
  assert.equal(isoSince.status, 0, isoSince.stderr);
  assert.equal(JSON.parse(isoSince.stdout).exported, 2);
  assert.deepEqual(JSON.parse(isoSince.stdout).items.map((item) => item.runId), [
    "sess-time-turn-3", "sess-time-turn-4",
  ]);
});
