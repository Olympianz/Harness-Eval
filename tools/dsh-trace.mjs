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
const NUL_CHAR = /\u0000/;
const UNSENDABLE_CHARS = /[^\u0020-\u00ff]/;
const PROJECT_ID_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}._-]*$/u;
const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;
const PUSH_FAILURE_PREFIX = "上报失败，本地文件保留。";
const FIXED_PUSH_ERRORS = new Set([
  "服务端回执无效",
  "连接超时（已重试 4 次）",
  "无法连接实验台（已重试 4 次）",
  "连接中断（已重试 4 次）",
  "本地文件读写失败",
]);
const FIXED_HTTP_DETAILS = new Map([
  [301, "请求被重定向，检查 Access 服务令牌及项目密钥"],
  [302, "请求被重定向，检查 Access 服务令牌及项目密钥"],
  [303, "请求被重定向，检查 Access 服务令牌及项目密钥"],
  [307, "请求被重定向，检查 Access 服务令牌及项目密钥"],
  [308, "请求被重定向，检查 Access 服务令牌及项目密钥"],
  [400, "请求被拒绝，请检查 Trace 字段"],
  [401, "项目接入密钥或 Access 服务令牌无效"],
  [403, "无权访问目标项目，请检查 Access 服务令牌及项目配置"],
  [404, "目标项目不存在或接口不可用"],
  [409, "相同来源和运行 ID 已存在，内容不一致"],
  [413, "单条 Trace 超过 5 MiB 或工作区容量受限"],
  [429, "请求过于频繁，请稍后重试"],
  [500, "服务端内部错误"],
  [502, "网关错误，服务暂不可用"],
  [503, "服务或数据库暂不可用"],
  [504, "网关超时，服务暂不可用"],
]);

const URL_KEYS = ["url", "HARNESS_EVAL_URL", "harnessEvalUrl"];
const TOKEN_KEYS = ["token", "TRACE_INGEST_TOKEN", "traceIngestToken"];
const CF_ID_KEYS = ["cfAccessClientId", "CF_ACCESS_CLIENT_ID"];
const CF_SECRET_KEYS = ["cfAccessClientSecret", "CF_ACCESS_CLIENT_SECRET"];
const ORIGIN_KEYS = ["origin", "credentialOrigin"];

const COMMAND_OPTIONS = {
  init: {
    boolean: new Set(["json"]),
    value: new Set(["url", "project", "config"]),
  },
  sync: {
    boolean: new Set(["all", "local", "dry-run", "json"]),
    value: new Set([
      "session", "since", "project", "case", "version", "outbox",
      "context", "config", "sessions-root",
    ]),
  },
};

const USAGE = `用法：
  node tools/dsh-trace.mjs init [--url URL] [--project ID] [--config PATH] [--json]
  node tools/dsh-trace.mjs sync [--all | --session <id|path>] [--since TIME]
    [--project ID] [--case NAME] [--version NAME] [--outbox DIR] [--context FILE]
    [--local] [--dry-run] [--json] [--config PATH] [--sessions-root DIR]

环境变量（优先于配置文件）：
  HARNESS_EVAL_URL, TRACE_INGEST_TOKEN, PROJECT_ID,
  CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET
密钥只能通过环境变量或交互终端的隐藏输入提供，不接受命令行明文密钥参数。
配置文件默认路径：~/.config/harness-eval/dsh-trace.json（目录 0700、文件 0600）
配置文件中的凭据绑定到 init 时的实验台 origin；切换地址后需重新 init
或通过环境变量显式提供凭据。只接受上面列出的精确选项名；未知、重复、
变体、空值、缺少参数值或给布尔参数赋值都会直接报错退出。
`;

class UsageError extends Error {}

const REDACTION_SECRETS = new Set();
let redactionVariantsCache = null;
let redactionCacheKey = "";

function registerSecrets(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const candidate of [value, value.trim()]) {
      if (candidate) REDACTION_SECRETS.add(candidate);
    }
  }
  redactionVariantsCache = null;
}

function jsonEscapedContent(text, asciiOnly) {
  let encoded = JSON.stringify(text).slice(1, -1);
  if (asciiOnly) {
    encoded = encoded.replace(/[\u007f-\uffff]/g, (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }
  return encoded;
}

function unicodeEscapedContent(text, upper) {
  let output = "";
  for (const character of text) {
    const codepoint = character.codePointAt(0);
    if (codepoint <= 0xffff) {
      const hex = codepoint.toString(16).padStart(4, "0");
      output += `\\u${upper ? hex.toUpperCase() : hex}`;
    } else {
      const shifted = codepoint - 0x10000;
      const high = (0xd800 + (shifted >> 10)).toString(16).padStart(4, "0");
      const low = (0xdc00 + (shifted & 0x3ff)).toString(16).padStart(4, "0");
      output += upper ? `\\u${high.toUpperCase()}\\u${low.toUpperCase()}`
        : `\\u${high}\\u${low}`;
    }
  }
  return output;
}

function htmlEscapedContent(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function redactionVariants() {
  const key = JSON.stringify([...REDACTION_SECRETS].sort());
  if (redactionVariantsCache && redactionCacheKey === key) return redactionVariantsCache;
  const variants = new Set();
  for (const secret of REDACTION_SECRETS) {
    const seeds = new Set();
    for (const rawSeed of new Set([secret, secret.trim()])) {
      if (!rawSeed) continue;
      seeds.add(rawSeed);
      seeds.add(unicodeEscapedContent(rawSeed, false));
      seeds.add(unicodeEscapedContent(rawSeed, true));
      seeds.add(htmlEscapedContent(rawSeed));
      if (rawSeed.includes("/")) seeds.add(rawSeed.replaceAll("/", "\\/"));
    }
    for (const seed of seeds) {
      if (!seed) continue;
      variants.add(seed);
      let level = new Set([seed]);
      for (let depth = 0; depth < 6; depth += 1) {
        const next = new Set();
        for (const value of level) {
          for (const asciiOnly of [false, true]) {
            const escaped = jsonEscapedContent(value, asciiOnly);
            if (escaped && escaped !== value && !variants.has(escaped)) next.add(escaped);
          }
        }
        if (next.size === 0) break;
        for (const item of next) variants.add(item);
        level = next;
      }
    }
  }
  redactionVariantsCache = [...variants].sort((left, right) => right.length - left.length);
  redactionCacheKey = key;
  return redactionVariantsCache;
}

function redactSecrets(value) {
  let text = String(value ?? "");
  for (const variant of redactionVariants()) {
    if (!variant) continue;
    text = text.split(variant).join("[REDACTED]");
  }
  return text;
}

function redactValue(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    const copy = {};
    for (const [key, item] of Object.entries(value)) {
      copy[redactSecrets(key)] = redactValue(item);
    }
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

function hasUnpairedSurrogate(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function explicitText(value, label, maximum = MAX_TEXT) {
  const text = str(value);
  if (!text) throw new UsageError(`${label} 不能为空`);
  if (CONTROL_CHARS.test(text)) throw new UsageError(`${label} 不能包含换行或控制字符`);
  if (hasUnpairedSurrogate(text)) throw new UsageError(`${label} 包含无效的 Unicode 字符`);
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
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!parsed.hostname || !parsed.origin || parsed.origin === "null") return null;
  return parsed.origin;
}

function storedOriginOf(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  const origin = originOf(value);
  // A stored credential origin must be exactly scheme://host[:port]; malformed
  // values are reported as corruption instead of being repaired heuristically.
  return origin === value ? origin : null;
}

function configOriginState(config) {
  for (const key of ORIGIN_KEYS) {
    if (!Object.hasOwn(config, key)) continue;
    const origin = storedOriginOf(config[key]);
    return origin
      ? { present: true, corrupt: false, origin }
      : { present: true, corrupt: true, origin: null };
  }
  // Legacy configs without an explicit origin derive it from the stored URL.
  const configUrl = configValue(config, URL_KEYS);
  const origin = configUrl ? originOf(configUrl) : null;
  return { present: false, corrupt: false, origin };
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

function configDirectoryIsDedicated(dir) {
  const defaultDir = path.join(homeDir(), ".config", "harness-eval");
  return path.resolve(dir) === path.resolve(defaultDir);
}

function prepareConfigDirectory(dir) {
  const resolved = path.resolve(dir);
  let existing = null;
  try {
    existing = fs.statSync(resolved);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    if (!existing.isDirectory()) throw new Error("配置路径的父级不是目录");
    // Only the tool's own default directory is tightened in place; custom or
    // shared directories must keep their existing permissions.
    if (configDirectoryIsDedicated(resolved)) fs.chmodSync(resolved, 0o700);
    return;
  }
  const missing = [];
  let current = resolved;
  for (;;) {
    try {
      const stat = fs.statSync(current);
      if (!stat.isDirectory()) throw new Error("配置路径的父级不是目录");
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      missing.unshift(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  for (let index = 0; index < missing.length; index += 1) {
    const isLeaf = index === missing.length - 1;
    fs.mkdirSync(missing[index], { mode: isLeaf ? 0o700 : 0o777 });
  }
  // The leaf directory was created by this tool specifically for config files.
  fs.chmodSync(resolved, 0o700);
}

function writeConfig(filePath, config) {
  const dir = path.dirname(filePath);
  try {
    prepareConfigDirectory(dir);
  } catch (error) {
    throw new UsageError(`无法准备配置目录 ${dir}：${error.message}`);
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
  const originState = configOriginState(fileConfig);
  const configOrigin = originState.origin;
  const envToken = str(env.TRACE_INGEST_TOKEN);
  const configToken = configValue(fileConfig, TOKEN_KEYS);
  const envCfClientId = str(env.CF_ACCESS_CLIENT_ID);
  const configCfClientId = configValue(fileConfig, CF_ID_KEYS);
  const envCfClientSecret = str(env.CF_ACCESS_CLIENT_SECRET);
  const configCfClientSecret = configValue(fileConfig, CF_SECRET_KEYS);
  const configHasCreds = Boolean(configToken || configCfClientId || configCfClientSecret);
  const configOriginCorrupt = Boolean(configHasCreds && originState.corrupt);
  const credsBound = Boolean(configHasCreds && !originState.corrupt && configOrigin && urlOrigin &&
    configOrigin === urlOrigin);
  const originChanged = Boolean(configHasCreds && !originState.corrupt && configOrigin && urlOrigin &&
    configOrigin !== urlOrigin);
  const originUnbound = Boolean(configHasCreds && !originState.corrupt && !configOrigin);
  const projectId = projectOverride !== undefined
    ? projectOverride
    : (str(env.PROJECT_ID) || configValue(fileConfig, ["projectId", "project", "PROJECT_ID"]));
  const token = envToken || (credsBound ? configToken : "");
  const cfAccessClientId = envCfClientId || (credsBound ? configCfClientId : "");
  const cfAccessClientSecret = envCfClientSecret || (credsBound ? configCfClientSecret : "");
  const missingExplicit = configOriginCorrupt ||
    ((originChanged || originUnbound)
      ? ((Boolean(configToken) && !envToken) ||
         (Boolean(configCfClientId || configCfClientSecret) && !(envCfClientId && envCfClientSecret)))
      : false);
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
    configOriginCorrupt,
    originChanged,
    originUnbound,
    missingExplicit,
    configToken,
    configCfClientId,
    configCfClientSecret,
  };
}

function credentialOriginError(effective) {
  if (effective.configOriginCorrupt) {
    return new UsageError("配置文件中的 origin 已损坏，无法验证凭据绑定，不会回退使用旧凭据。请重新运行 node tools/dsh-trace.mjs init");
  }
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
  if (args.config !== undefined && !str(args.config)) throw new UsageError("--config 不能为空");
  const configPath = configPathFrom(args.config);
  const existing = readConfig(configPath);
  const env = process.env;
  const existingOriginState = configOriginState(existing);
  const existingOrigin = existingOriginState.corrupt ? null : existingOriginState.origin;
  registerSecrets(
    configValue(existing, TOKEN_KEYS),
    configValue(existing, CF_ID_KEYS),
    configValue(existing, CF_SECRET_KEYS),
    str(env.TRACE_INGEST_TOKEN),
    str(env.CF_ACCESS_CLIENT_ID),
    str(env.CF_ACCESS_CLIENT_SECRET),
  );
  let url = str(args.url) || str(env.HARNESS_EVAL_URL) || configValue(existing, URL_KEYS);
  let token = "";
  const explicitProject = args.project !== undefined;
  let projectId = explicitProject ? str(args.project) : "";
  let clientId = "";
  let clientSecret = "";

  if (process.stdin.isTTY && !url) {
    url = (await promptRaw("实验台地址 HARNESS_EVAL_URL: ", false)).trim();
  }
  if (!url) throw new UsageError("缺少 HARNESS_EVAL_URL：请通过环境变量、参数或交互输入提供");
  url = validateUrl(url);
  const origin = new URL(url).origin;
  const sameOrigin = Boolean(existingOrigin && !existingOriginState.corrupt && existingOrigin === origin);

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
  if (!token) {
    if (existingOriginState.corrupt) {
      throw new UsageError("配置文件中的 origin 已损坏，不能复用旧凭据；请通过环境变量 TRACE_INGEST_TOKEN 或交互输入重新提供凭据后重新运行 init");
    }
    throw new UsageError("缺少 TRACE_INGEST_TOKEN：请通过环境变量或交互输入提供");
  }
  projectId = explicitProject
    ? explicitProjectId(projectId)
    : explicitProjectId(str(projectId) || DEFAULT_PROJECT);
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

function optionProperty(name) {
  return name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function parseCli(argv) {
  if (argv.length === 0) return { help: false, command: null, args: { _: [] } };
  if (argv[0] === "-h" || argv[0] === "--help") return { help: true };
  const command = argv[0];
  if (command.startsWith("-")) throw new UsageError(`未知参数 ${command}`);
  const spec = COMMAND_OPTIONS[command];
  if (!spec) throw new UsageError(`未知子命令：${command}（可用：init、sync）`);
  const args = { _: [] };
  const seen = new Set();
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") return { help: true };
    if (arg === "--") {
      args._.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      if (arg.startsWith("-") && arg.length > 1) throw new UsageError(`未知参数 ${arg}`);
      args._.push(arg);
      continue;
    }
    const body = arg.slice(2);
    if (!body) throw new UsageError("无效参数 --");
    const equals = body.indexOf("=");
    const name = equals >= 0 ? body.slice(0, equals) : body;
    const hasValue = equals >= 0;
    const attached = hasValue ? body.slice(equals + 1) : undefined;
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new UsageError(`未知参数 --${name}`);
    if (seen.has(name)) throw new UsageError(`参数 --${name} 重复`);
    seen.add(name);
    if (spec.boolean.has(name)) {
      if (hasValue) throw new UsageError(`参数 --${name} 不需要值`);
      args[optionProperty(name)] = true;
      continue;
    }
    if (!spec.value.has(name)) throw new UsageError(`未知参数 --${name}`);
    let value;
    if (hasValue) {
      if (attached === "") throw new UsageError(`参数 --${name} 不能为空`);
      value = attached;
    } else {
      const next = argv[index + 1];
      if (next === undefined || next === "" || next.startsWith("-")) {
        throw new UsageError(`参数 --${name} 缺少值`);
      }
      value = next;
      index += 1;
    }
    args[optionProperty(name)] = value;
  }
  return { help: false, command, args };
}

function eventTime(event) {
  const raw = event.time ?? event.timestamp;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_SAFE_DATE_MS) return null;
    return raw;
  }
  if (typeof raw === "string") {
    const value = raw.trim();
    const match = ISO_TIMESTAMP_PATTERN.exec(value);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const fraction = match[7] || "";
    const zone = match[8];
    if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31 ||
        hour > 23 || minute > 59 || second > 59) return null;
    const calendar = new Date(Date.UTC(year, month - 1, day));
    if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 ||
        calendar.getUTCDate() !== day) return null;
    let offsetMs = 0;
    if (zone !== "Z") {
      const offsetHour = Number(match[9]);
      const offsetMinute = Number(match[10]);
      if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute > 0)) return null;
      offsetMs = (zone[0] === "+" ? 1 : -1) * (offsetHour * 60 + offsetMinute) * 60_000;
    }
    const milliseconds = fraction ? Number((fraction + "000").slice(0, 3)) : 0;
    const utc = Date.UTC(year, month - 1, day, hour, minute, second, milliseconds);
    const parsed = utc - offsetMs;
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SAFE_DATE_MS) return null;
    return parsed;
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

const EVENT_LINES = new WeakMap();

function sessionEventError(event, filePath, detail) {
  const line = EVENT_LINES.get(event);
  const where = line === undefined ? "" : `第 ${line} 行`;
  return new Error(`会话文件${where}${detail}：${filePath}`);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateTurnValue(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function eventTurnNumber(event, filePath) {
  const hasDataTurn = isPlainObject(event.data) && Object.hasOwn(event.data, "turn");
  const hasEventTurn = Object.hasOwn(event, "turn");
  if (!hasDataTurn && !hasEventTurn) return null;
  let result = null;
  if (hasDataTurn) {
    const value = validateTurnValue(event.data.turn);
    if (value === null) {
      throw sessionEventError(event, filePath, "包含非法 turn 编号");
    }
    result = value;
  }
  if (hasEventTurn) {
    const value = validateTurnValue(event.turn);
    if (value === null) {
      throw sessionEventError(event, filePath, "包含非法 turn 编号");
    }
    if (result !== null && result !== value) {
      throw sessionEventError(event, filePath, "包含互相冲突的 turn 编号");
    }
    result = value;
  }
  return result;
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
    EVENT_LINES.set(event, index + 1);
    events.push(event);
  }
  return events;
}

function parseSession(filePath) {
  const events = decompressSession(filePath);
  let eventSessionId = "";
  let selectionModel = "";
  let pendingHeaderModel = "";
  const turnsByNumber = new Map();
  const activeTurns = new Set();
  const turnOrder = [];

  for (const event of events) {
    const type = event.type;
    if (typeof type !== "string" || !type.trim()) {
      throw sessionEventError(event, filePath, "缺少有效的事件类型");
    }
    if (Object.hasOwn(event, "data") && !isPlainObject(event.data)) {
      throw sessionEventError(event, filePath, "的 data 不是有效事件对象");
    }
    const explicitTurn = eventTurnNumber(event, filePath);
    if (type === "session") {
      const id = str(event.id) || str(event.data?.id);
      if (id) eventSessionId = id;
      continue;
    }
    if (type === "session/title") continue;

    if (type === "turn/start") {
      if (explicitTurn === null) {
        throw sessionEventError(event, filePath, "的 turn/start 缺少有效的 turn 编号");
      }
      const turnNumber = explicitTurn;
      if (turnsByNumber.has(turnNumber)) {
        throw sessionEventError(event, filePath, `包含重复的 turn/start：turn ${turnNumber}`);
      }
      const turn = {
        turn: turnNumber,
        // Only events observed inside the active turn window are collected.
        events: [event],
        ended: false,
        reasonKind: null,
        startTime: eventTime(event),
        endTime: null,
        headerModel: pendingHeaderModel,
        selectionModel: "",
        inheritedModel: selectionModel,
      };
      pendingHeaderModel = "";
      turnsByNumber.set(turnNumber, turn);
      activeTurns.add(turn);
      turnOrder.push(turn);
      continue;
    }

    if (type === "turn/end") {
      if (explicitTurn === null) {
        throw sessionEventError(event, filePath, "的 turn/end 缺少有效的 turn 编号");
      }
      const candidate = turnsByNumber.get(explicitTurn);
      if (!candidate || candidate.ended) continue;
      const target = candidate;
      target.ended = true;
      target.reasonKind = reasonKindFromEvent(event);
      target.endTime = eventTime(event);
      target.events.push(event);
      activeTurns.delete(target);
      continue;
    }

    if (type === "request/header") {
      const model = modelFromEvent(event);
      if (!model) continue;
      if (explicitTurn !== null) {
        const turn = turnsByNumber.get(explicitTurn);
        if (turn && !turn.ended) {
          turn.headerModel = model;
          turn.events.push(event);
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
      if (explicitTurn !== null) {
        const turn = turnsByNumber.get(explicitTurn);
        if (turn && !turn.ended) {
          turn.selectionModel = model;
          turn.events.push(event);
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

    if (explicitTurn !== null) {
      const turn = turnsByNumber.get(explicitTurn);
      if (turn && !turn.ended) turn.events.push(event);
      // Events before turn/start or after turn/end never enter any turn.
      continue;
    }
    // Events without any turn marker are only safe to attach to a single active turn.
    if (activeTurns.size === 1) {
      activeTurns.values().next().value.events.push(event);
    }
  }

  const directoryId = path.basename(path.dirname(path.resolve(filePath)));
  const sessionId = eventSessionId || directoryId || "session";
  const turns = turnOrder.filter((turn) => turn.ended);
  return {
    sessionId,
    model: selectionModel,
    turns,
  };
}

const COMPLETED_REASONS = new Set(["completed", "complete", "success", "successful", "ok", "done"]);
const INTERRUPTED_REASONS = new Set([
  "interrupted", "interrupt", "cancelled", "canceled", "cancel",
  "aborted", "abort", "stopped", "stop",
]);

function mapState(kind) {
  const value = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (COMPLETED_REASONS.has(value)) return "completed";
  if (INTERRUPTED_REASONS.has(value)) return "interrupted";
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
      if (hasUnpairedSurrogate(rawName)) {
        throw new Error("工具名称包含无效的 Unicode 字符");
      }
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

  const startTime = Number.isFinite(turn.startTime) ? turn.startTime : null;
  const endTime = Number.isFinite(turn.endTime) ? turn.endTime : null;
  const durationMs = startTime !== null && endTime !== null && endTime >= startTime
    ? Math.round(endTime - startTime)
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
  for (const [label, text] of [["caseId", caseId], ["version", version], ["title", title], ["runId", runId]]) {
    if (hasUnpairedSurrogate(text)) {
      throw new Error(`${label} 包含无效的 Unicode 字符`);
    }
  }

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
    endTime,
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
  if (/^\d+$/.test(value)) throw new UsageError(`无效的 --since 时间：${raw}（毫秒时间戳至少 10 位，或使用 ISO 时间）`);
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    throw new UsageError(`无效的 --since 时间：${raw}`);
  }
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
    if (NUL_CHAR.test(value)) {
      throw new UsageError(`--context 的 ${field} 不能包含 NUL 字符（数据库不接受）`);
    }
    if (hasUnpairedSurrogate(value)) {
      throw new UsageError(`--context 的 ${field} 包含无效的 Unicode 字符`);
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

const EXPORT_STAGES = new Set(["意图", "规划", "Skill", "Tool", "聚合", "验证"]);

function validateExportForCollection(exported, options) {
  const fail = (message) => { throw new Error(message); };
  const checkText = (value, label, maximum = MAX_TEXT) => {
    if (typeof value !== "string" || !value.trim()) fail(`${label} 不能为空`);
    if (NUL_CHAR.test(value)) fail(`${label} 不能包含 NUL 字符（数据库不接受）`);
    if (hasUnpairedSurrogate(value)) fail(`${label} 包含无效的 Unicode 字符`);
    if (value.length > maximum) {
      fail(`${label} 不能超过 ${maximum} 个字符（按服务端 JS 长度校验）`);
    }
    return value;
  };
  const run = exported && exported.run;
  if (!isPlainObject(run)) fail("无效的导出结果");
  checkText(run.source, "source");
  checkText(run.runId, "runId");
  if (!["completed", "failed", "interrupted"].includes(run.state)) fail("无效的运行状态");
  if (!Array.isArray(run.steps) || run.steps.length > 5000) fail("steps 需要包含 0–5000 个步骤");
  for (const step of run.steps) {
    if (!isPlainObject(step)) fail("无效步骤对象");
    if (!EXPORT_STAGES.has(step.stage)) fail("无效阶段");
    if (!["ok", "error", "warning"].includes(step.status)) fail("无效步骤状态");
    checkText(step.name, "steps.name", MAX_STEP_NAME);
  }
  if (run.tokens !== undefined &&
      (typeof run.tokens !== "number" || !Number.isSafeInteger(run.tokens) || run.tokens < 0)) {
    fail("无效字段 tokens");
  }
  if (run.durationMs !== undefined &&
      (typeof run.durationMs !== "number" || !Number.isSafeInteger(run.durationMs) || run.durationMs < 0)) {
    fail("无效字段 durationMs");
  }
  checkText(options.projectId, "projectId");
  checkText(exported.caseId, "caseId");
  checkText(exported.version, "version");
  checkText(exported.title, "title");
  const record = {
    source: run.source,
    runId: run.runId,
    state: run.state,
    steps: run.steps,
    schema: "harness.local-run/v1",
    projectId: options.projectId,
    caseId: exported.caseId,
    version: exported.version,
    title: exported.title,
  };
  if (run.tokens !== undefined) record.tokens = run.tokens;
  if (run.durationMs !== undefined) record.durationMs = run.durationMs;
  if (options.context) {
    for (const field of ["inputSummary", "outputSummary"]) {
      if (!Object.hasOwn(options.context, field)) continue;
      checkText(options.context[field], `--context 的 ${field}`, MAX_CONTEXT);
      record[field] = options.context[field];
    }
  }
  if (Buffer.byteLength(JSON.stringify(record) + "\n", "utf8") > 5 * 1024 * 1024) {
    fail("输出超过 5 MiB");
  }
}

function fixedHttpSummary(code) {
  const detail = FIXED_HTTP_DETAILS.get(code);
  return detail ? `HTTP ${code} ${detail}` : `HTTP ${code}`;
}

function exitSummary(fallback, result) {
  if (result.error) return `${fallback}（无法启动）`;
  if (result.signal) return `${fallback}（被信号终止）`;
  const code = typeof result.status === "number" ? result.status : "未知";
  return `${fallback}（退出码 ${code}）`;
}

function collectFailureMessage(result) {
  return redactSecrets(exitSummary("collect-trace.py 失败", result));
}

function pushFailureMessage(result) {
  if (result.error) return "push-trace.py 无法启动";
  if (result.signal) return "push-trace.py 被信号终止";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  const line = stderr.split(/\r?\n/).find((entry) => entry.startsWith(PUSH_FAILURE_PREFIX));
  if (line) {
    const summary = line.slice(PUSH_FAILURE_PREFIX.length).trim();
    const match = /^HTTP ([1-5]\d{2})(?: |$)/.exec(summary);
    if (match) return fixedHttpSummary(Number(match[1]));
    if (FIXED_PUSH_ERRORS.has(summary)) return summary;
  }
  return redactSecrets(exitSummary("push-trace.py 失败", result));
}

function sanitizeReceipt(value) {
  if (!isPlainObject(value)) return null;
  const status = value.status;
  if (status !== "created" && status !== "duplicate") return null;
  const receipt = { status };
  if (Object.hasOwn(value, "id")) {
    const id = value.id;
    if (typeof id !== "string" || !id || id.length > MAX_TEXT || CONTROL_CHARS.test(id) ||
        hasUnpairedSurrogate(id)) return null;
    receipt.id = redactSecrets(id);
  }
  if (Object.hasOwn(value, "revision")) {
    const revision = value.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return null;
    receipt.revision = revision;
  }
  return receipt;
}

function runSync(args) {
  if (args._.length > 0) throw new UsageError(`未知命令参数：${args._.join(" ")}`);
  if (args.all && args.session !== undefined) {
    throw new UsageError("--all 与 --session 不能同时使用");
  }
  if (args.config !== undefined && !str(args.config)) throw new UsageError("--config 不能为空");
  const configPath = configPathFrom(args.config);
  const fileConfig = readConfig(configPath);
  const projectOverride = args.project;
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
  const projectId = explicitProjectId(
    args.project !== undefined
      ? effective.projectId
      : (effective.projectId || DEFAULT_PROJECT),
  );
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
  const contextData = contextFile ? validateContextFile(contextFile) : undefined;
  if (args.sessionsRoot !== undefined && !str(args.sessionsRoot)) {
    throw new UsageError("--sessions-root 不能为空");
  }
  if (args.outbox !== undefined && !str(args.outbox)) throw new UsageError("--outbox 不能为空");
  if (args.session !== undefined && !str(args.session)) throw new UsageError("--session 不能为空");
  const outbox = path.resolve(expandHome(str(args.outbox) || path.join(homeDir(), "HarnessEvalInbox", projectId)));
  const root = sessionsRootFrom(args.sessionsRoot);

  let url;
  let token;
  if (!local && !dryRun) {
    if (effective.configOriginCorrupt) throw credentialOriginError(effective);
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

    for (const turn of session.turns) {
      if (since !== null && (turn.endTime === null || turn.endTime < since)) {
        skipped += 1;
        continue;
      }
      let exported;
      try {
        exported = exportTurn(session, turn, { caseOverride, versionOverride });
        validateExportForCollection(exported, { projectId, context: contextData });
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
        const message = collectFailureMessage(collectResult);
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
        const message = pushFailureMessage(pushResult);
        failed += 1;
        const item = makeItem(exported, "failed", { file: traceFile, error: message });
        items.push(item);
        if (!json) process.stderr.write(`[失败] ${exported.run.runId}：${message}（已保留 ${traceFile}）\n`);
        continue;
      }
      let rawReceipt = null;
      try {
        const lines = (pushResult.stdout || "").trim().split(/\r?\n/).filter(Boolean);
        if (lines.length) rawReceipt = JSON.parse(lines[lines.length - 1]);
      } catch {
        rawReceipt = null;
      }
      const receipt = sanitizeReceipt(rawReceipt);
      if (!receipt) {
        const message = "服务端回执无效";
        failed += 1;
        const item = makeItem(exported, "failed", { file: traceFile, error: message });
        items.push(item);
        if (!json) process.stderr.write(`[失败] ${exported.run.runId}：${message}（已保留 ${traceFile}）\n`);
        continue;
      }
      const status = receipt.status;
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
  registerSecrets(
    str(process.env.TRACE_INGEST_TOKEN),
    str(process.env.CF_ACCESS_CLIENT_ID),
    str(process.env.CF_ACCESS_CLIENT_SECRET),
  );
  let parsed;
  try {
    parsed = parseCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`dsh-trace: ${redactSecrets(error.message)}\n`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!parsed.command) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  try {
    if (parsed.command === "init") await runInit(parsed.args);
    else if (parsed.command === "sync") runSync(parsed.args);
  } catch (error) {
    process.stderr.write(`dsh-trace: ${redactSecrets(error.message)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}

await main();
