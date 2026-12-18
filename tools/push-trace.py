#!/usr/bin/env python3
"""Send a finalized .trace.json to a project-scoped Harness Eval HTTPS endpoint."""
import argparse
import json
import os
import sys
import time
from pathlib import Path
from urllib import error, parse, request

REDACTED = "[REDACTED]"
MAX_ACK = 1024 * 1024


class NoRedirect(request.HTTPRedirectHandler):
    # An Access login redirect must never forward an Agent's service credentials.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def secret_variants(secrets):
    variants = set()
    for secret in secrets:
        if not isinstance(secret, str):
            continue
        for seed in {secret, secret.strip()}:
            if not seed:
                continue
            variants.add(seed)
            level = {seed}
            for _ in range(6):
                following = set()
                for value in level:
                    for ensure_ascii in (False, True):
                        escaped = json.dumps(value, ensure_ascii=ensure_ascii)[1:-1]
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


def sanitize(value, secrets):
    if isinstance(value, str):
        return redact(value, secrets)
    if isinstance(value, list):
        return [sanitize(item, secrets) for item in value]
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            safe_key = redact(key, secrets) if isinstance(key, str) else str(key)
            result[safe_key] = sanitize(item, secrets)
        return result
    return value


def safe_error_detail(payload, secrets):
    # Only echo a short, single-line sanitized message; never a raw response body.
    if not isinstance(payload, dict):
        return ""
    message = payload.get("error")
    if not isinstance(message, str):
        return ""
    cleaned = redact(message, secrets).strip()
    if not cleaned or len(cleaned) > 300:
        return ""
    if any(ord(char) < 0x20 or ord(char) == 0x7f for char in cleaned):
        return ""
    return cleaned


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
        if code < 0x20 or code == 0x7f:
            raise ValueError(f"{label} 包含换行或控制字符")
        if code > 0xff:
            raise ValueError(f"{label} 包含无法发送的字符")


def push(path, base):
    url = parse.urlsplit(base)
    if (url.scheme != "https" and not (url.scheme == "http" and url.hostname in ("127.0.0.1","localhost","::1"))) or not url.hostname:
        raise ValueError("expected HTTPS origin (or HTTP loopback for local tests)")
    if url.username or url.password or url.path not in ("","/") or url.query or url.fragment:
        raise ValueError("supply the Eval origin only")
    key, client, secret = credentials()
    secrets = [key, client, secret]
    with path.open("rb") as stream:
        body = stream.read(5*1024*1024+1)
    if len(body)>5*1024*1024:
        raise ValueError("file exceeds 5 MiB")
    record = json.loads(body)
    if not isinstance(record,dict) or record.get("schema")!="harness.local-run/v1":
        raise ValueError("expected a finalized .trace.json")
    validate_header_value(key, "TRACE_INGEST_TOKEN")
    if not key:
        raise ValueError("set TRACE_INGEST_TOKEN")
    headers = {"Content-Type":"application/json","Authorization":"Bearer "+key}
    if bool(client) != bool(secret):
        raise ValueError("set both Cloudflare Access service token variables")
    if client:
        validate_header_value(client, "CF_ACCESS_CLIENT_ID")
        validate_header_value(secret, "CF_ACCESS_CLIENT_SECRET")
        headers.update({"CF-Access-Client-Id":client,"CF-Access-Client-Secret":secret})
    query = parse.urlencode({"project":record["projectId"]})
    req = request.Request(base.rstrip("/")+"/api/traces?"+query,body,headers,method="POST")
    opener = request.build_opener(NoRedirect)
    for attempt in range(4):
        try:
            with opener.open(req,timeout=20) as res:
                raw = res.read(MAX_ACK + 1)
                if len(raw) > MAX_ACK:
                    raise ValueError("invalid server acknowledgement")
                try:
                    receipt = json.loads(raw)
                except ValueError:
                    raise ValueError("invalid server acknowledgement") from None
                if res.status not in (200,201) or not isinstance(receipt,dict) or receipt.get("status") not in ("created","duplicate"):
                    raise ValueError("invalid server acknowledgement")
                print(json.dumps(sanitize(receipt, secrets),ensure_ascii=False))
                return
        except error.HTTPError as exc:
            if exc.code not in (429,500,502,503,504) or attempt==3:
                detail = "检查 Access 服务令牌及项目密钥" if exc.code in (301,302,303,307,308,401,403) else ""
                try:
                    if exc.headers.get_content_type()=="application/json":
                        payload = json.loads(exc.read(8192))
                        safe = safe_error_detail(payload, secrets)
                        if safe:
                            detail = safe
                except Exception:
                    pass
                raise ValueError(redact(f"HTTP {exc.code} {detail}".strip(), secrets)) from None
        except (error.URLError, TimeoutError, ConnectionError):
            if attempt==3:
                raise ValueError("connection failed after four attempts") from None
        time.sleep(2**attempt)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("file",type=Path)
    p.add_argument("--url",default=os.environ.get("HARNESS_EVAL_URL"))
    args = p.parse_args()
    if not args.url:
        p.error("set HARNESS_EVAL_URL or pass --url")
    key, client, secret = credentials()
    secrets = [key, client, secret]
    try:
        push(args.file,args.url)
    except Exception as exc:
        detail = redact(str(exc), secrets) if isinstance(exc, (ValueError, OSError)) else "未知错误"
        sys.exit(redact(f"上报失败，本地文件保留。{detail}", secrets))
