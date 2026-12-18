#!/usr/bin/env node
// Sync finished DeepSeek Harness session turns to Harness Eval traces.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const COLLECT_SCRIPT = path.join(TOOL_DIR, "collect-trace.py");
const PUSH_SCRIPT = path.join(TOOL_DIR, "push-trace.py");
const SOURCE = "deepseek-harness";
const SESSION_FILE = "session.v4.jsonl.zstd";
const DEFAULT_PROJECT = "default";
const MAX_TEXT = 240;
const MAX_STEP_NAME = 500;
const MAX_CONTEXT = 16000;
const MAX_CHILD_OUTPUT = 10 * 1024 * 1024;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const UNSENDABLE_CHARS = /[^\u0020-\u00ff]/;
const PROJECT_ID_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}._-]*$/u;

const URL_KEYS = ["url", "HARNESS_EVAL_URL", "harnessEvalUrl"];
const TOKEN_KEYS = ["token", "TRACE_INGEST_TOKEN", "traceIngestToken"];
const CF_ID_KEYS = ["cfAccessClientId", "CF_ACCESS_CLIENT_ID"];
const CF_SECRET_KEYS = ["cfAccessClientSecret", "CF_ACCESS_CLIENT_SECRET"];
const ORIGIN_KEYS = ["origin", "credentialOrigin"];

const COMMAND_FLAGS = {
  init: new Set(["url", "project", "projectId", "token", "clientId", "clientSecret", "config", "json"]),
  sync: new Set([
    "all", "session", "since", "project", "projectId", "case", "version", "outbox",
    "context", "local", "dryRun", "json", "config", "sessionsRoot",
  ]),
};

const USAGE = `用法：
  node tools/dsh-trace.mjs init [--url URL] [--project ID] [--token TOKEN]
    [--client-id ID] [--client-secret SECRET] [--config PATH] [--json]
  node tools/dsh-trace.mjs sync [--all | --session <id|path>] [--since TIME]
    [--project ID] [--case NAME] [--version NAME] [--outbox DIR] [--context FILE]
    [--local] [--dry-run] [--json] [--config PATH] [--sessions-root DIR]

环境变量（优先于配置文件）：
  HARNESS_EVAL_URL, TRACE_INGEST_TOKEN, PROJECT_ID,
  CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET
配置文件默认路径：~/.config/harness-eval/dsh-trace.json（目录 0700、文件 0600）
配置文件中的凭据绑定到 init 时的实验台 origin；切换地址后需重新 init
或通过环境变量显式提供凭据。未知参数或缺少参数值会直接报错退出。
`;

class UsageError extends Error {}

const REDACTION_SECRETS = new Set();

function registerSecrets(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const candidate of [value, value.trim()]) {
      if (candidate) REDACTION_SECRETS.add(candidate);
    }
  }
}

function redactSecrets(value) {
  let text = String(value ?? "");
  const secrets = [...REDACTION_SECRETS].sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    text = text.split(secret).join("[REDACTED]");
  }
  return text;
}

function redactValue(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = redactValue(item);
    return copy;
  }
  return value;
}

function homeDir() {
  return process.env.HOME || os.homedir();
}

function expandHome(value) {
  const text = String(value);
  if (text === "~") return homeDir();
  if (text.startsWith("~/")) return path.join(homeDir(), text.slice(2));
  return text;
}

function str(value) {
  return typeof value === "string" ? value.trim() : "";
}

function clip(value, maximum) {
  const text = String(value);
  if (text.length <= maximum) return text;
  let result = "";
  let used = 0;
  for (const character of text) {
    if (used + character.length > maximum) break;
    result += character;
    used += character.length;
  }
  return result;
}

function explicitText(value, label, maximum = MAX_TEXT) {
  const text = str(value);
  if (!text) throw new UsageError(`${label} 不能为空`);
  if (CONTROL_CHARS.test(text)) throw new UsageError(`${label} 不能包含换行或控制字符`);
  if (text.length > maximum) {
    throw new UsageError(`${label} 不能超过 ${maximum} 个字符（按服务端 JS 长度校验）`);
  }
  return text;
}

function explicitProjectId(value) {
  const text = explicitText(value, "项目 ID");
  if (!PROJECT_ID_PATTERN.test(text)) {
    throw new UsageError("项目 ID 只能包含字母、数字、点、下划线和连字符，且必须以字母、数字或下划线开头");
  }
  return text;
}

function validateCredentialValue(value, label) {
  if (CONTROL_CHARS.test(value)) {
    throw new UsageError(`${label} 包含换行或控制字符，请重新配置`);
  }
  if (UNSENDABLE_CHARS.test(value)) {
    throw new UsageError(`${label} 包含无法发送的字符，请重新配置`);
  }
}

function configPathFrom(override) {
  const raw = override || process.env.DSH_TRACE_CONFIG ||
    path.join(homeDir(), ".config", "harness-eval", "dsh-trace.json");
  return path.resolve(expandHome(raw));
}

function sessionsRootFrom(override) {
  if (override) return path.resolve(expandHome(override));
  const base = process.env.DSH_HOME ? expandHome(process.env.DSH_HOME) : path.join(homeDir(), ".dsh");
  return path.join(path.resolve(base), "sessions");
}

function configValue(config, keys) {
  for (const key of keys) {
    const value = config[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function originOf(raw) {
  const value = str(raw);
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function configOriginOf(config, explicitOrigin) {
  if (typeof explicitOrigin === "string" && explicitOrigin.trim()) {
    const origin = originOf(explicitOrigin);
    if (origin) return origin;
  }
  const stored = configValue(config, ORIGIN_KEYS);
  if (stored) {
    const origin = originOf(stored);
    if (origin) return origin;
  }
  const configUrl = configValue(config, URL_KEYS);
  return configUrl ? originOf(configUrl) : null;
}

function readConfig(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new UsageError(`无法读取配置文件 ${filePath}：${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new UsageError(`配置文件不是有效 JSON：${filePath}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new UsageError(`配置文件格式错误：${filePath}`);
  }
  return data;
}

function writeConfig(filePath, config) {
  const dir = path.dirname(filePath);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Existing directories may have broader permissions from an older run.
    fs.chmodSync(dir, 0o700);
  } catch (error) {
    throw new UsageError(`无法准备配置目录 ${dir}（需要 0700 权限）：${error.message}`);
  }
  const temporary = path.join(dir, `.dsh-trace.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  const body = JSON.stringify(config, null, 2) + "\n";
  let fd;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, body, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(temporary, { force: true }); } catch { /* ignore */ }
    throw new UsageError(`无法写入配置文件 ${filePath}：${error.message}`);
  }
}

function validateUrl(raw) {
  const value = str(raw);
  if (!value) {
    throw new UsageError("缺少实验台地址：请设置 HARNESS_EVAL_URL 或运行 dsh-trace init");
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new UsageError("HARNESS_EVAL_URL 不是有效 URL");
  }
  const loopback = parsed.protocol === "http:" &&
    ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
  if (!((parsed.protocol === "https:" || loopback) && parsed.hostname)) {
    throw new UsageError("HARNESS_EVAL_URL 必须是 HTTPS 源地址（本地测试允许 http://127.0.0.1）");
  }
  if (parsed.username || parsed.password || (parsed.pathname !== "" && parsed.pathname !== "/") ||
      parsed.search || parsed.hash) {
    throw new UsageError("HARNESS_EVAL_URL 只填写实验台源地址，不要包含路径、查询参数或账号密码");
  }
  return value;
}

function validateAccess(clientId, clientSecret) {
  const id = str(clientId);
  const secret = str(clientSecret);
  if (Boolean(id) !== Boolean(secret)) {
    throw new UsageError("Cloudflare Access 服务令牌需要同时设置 CF_ACCESS_CLIENT_ID 和 CF_ACCESS_CLIENT_SECRET");
  }
}

function resolveEffectiveConfig(fileConfig, projectOverride) {
  const env = process.env;
  const envUrl = str(env.HARNESS_EVAL_URL);
  const configUrl = configValue(fileConfig, URL_KEYS);
  const url = envUrl || configUrl;
  const urlOrigin = originOf(url);
  const configOrigin = configOriginOf(fileConfig);
  const envToken = str(env.TRACE_INGEST_TOKEN);
  const configToken = configValue(fileConfig, TOKEN_KEYS);
  const envCfClientId = str(env.CF_ACCESS_CLIENT_ID);
  const configCfClientId = configValue(fileConfig, CF_ID_KEYS);
  const envCfClientSecret = str(env.CF_ACCESS_CLIENT_SECRET);
  const configCfClientSecret = configValue(fileConfig, CF_SECRET_KEYS);
  const configHasCreds = Boolean(configToken || configCfClientId || configCfClientSecret);
  const credsBound = Boolean(configHasCreds && configOrigin && urlOrigin && configOrigin === urlOrigin);
  const originChanged = Boolean(configHasCreds && configOrigin && urlOrigin && configOrigin !== urlOrigin);
  const originUnbound = Boolean(configHasCreds && !configOrigin);
  const projectId = projectOverride !== undefined
    ? projectOverride
    : (str(env.PROJECT_ID) || configValue(fileConfig, ["projectId", "project", "PROJECT_ID"]));
  const token = envToken || (credsBound ? configToken : "");
  const cfAccessClientId = envCfClientId || (credsBound ? configCfClientId : "");
  const cfAccessClientSecret = envCfClientSecret || (credsBound ? configCfClientSecret : "");
  const missingExplicit = originChanged || originUnbound
    ? ((Boolean(configToken) && !envToken) ||
       (Boolean(configCfClientId || configCfClientSecret) && !(envCfClientId && envCfClientSecret)))
    : false;
  return {
    url,
    token,
    projectId,
    cfAccessClientId,
    cfAccessClientSecret,
    urlOrigin,
    configOrigin,
    configHasCreds,
    credsBound,
    originChanged,
    originUnbound,
    missingExplicit,
    configToken,
    configCfClientId,
    configCfClientSecret,
  };
}

function credentialOriginError(effective) {
  const binding = effective.configOrigin
    ? `配置文件中的凭据绑定于 ${effective.configOrigin}，当前实验台地址为 ${effective.urlOrigin || "（未配置）"}`
    : "配置文件中的凭据未绑定到当前实验台地址";
  return new UsageError(`${binding}。请重新运行 node tools/dsh-trace.mjs init，或通过环境变量 HARNESS_EVAL_URL、TRACE_INGEST_TOKEN、CF_ACCESS_CLIENT_ID、CF_ACCESS_CLIENT_SECRET 显式提供凭据`);
}

function promptRaw(question, hidden) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) {
      reject(new UsageError(`缺少配置值且当前不是交互终端：${question}`));
      return;
    }
    process.stdout.write(question);
    const wasRaw = Boolean(input.isRaw);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const chars = [];
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      input.removeListener("data", onData);
      input.setRawMode(wasRaw);
      input.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          finish(new UsageError("已取消"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          finish(null, chars.join(""));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (chars.length) {
            chars.pop();
            process.stdout.write("\b \b");
          }
        } else if (ch >= " ") {
          chars.push(ch);
          process.stdout.write(hidden ? "*" : ch);
        }
      }
    };
    input.on("data", onData);
  });
}

async function runInit(args) {
  if (args._.length > 0) throw new UsageError(`未知命令参数：${args._.join(" ")}`);
  const configPath = configPathFrom(args.config);
  const existing = readConfig(configPath);
  const env = process.env;
  const existingOrigin = configOriginOf(existing);
  registerSecrets(
    configValue(existing, TOKEN_KEYS),
    configValue(existing, CF_ID_KEYS),
    configValue(existing, CF_SECRET_KEYS),
    str(env.TRACE_INGEST_TOKEN),
    str(env.CF_ACCESS_CLIENT_ID),
    str(env.CF_ACCESS_CLIENT_SECRET),
    str(args.token),
    str(args.clientId),
    str(args.clientSecret),
  );
  let url = str(args.url) || str(env.HARNESS_EVAL_URL) || configValue(existing, URL_KEYS);
  let token = str(args.token);
  let projectId = str(args.project ?? args.projectId);
  let clientId = str(args.clientId);
  let clientSecret = str(args.clientSecret);

  if (process.stdin.isTTY && !url) {
    url = (await promptRaw("实验台地址 HARNESS_EVAL_URL: ", false)).trim();
  }
  if (!url) throw new UsageError("缺少 HARNESS_EVAL_URL：请通过环境变量、参数或交互输入提供");
  url = validateUrl(url);
  const origin = new URL(url).origin;
  const sameOrigin = Boolean(existingOrigin && existingOrigin === origin);

  token = token || str(env.TRACE_INGEST_TOKEN) || (sameOrigin ? configValue(existing, TOKEN_KEYS) : "");
  clientId = clientId || str(env.CF_ACCESS_CLIENT_ID) || (sameOrigin ? configValue(existing, CF_ID_KEYS) : "");
  clientSecret = clientSecret || str(env.CF_ACCESS_CLIENT_SECRET) ||
    (sameOrigin ? configValue(existing, CF_SECRET_KEYS) : "");
  projectId = projectId || str(env.PROJECT_ID) ||
    (sameOrigin ? configValue(existing, ["projectId", "project", "PROJECT_ID"]) : "");

  if (process.stdin.isTTY) {
    if (!projectId) projectId = (await promptRaw("项目 ID [default]: ", false)).trim() || DEFAULT_PROJECT;
    if (!token) token = (await promptRaw("项目接入密钥 TRACE_INGEST_TOKEN: ", true)).trim();
    if (!clientId && !clientSecret) {
      clientId = (await promptRaw("Cloudflare Access Client ID（可留空）: ", false)).trim();
      if (clientId) {
        clientSecret = (await promptRaw("Cloudflare Access Client Secret: ", true)).trim();
      }
    } else if (clientId && !clientSecret) {
      clientSecret = (await promptRaw("Cloudflare Access Client Secret: ", true)).trim();
    }
  }

  token = str(token);
  if (!token) throw new UsageError("缺少 TRACE_INGEST_TOKEN：请通过环境变量、参数或交互输入提供");
  projectId = explicitProjectId(str(projectId) || DEFAULT_PROJECT);
  clientId = str(clientId);
  clientSecret = str(clientSecret);
  registerSecrets(token, clientId, clientSecret);
  validateCredentialValue(token, "TRACE_INGEST_TOKEN");
  validateAccess(clientId, clientSecret);
  if (clientId) {
    validateCredentialValue(clientId, "CF_ACCESS_CLIENT_ID");
    validateCredentialValue(clientSecret, "CF_ACCESS_CLIENT_SECRET");
  }

  const saved = { url, origin, projectId, token };
  if (clientId) {
    saved.cfAccessClientId = clientId;
    saved.cfAccessClientSecret = clientSecret;
  }
  writeConfig(configPath, saved);

  if (args.json) {
    process.stdout.write(JSON.stringify({
      ok: true,
      configPath,
      projectId,
      url,
      origin,
      accessTokenConfigured: Boolean(clientId),
    }, null, 2) + "\n");
  } else {
    process.stdout.write(`配置已保存到 ${configPath}（目录 0700、文件 0600）\n`);
    process.stdout.write(`实验台：${url}\n`);
    process.stdout.write(`项目 ID：${projectId}\n`);
    process.stdout.write("项目接入密钥与 Access 服务令牌已保存，不在输出中显示。\n");
  }
}

const BOOLEAN_FLAGS = new Set(["all", "local", "dry-run", "json", "help"]);

function parseArgs(argv) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
      continue;
    }
    if (arg === "--") {
      result._.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      let key = arg.slice(2);
      let value;
      const equals = key.indexOf("=");
      if (equals >= 0) {
        value = key.slice(equals + 1);
        key = key.slice(0, equals);
      }
      if (!key) throw new UsageError("无效参数 --");
      const camel = key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      if (BOOLEAN_FLAGS.has(key)) {
        if (value !== undefined) throw new UsageError(`参数 --${key} 不需要值`);
        result[camel] = true;
        continue;
      }
      if (value === undefined) {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith("-")) {
          throw new UsageError(`参数 --${key} 缺少值`);
        }
        value = next;
        index += 1;
      }
      result[camel] = value;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) throw new UsageError(`未知参数 ${arg}`);
    result._.push(arg);
  }
  return result;
}

function validateCommandArgs(command, args) {
  const allowed = COMMAND_FLAGS[command];
  if (!allowed) throw new UsageError(`未知子命令：${command}（可用：init、sync）`);
  for (const key of Object.keys(args)) {
    if (key === "_" || key === "help") continue;
    if (!allowed.has(key)) {
      const flag = key.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
      throw new UsageError(`未知参数 --${flag}`);
    }
  }
}

function eventTime(event) {
  const raw = event.time ?? event.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function modelFromEvent(event) {
  if (event.type === "model/selection") return str(event.data?.model) || str(event.model);
  if (event.type === "request/header") {
    const header = event.data?.header;
    if (header && typeof header === "object") {
      return str(header.config?.model) || str(header.model) || str(header.modelId);
    }
  }
  if (event.type === "request/context") return str(event.data?.model);
  return "";
}

function eventTurnNumber(event) {
  const raw = event?.data?.turn ?? event?.turn;
  if (Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const value = Number(raw.trim());
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  return null;
}

function reasonKindFromEvent(event) {
  const data = event.data && typeof event.data === "object" ? event.data : {};
  return str(data.reason?.kind) || str(data.reason) ||
    str(event.reason?.kind) || str(event.reason) || "";
}

function decompressSession(filePath) {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error("当前 Node.js 不支持 zstd，请使用 Node.js 24 或更新版本");
  }
  let buffer;
  try {
    buffer = zlib.zstdDecompressSync(fs.readFileSync(filePath));
  } catch (error) {
    throw new Error(`无法解压会话文件 ${filePath}：${error.message}`);
  }
  const lines = buffer.toString("utf8").split(/\r?\n/);
  const events = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      // Never include the raw line in the error: a damaged log may contain private text.
      throw new Error(`会话文件第 ${index + 1} 行不是有效 JSON：${filePath}`);
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw new Error(`会话文件第 ${index + 1} 行不是有效事件对象：${filePath}`);
    }
    events.push(event);
  }
  return events;
}

function parseSession(filePath) {
  const events = decompressSession(filePath);
  let eventSessionId = "";
  let selectionModel = "";
  let pendingHeaderModel = "";
  const preStartHeaders = new Map();
  const preStartSelections = new Map();
  const pendingEventsByTurn = new Map();
  const turnsByNumber = new Map();
  const activeTurns = new Set();
  const turnOrder = [];
  let sequentialTurn = 0;

  for (const event of events) {
    const type = event.type;
    if (type === "session") {
      const id = str(event.id) || str(event.data?.id);
      if (id) eventSessionId = id;
      continue;
    }
    if (type === "session/title") continue;

    if (type === "turn/start") {
      sequentialTurn += 1;
      const explicitTurn = eventTurnNumber(event);
      const turnNumber = explicitTurn !== null ? explicitTurn : sequentialTurn;
      if (turnsByNumber.has(turnNumber)) {
        throw new Error(`会话包含重复的 turn/start：turn ${turnNumber}`);
      }
      const turn = {
        turn: turnNumber,
        events: [event, ...(pendingEventsByTurn.get(turnNumber) || [])],
        ended: false,
        reasonKind: null,
        headerModel: preStartHeaders.get(turnNumber) || "",
        selectionModel: preStartSelections.get(turnNumber) || "",
        inheritedModel: selectionModel,
      };
      preStartHeaders.delete(turnNumber);
      preStartSelections.delete(turnNumber);
      pendingEventsByTurn.delete(turnNumber);
      if (!turn.headerModel) turn.headerModel = pendingHeaderModel;
      pendingHeaderModel = "";
      turnsByNumber.set(turnNumber, turn);
      activeTurns.add(turn);
      turnOrder.push(turn);
      continue;
    }

    if (type === "turn/end") {
      const explicitTurn = eventTurnNumber(event);
      let target = null;
      if (explicitTurn !== null) {
        const candidate = turnsByNumber.get(explicitTurn);
        if (candidate && !candidate.ended) target = candidate;
      } else if (activeTurns.size === 1) {
        target = activeTurns.values().next().value;
      }
      if (!target) continue;
      target.ended = true;
      target.reasonKind = reasonKindFromEvent(event);
      target.events.push(event);
      activeTurns.delete(target);
      continue;
    }

    if (type === "request/header") {
      const model = modelFromEvent(event);
      if (!model) continue;
      const explicitTurn = eventTurnNumber(event);
      if (explicitTurn !== null) {
        const turn = turnsByNumber.get(explicitTurn);
        if (turn && !turn.ended) {
          turn.headerModel = model;
          turn.events.push(event);
        } else if (!turn) {
          preStartHeaders.set(explicitTurn, model);
        }
        continue;
      }
      if (activeTurns.size === 1) {
        const turn = activeTurns.values().next().value;
        turn.headerModel = model;
        turn.events.push(event);
      } else if (activeTurns.size === 0) {
        pendingHeaderModel = model;
      }
      continue;
    }

    if (type === "model/selection") {
      const model = modelFromEvent(event);
      if (!model) continue;
      const explicitTurn = eventTurnNumber(event);
      if (explicitTurn !== null) {
        const turn = turnsByNumber.get(explicitTurn);
        if (turn && !turn.ended) {
          turn.selectionModel = model;
          turn.events.push(event);
        } else if (!turn) {
          preStartSelections.set(explicitTurn, model);
        }
        continue;
      }
      selectionModel = model;
      if (activeTurns.size === 1) {
        const turn = activeTurns.values().next().value;
        turn.selectionModel = model;
        turn.events.push(event);
      }
      continue;
    }

    const explicitTurn = eventTurnNumber(event);
    if (explicitTurn !== null) {
      const turn = turnsByNumber.get(explicitTurn);
      if (turn && !turn.ended) turn.events.push(event);
      else if (!turn) {
        if (!pendingEventsByTurn.has(explicitTurn)) pendingEventsByTurn.set(explicitTurn, []);
        pendingEventsByTurn.get(explicitTurn).push(event);
      }
      continue;
    }
    // Events without any turn marker are only safe to attach to a single active turn.
    if (activeTurns.size === 1) {
      activeTurns.values().next().value.events.push(event);
    }
  }

  const directoryId = path.basename(path.dirname(path.resolve(filePath)));
  const sessionId = eventSessionId || directoryId || "session";
  const turns = turnOrder.filter((turn) => turn.ended).map((turn) => {
    let endTime = null;
    for (const event of turn.events) {
      const tm = eventTime(event);
      if (tm !== null) endTime = tm;
    }
    return { ...turn, endTime };
  });
  return {
    sessionId,
    model: selectionModel,
    turns,
  };
}

function mapState(kind) {
  const value = String(kind || "").toLowerCase();
  if (/^(completed?|success(ful)?|ok|done)$/.test(value)) return "completed";
  if (/interrupt|cancel|abort|stop/.test(value)) return "interrupted";
  return "failed";
}

function cleanTitle(value) {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function exportTurn(session, turn, options) {
  const steps = [];
  const calls = [];
  const results = new Map();
  let tokens = undefined;
  let tokensSeen = false;

  for (const event of turn.events) {
    if (event.type === "tool/call") {
      const data = event.data && typeof event.data === "object" ? event.data : {};
      const callId = str(data.callId) || str(event.callId);
      const rawName = str(data.name) || str(event.name) || "unknown";
      const step = { stage: "Tool", name: clip(rawName, MAX_STEP_NAME), status: "ok" };
      calls.push({ callId, step });
      steps.push(step);
    } else if (event.type === "tool/result") {
      const data = event.data && typeof event.data === "object" ? event.data : {};
      const message = data.message && typeof data.message === "object" ? data.message : {};
      const callId = str(message.toolCallId) || str(data.toolCallId) || str(event.toolCallId);
      const isError = message.isError === true || data.isError === true || event.isError === true;
      if (callId) {
        if (!results.has(callId)) results.set(callId, []);
        results.get(callId).push(isError);
      }
    } else if (event.type === "assistant/message") {
      const total = event.data?.usage?.totalTokens;
      if (Number.isSafeInteger(total) && total >= 0) {
        tokensSeen = true;
        tokens = (tokens ?? 0) + total;
      }
    }
  }

  for (const call of calls) {
    const queue = call.callId ? results.get(call.callId) : undefined;
    if (!queue || queue.length === 0) call.step.status = "error";
    else call.step.status = queue.shift() ? "error" : "ok";
  }

  if (tokensSeen && !Number.isSafeInteger(tokens)) {
    throw new Error("Token 总数超出安全整数范围");
  }

  let firstTime = null;
  let lastTime = null;
  for (const event of turn.events) {
    const tm = eventTime(event);
    if (tm === null) continue;
    if (firstTime === null) firstTime = tm;
    lastTime = tm;
  }
  const durationMs = firstTime !== null && lastTime !== null
    ? Math.max(0, Math.round(lastTime - firstTime))
    : undefined;
  if (durationMs !== undefined && !Number.isSafeInteger(durationMs)) {
    throw new Error("耗时超出安全整数范围");
  }

  const caseId = options.caseOverride
    ? options.caseOverride
    : clip(str(session.sessionId) || "session", MAX_TEXT);
  const rawVersion = options.versionOverride || str(turn.headerModel) ||
    str(turn.selectionModel) || str(turn.inheritedModel) || "unknown";
  const version = clip(rawVersion, MAX_TEXT);
  const runId = `${session.sessionId}-turn-${turn.turn}`;
  if (runId.length > MAX_TEXT) {
    throw new Error(`runId 超过 ${MAX_TEXT} 个字符：会话 ID 过长`);
  }
  const state = mapState(turn.reasonKind);
  const title = clip(cleanTitle(`DeepSeek Harness · ${caseId} · turn ${turn.turn}`), MAX_TEXT);

  const run = {
    schema: "agent-run/v1",
    source: SOURCE,
    runId,
    state,
    steps,
  };
  if (tokensSeen) run.tokens = tokens;
  if (durationMs !== undefined) run.durationMs = durationMs;

  return {
    run,
    sessionId: session.sessionId,
    turn: turn.turn,
    state,
    caseId,
    version,
    title,
    tokens,
    durationMs,
    endTime: lastTime,
  };
}

function findSessionFiles(root) {
  const files = [];
  let workspaceEntries;
  try {
    workspaceEntries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return files;
    throw new UsageError(`无法读取会话目录 ${root}：${error.message}`);
  }
  for (const workspace of workspaceEntries) {
    if (!workspace.isDirectory()) continue;
    const workspacePath = path.join(root, workspace.name);
    // Support both <root>/<workspace>/<session>/session.v4.jsonl.zstd and
    // a flattened <root>/<session>/session.v4.jsonl.zstd layout.
    const directFile = path.join(workspacePath, SESSION_FILE);
    try {
      if (fs.statSync(directFile).isFile()) {
        files.push(directFile);
        continue;
      }
    } catch {
      // Fall through to nested session directories.
    }
    let sessions;
    try {
      sessions = fs.readdirSync(workspacePath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const file = path.join(workspacePath, session.name, SESSION_FILE);
      try {
        if (fs.statSync(file).isFile()) files.push(file);
      } catch {
        // Skip directories without a v4 session file.
      }
    }
  }
  return files.sort();
}

function resolveSessionArg(value, root) {
  const raw = String(value);
  const expanded = expandHome(raw);
  const looksLikePath = raw.includes("/") || raw.includes("\\") || raw.startsWith(".") || raw.startsWith("~");
  if (looksLikePath || fs.existsSync(expanded)) {
    const absolute = path.resolve(expanded);
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw new UsageError(`找不到会话路径：${raw}`);
    }
    if (stat.isDirectory()) {
      const file = path.join(absolute, SESSION_FILE);
      if (!fs.existsSync(file)) throw new UsageError(`目录中没有 ${SESSION_FILE}：${raw}`);
      return file;
    }
    if (stat.isFile()) return absolute;
  }
  const files = findSessionFiles(root);
  const matches = files.filter((file) => path.basename(path.dirname(file)) === raw);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new UsageError(`找到多个同 ID 的会话，请改用会话路径：${raw}`);
  throw new UsageError(`找不到会话：${raw}（会话目录：${root}）`);
}

function parseSince(raw) {
  if (raw === undefined) return null;
  const value = String(raw).trim();
  if (!value) throw new UsageError("--since 不能为空");
  if (/^\d{10,16}$/.test(value)) return Number(value);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`无效的 --since 时间：${raw}`);
  return parsed;
}

function validateContextFile(filePath) {
  let raw;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("不是普通文件");
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new UsageError(`无法读取 --context 文件 ${filePath}：${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new UsageError(`--context 文件不是有效 JSON：${filePath}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new UsageError(`--context 文件必须是 JSON 对象：${filePath}`);
  }
  for (const field of ["inputSummary", "outputSummary"]) {
    if (!Object.hasOwn(data, field)) continue;
    const value = data[field];
    if (typeof value !== "string" || !value.trim()) {
      throw new UsageError(`--context 的 ${field} 必须是非空字符串`);
    }
    if (value.length > MAX_CONTEXT) {
      throw new UsageError(`--context 的 ${field} 不能超过 ${MAX_CONTEXT} 个字符（按服务端 JS 长度校验）`);
    }
  }
  return data;
}

function makeItem(exported, status, extras = {}) {
  const item = {
    sessionId: exported.sessionId,
    turn: exported.turn,
    runId: exported.run.runId,
    state: exported.state,
    caseId: exported.caseId,
    version: exported.version,
    title: exported.title,
    steps: exported.run.steps,
    status,
  };
  if (exported.tokens !== undefined) item.tokens = exported.tokens;
  if (exported.durationMs !== undefined) item.durationMs = exported.durationMs;
  if (extras.file) item.file = extras.file;
  if (extras.receipt) item.receipt = redactValue(extras.receipt);
  if (extras.error) item.error = redactSecrets(extras.error);
  return item;
}

function childError(result, fallback) {
  if (result.error) return redactSecrets(result.error.message);
  const stderr = (result.stderr || "").trim();
  if (stderr) return redactSecrets(stderr);
  const stdout = (result.stdout || "").trim();
  if (stdout) return redactSecrets(stdout);
  return redactSecrets(`${fallback}（退出码 ${result.status}）`);
}

function runSync(args) {
  if (args._.length > 0) throw new UsageError(`未知命令参数：${args._.join(" ")}`);
  if (args.all && args.session !== undefined) {
    throw new UsageError("--all 与 --session 不能同时使用");
  }
  if (args.config !== undefined && !str(args.config)) throw new UsageError("--config 不能为空");
  const configPath = configPathFrom(args.config);
  const fileConfig = readConfig(configPath);
  const projectOverride = args.project ?? args.projectId;
  const effective = resolveEffectiveConfig(fileConfig, projectOverride);
  registerSecrets(
    effective.token,
    effective.cfAccessClientId,
    effective.cfAccessClientSecret,
    effective.configToken,
    effective.configCfClientId,
    effective.configCfClientSecret,
    str(process.env.TRACE_INGEST_TOKEN),
    str(process.env.CF_ACCESS_CLIENT_ID),
    str(process.env.CF_ACCESS_CLIENT_SECRET),
  );
  const projectId = explicitProjectId(effective.projectId || DEFAULT_PROJECT);
  const local = Boolean(args.local);
  const dryRun = Boolean(args.dryRun);
  const json = Boolean(args.json);
  const since = parseSince(args.since);
  const caseOverride = args.case !== undefined ? explicitText(args.case, "caseId") : undefined;
  const versionOverride = args.version !== undefined ? explicitText(args.version, "version") : undefined;
  if (args.context !== undefined && !str(args.context)) throw new UsageError("--context 不能为空");
  const contextFile = args.context !== undefined
    ? path.resolve(expandHome(str(args.context)))
    : undefined;
  if (contextFile) validateContextFile(contextFile);
  if (args.sessionsRoot !== undefined && !str(args.sessionsRoot)) {
    throw new UsageError("--sessions-root 不能为空");
  }
  if (args.outbox !== undefined && !str(args.outbox)) throw new UsageError("--outbox 不能为空");
  const outbox = path.resolve(expandHome(str(args.outbox) || path.join(homeDir(), "HarnessEvalInbox", projectId)));
  const root = sessionsRootFrom(args.sessionsRoot);

  let url;
  let token;
  if (!local && !dryRun) {
    url = validateUrl(effective.url);
    if (effective.missingExplicit) throw credentialOriginError(effective);
    token = str(effective.token);
    if (!token) {
      if (effective.configHasCreds && (effective.originChanged || effective.originUnbound)) {
        throw credentialOriginError(effective);
      }
      throw new UsageError("缺少项目接入密钥：请设置 TRACE_INGEST_TOKEN 或运行 node tools/dsh-trace.mjs init");
    }
    validateCredentialValue(token, "TRACE_INGEST_TOKEN");
    validateAccess(effective.cfAccessClientId, effective.cfAccessClientSecret);
    if (effective.cfAccessClientId) {
      validateCredentialValue(effective.cfAccessClientId, "CF_ACCESS_CLIENT_ID");
      validateCredentialValue(effective.cfAccessClientSecret, "CF_ACCESS_CLIENT_SECRET");
    }
  }

  let files;
  if (args.session !== undefined) {
    files = [resolveSessionArg(args.session, root)];
  } else {
    files = findSessionFiles(root);
  }

  const items = [];
  let exportedCount = 0;
  let failed = 0;
  let skipped = 0;

  for (const file of files) {
    let session;
    try {
      session = parseSession(file);
    } catch (error) {
      failed += 1;
      const item = {
        sessionId: path.basename(path.dirname(path.resolve(file))),
        status: "failed",
        error: redactSecrets(error.message),
      };
      items.push(item);
      if (!json) process.stderr.write(`[失败] ${item.sessionId}：${item.error}\n`);
      continue;
    }
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* ignore */ }

    for (const turn of session.turns) {
      const endTime = turn.endTime ?? mtimeMs;
      if (since !== null && endTime < since) {
        skipped += 1;
        continue;
      }
      let exported;
      try {
        exported = exportTurn(session, turn, { caseOverride, versionOverride });
      } catch (error) {
        failed += 1;
        const message = redactSecrets(error.message);
        const item = {
          sessionId: session.sessionId,
          turn: turn.turn,
          runId: `${session.sessionId}-turn-${turn.turn}`,
          status: "failed",
          error: message,
        };
        items.push(item);
        if (!json) process.stderr.write(`[失败] ${item.runId}：${message}\n`);
        continue;
      }

      if (dryRun) {
        exportedCount += 1;
        const item = makeItem(exported, "planned");
        items.push(item);
        if (!json) {
          const stats = [
            exported.tokens !== undefined ? `tokens=${exported.tokens}` : "tokens=未知",
            exported.durationMs !== undefined ? `durationMs=${exported.durationMs}` : "durationMs=未知",
          ].join(" ");
          process.stdout.write(`[预演] ${exported.run.runId} ${exported.state} ${stats}\n`);
        }
        continue;
      }

      const collectArgs = [
        COLLECT_SCRIPT, "generic", "-",
        "--project", projectId,
        "--case", exported.caseId,
        "--version", exported.version,
        "--title", exported.title,
        "--outbox", outbox,
      ];
      if (contextFile) collectArgs.push("--context", contextFile);
      const collectResult = spawnSync(process.env.PYTHON || "python3", collectArgs, {
        input: JSON.stringify(exported.run),
        encoding: "utf8",
        maxBuffer: MAX_CHILD_OUTPUT,
      });
      if (collectResult.error || collectResult.status !== 0) {
        const message = childError(collectResult, "collect-trace.py 失败");
        failed += 1;
        const item = makeItem(exported, "failed", { error: message });
        items.push(item);
        if (!json) process.stderr.write(`[失败] ${exported.run.runId}：${message}\n`);
        continue;
      }
      const traceFile = (collectResult.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop();
      if (!traceFile) {
        const message = "collect-trace.py 未返回输出文件路径";
        failed += 1;
        const item = makeItem(exported, "failed", { error: message });
        items.push(item);
        if (!json) process.stderr.write(`[失败] ${exported.run.runId}：${message}\n`);
        continue;
      }

      if (local) {
        exportedCount += 1;
        const item = makeItem(exported, "generated", { file: traceFile });
        items.push(item);
        if (!json) {
          process.stdout.write(`[本地] ${exported.run.runId} ${exported.state} -> ${traceFile}\n`);
        }
        continue;
      }

      const pushEnv = { ...process.env, TRACE_INGEST_TOKEN: token };
      if (effective.cfAccessClientId) {
        pushEnv.CF_ACCESS_CLIENT_ID = effective.cfAccessClientId;
        pushEnv.CF_ACCESS_CLIENT_SECRET = effective.cfAccessClientSecret;
      } else {
        delete pushEnv.CF_ACCESS_CLIENT_ID;
        delete pushEnv.CF_ACCESS_CLIENT_SECRET;
      }
      const pushResult = spawnSync(process.env.PYTHON || "python3", [PUSH_SCRIPT, traceFile, "--url", url], {
        env: pushEnv,
        encoding: "utf8",
        maxBuffer: MAX_CHILD_OUTPUT,
      });
      if (pushResult.error || pushResult.status !== 0) {
        const message = childError(pushResult, "push-trace.py 失败");
        failed += 1;
        const item = makeItem(exported, "failed", { file: traceFile, error: message });
        items.push(item);
        if (!json) process.stderr.write(`[失败] ${exported.run.runId}：${message}（已保留 ${traceFile}）\n`);
        continue;
      }
      let receipt = null;
      try {
        const lines = (pushResult.stdout || "").trim().split(/\r?\n/).filter(Boolean);
        if (lines.length) receipt = JSON.parse(lines[lines.length - 1]);
      } catch {
        receipt = null;
      }
      const status = receipt?.status === "duplicate" ? "duplicate" : "created";
      exportedCount += 1;
      const item = makeItem(exported, status, { file: traceFile, receipt });
      items.push(item);
      if (!json) {
        const label = status === "duplicate" ? "已存在" : "已上报";
        process.stdout.write(`[${label}] ${exported.run.runId} ${exported.state} -> ${traceFile}\n`);
      }
    }
  }

  const summary = {
    ok: failed === 0,
    dryRun,
    local,
    project: projectId,
    outbox,
    sessions: files.length,
    exported: exportedCount,
    failed,
    skipped,
    items,
  };
  if (json) process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  else {
    const title = dryRun ? "预演完成" : "同步完成";
    process.stdout.write(`${title}：会话 ${files.length}，成功 ${exportedCount}，失败 ${failed}，跳过 ${skipped}\n`);
  }
  if (failed > 0) process.exitCode = 1;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`dsh-trace: ${redactSecrets(error.message)}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (args._.length === 0) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  const command = args._[0];
  const rest = { ...args, _: args._.slice(1) };
  try {
    validateCommandArgs(command, rest);
    if (command === "init") await runInit(rest);
    else if (command === "sync") runSync(rest);
  } catch (error) {
    process.stderr.write(`dsh-trace: ${redactSecrets(error.message)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}

await main();
