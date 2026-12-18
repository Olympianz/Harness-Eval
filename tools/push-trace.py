#!/usr/bin/env python3
"""Send a finalized .trace.json to a project-scoped Harness Eval HTTPS endpoint."""
import argparse
import html
import json
import os
import sys
import time
from pathlib import Path
from urllib import error, parse, request

REDACTED = "[REDACTED]"
MAX_ACK = 1024 * 1024
MAX_ID_LENGTH = 240
MAX_SAFE_INTEGER = 2**53 - 1
RETRYABLE_STATUS = {429, 500, 502, 503, 504}
FIXED_HTTP_DETAILS = {
    301: "请求被重定向，检查 Access 服务令牌及项目密钥",
    302: "请求被重定向，检查 Access 服务令牌及项目密钥",
    303: "请求被重定向，检查 Access 服务令牌及项目密钥",
    307: "请求被重定向，检查 Access 服务令牌及项目密钥",
    308: "请求被重定向，检查 Access 服务令牌及项目密钥",
    400: "请求被拒绝，请检查 Trace 字段",
    401: "项目接入密钥或 Access 服务令牌无效",
    403: "无权访问目标项目，请检查 Access 服务令牌及项目配置",
    404: "目标项目不存在或接口不可用",
    409: "相同来源和运行 ID 已存在，内容不一致",
    413: "单条 Trace 超过 5 MiB 或工作区容量受限",
    429: "请求过于频繁，请稍后重试",
    500: "服务端内部错误",
    502: "网关错误，服务暂不可用",
    503: "服务或数据库暂不可用",
    504: "网关超时，服务暂不可用",
}


class NoRedirect(request.HTTPRedirectHandler):
    # An Access login redirect must never forward an Agent's service credentials.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http_summary(code):
    detail = FIXED_HTTP_DETAILS.get(code)
    return f"HTTP {code} {detail}" if detail else f"HTTP {code}"


def unicode_escape_all(value, upper=False):
    parts = []
    for character in value:
        codepoint = ord(character)
        if codepoint <= 0xFFFF:
            parts.append(f"\\u{codepoint:04X}" if upper else f"\\u{codepoint:04x}")
        else:
            codepoint -= 0x10000
            high = 0xD800 + (codepoint >> 10)
            low = 0xDC00 + (codepoint & 0x3FF)
            if upper:
                parts.append(f"\\u{high:04X}\\u{low:04X}")
            else:
                parts.append(f"\\u{high:04x}\\u{low:04x}")
    return "".join(parts)


def json_escaped(value, ensure_ascii):
    return json.dumps(value, ensure_ascii=ensure_ascii)[1:-1]


def secret_variants(secrets):
    variants = set()
    for secret in secrets:
        if not isinstance(secret, str):
            continue
        seeds = set()
        for seed in {secret, secret.strip()}:
            if not seed:
                continue
            seeds.add(seed)
            seeds.add(unicode_escape_all(seed, False))
            seeds.add(unicode_escape_all(seed, True))
            seeds.add(html.escape(seed, quote=True))
            if "/" in seed:
                seeds.add(seed.replace("/", "\\/"))
        for seed in seeds:
            if not seed:
                continue
            variants.add(seed)
            level = {seed}
            for _ in range(6):
                following = set()
                for value in level:
                    for ensure_ascii in (False, True):
                        escaped = json_escaped(value, ensure_ascii)
                        if escaped and escaped != value and escaped not in variants:
                            following.add(escaped)
                if not following:
                    break
                variants.update(following)
                level = following
    return sorted(variants, key=len, reverse=True)


def redact(text, secrets):
    output = str(text)
    for variant in secret_variants(secrets):
        output = output.replace(variant, REDACTED)
    return output


def parse_receipt(raw, secrets):
    # Never pass through arbitrary server fields: only the documented receipt
    # whitelist is parsed, type-checked, and emitted.
    try:
        payload = json.loads(raw)
    except ValueError:
        raise ValueError("服务端回执无效") from None
    if not isinstance(payload, dict):
        raise ValueError("服务端回执无效")
    status = payload.get("status")
    if status not in ("created", "duplicate"):
        raise ValueError("服务端回执无效")
    receipt = {"status": status}
    if "id" in payload:
        identifier = payload["id"]
        if (not isinstance(identifier, str) or not identifier or len(identifier) > MAX_ID_LENGTH
                or any(ord(char) < 0x20 or ord(char) == 0x7F for char in identifier)
                or any(0xD800 <= ord(char) <= 0xDFFF for char in identifier)):
            raise ValueError("服务端回执无效")
        receipt["id"] = redact(identifier, secrets)
    if "revision" in payload:
        revision = payload["revision"]
        if type(revision) is not int or not 0 <= revision <= MAX_SAFE_INTEGER:
            raise ValueError("服务端回执无效")
        receipt["revision"] = revision
    return receipt


def credentials():
    key = os.environ.get("TRACE_INGEST_TOKEN") or ""
    client = os.environ.get("CF_ACCESS_CLIENT_ID") or ""
    secret = os.environ.get("CF_ACCESS_CLIENT_SECRET") or ""
    return key, client, secret


def validate_header_value(value, label):
    if not value:
        return
    for char in value:
        code = ord(char)
        if code < 0x20 or code == 0x7F:
            raise ValueError(f"{label} 包含换行或控制字符")
        if code > 0xFF:
            raise ValueError(f"{label} 包含无法发送的字符")


def push(path, base):
    url = parse.urlsplit(base)
    if (url.scheme != "https" and not (url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost", "::1"))) or not url.hostname:
        raise ValueError("expected HTTPS origin (or HTTP loopback for local tests)")
    if url.username or url.password or url.path not in ("", "/") or url.query or url.fragment:
        raise ValueError("supply the Eval origin only")
    key, client, secret = credentials()
    secrets = [key, client, secret]
    with path.open("rb") as stream:
        body = stream.read(5 * 1024 * 1024 + 1)
    if len(body) > 5 * 1024 * 1024:
        raise ValueError("file exceeds 5 MiB")
    try:
        record = json.loads(body)
    except ValueError:
        raise ValueError("expected a finalized .trace.json") from None
    if not isinstance(record, dict) or record.get("schema") != "harness.local-run/v1":
        raise ValueError("expected a finalized .trace.json")
    validate_header_value(key, "TRACE_INGEST_TOKEN")
    if not key:
        raise ValueError("set TRACE_INGEST_TOKEN")
    headers = {"Content-Type": "application/json", "Authorization": "Bearer " + key}
    if bool(client) != bool(secret):
        raise ValueError("set both Cloudflare Access service token variables")
    if client:
        validate_header_value(client, "CF_ACCESS_CLIENT_ID")
        validate_header_value(secret, "CF_ACCESS_CLIENT_SECRET")
        headers.update({"CF-Access-Client-Id": client, "CF-Access-Client-Secret": secret})
    query = parse.urlencode({"project": record["projectId"]})
    req = request.Request(base.rstrip("/") + "/api/traces?" + query, body, headers, method="POST")
    opener = request.build_opener(NoRedirect)
    for attempt in range(4):
        try:
            with opener.open(req, timeout=20) as res:
                raw = res.read(MAX_ACK + 1)
                if len(raw) > MAX_ACK or res.status not in (200, 201):
                    raise ValueError("服务端回执无效")
                receipt = parse_receipt(raw, secrets)
                print(json.dumps(receipt, ensure_ascii=False))
                return
        except error.HTTPError as exc:
            try:
                exc.close()
            except Exception:
                pass
            if exc.code not in RETRYABLE_STATUS or attempt == 3:
                raise ValueError(http_summary(exc.code)) from None
        except (error.URLError, TimeoutError, ConnectionError) as exc:
            if attempt == 3:
                if isinstance(exc, TimeoutError):
                    raise ValueError("连接超时（已重试 4 次）") from None
                if isinstance(exc, error.URLError):
                    raise ValueError("无法连接实验台（已重试 4 次）") from None
                raise ValueError("连接中断（已重试 4 次）") from None
        time.sleep(2**attempt)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("file", type=Path)
    p.add_argument("--url", default=os.environ.get("HARNESS_EVAL_URL"))
    args = p.parse_args()
    if not args.url:
        p.error("set HARNESS_EVAL_URL or pass --url")
    key, client, secret = credentials()
    secrets = [key, client, secret]
    try:
        push(args.file, args.url)
    except ValueError as exc:
        detail = redact(str(exc), secrets)
        sys.exit(redact(f"上报失败，本地文件保留。{detail}", secrets))
    except OSError:
        sys.exit(redact("上报失败，本地文件保留。本地文件读写失败", secrets))
    except Exception:
        sys.exit(redact("上报失败，本地文件保留。未知错误", secrets))
