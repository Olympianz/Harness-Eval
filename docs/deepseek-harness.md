# DeepSeek Harness Trace 一键同步

本机 DeepSeek Harness 的会话日志位于 `~/.dsh/sessions/<workspace>/<session-id>/session.v4.jsonl.zstd`，是 zstd 压缩的 JSONL。`tools/dsh-trace.mjs` 读取这些日志，按 `turn/start` 到 `turn/end` 切分，只导出已经结束的轮次，转换成 `agent-run/v1` 后复用现有 `tools/collect-trace.py generic` 生成标准 `.trace.json`，并复用 `tools/push-trace.py` 上报。原始会话文件不会被修改。

运行环境需要 Node.js 24+（使用内建 `zlib.zstdDecompressSync` 解压）和 Python 3.9+（`collect-trace.py` 与 `push-trace.py` 只用标准库）。

## 首次配置

### 1. 确认项目 ID 与项目接入密钥

- 在实验台的 `/workspace` 中创建或查看项目 ID。默认项目 ID 是 `default`。
- 企业 SaaS 环境由平台管理员在 `/admin` 的企业卡片中填写「Agent 目标项目 ID」，点击「签发项目接入密钥」。新密钥只显示一次，请立即复制到密码管理器；重新签发后旧的项目接入密钥立即失效。密钥只允许写入绑定的企业和项目。
- 不要把真实密钥提交到 Git 仓库、写入脚本或打印到日志。可以用本机环境变量或密码管理器注入。

### 2. 保存本机配置（只需一次）

支持以下环境变量，**环境变量优先于配置文件**：

| 变量 | 必填 | 说明 |
|---|---|---|
| `HARNESS_EVAL_URL` | 是 | 实验台 HTTPS 源地址，例如 `https://eval.example.com`；不要带路径、查询参数或账号密码。本地测试允许 `http://127.0.0.1:<端口>` |
| `TRACE_INGEST_TOKEN` | 是 | 项目接入密钥，来自 `/admin` 或实验台项目配置 |
| `PROJECT_ID` | 是 | 目标项目 ID，默认项目为 `default` |
| `CF_ACCESS_CLIENT_ID` | 否 | Cloudflare Access 服务令牌 Client ID |
| `CF_ACCESS_CLIENT_SECRET` | 否 | Cloudflare Access 服务令牌 Client Secret，必须与 Client ID 成对设置 |

可以把值交给 `init` 一次性保存；未设置的项会在交互终端中提示输入，密钥输入不回显：

```bash
export HARNESS_EVAL_URL='https://你的实验台域名'
export PROJECT_ID='你的项目ID'
export TRACE_INGEST_TOKEN='你的项目接入密钥'
# 如启用了 Cloudflare Access 服务令牌：
# export CF_ACCESS_CLIENT_ID='...'
# export CF_ACCESS_CLIENT_SECRET='...'
node tools/dsh-trace.mjs init
```

也可以直接运行 `pnpm dsh:init` 按提示输入。`init` 写入 `~/.config/harness-eval/dsh-trace.json`，目录权限 `0700`、文件权限 `0600`，只输出配置路径和非敏感字段，不打印密钥。配置 JSON 的字段为：

```json
{
  "url": "https://你的实验台域名",
  "projectId": "你的项目ID",
  "token": "你的项目接入密钥",
  "cfAccessClientId": "可选",
  "cfAccessClientSecret": "可选"
}
```

不要在共享终端命令行中直接传 `--token`，以免进入 shell 历史；交互输入或环境变量更安全。`init` 也支持 `--url`、`--project`、`--token`、`--client-id`、`--client-secret`、`--config`、`--json` 参数。

## 同步本机会话

```bash
# 同步全部会话中所有已结束轮次（未指定 --all / --session 时默认等价于 --all）
pnpm dsh:sync --all

# 只同步一个会话：可用会话 ID、会话目录或 session.v4.jsonl.zstd 路径
pnpm dsh:sync --session <session-id>
pnpm dsh:sync --session ~/.dsh/sessions/<workspace>/<session-id>/session.v4.jsonl.zstd

# 只看会导出什么，不写文件也不上报
pnpm dsh:sync --all --dry-run --json

# 只生成本地 .trace.json，不上报
pnpm dsh:sync --session <id> --local --outbox /tmp/dsh-outbox
```

`pnpm dsh:sync --all` 等价于 `node tools/dsh-trace.mjs sync --all`。常用参数：

| 参数 | 说明 |
|---|---|
| `--all` | 同步 `$DSH_HOME/sessions`（默认 `~/.dsh/sessions`）下的全部会话；与 `--session` 互斥 |
| `--session <id\|path>` | 只同步指定会话；`id` 匹配会话目录名，也可以直接给目录或 `.zstd` 文件路径 |
| `--since <时间>` | 只导出结束时间不早于该时间的轮次；支持 ISO 时间（如 `2026-12-18`、`2026-12-18T10:00:00Z`）或毫秒时间戳 |
| `--project <ID>` | 覆盖配置/环境变量中的项目 ID |
| `--case <名称>` | 覆盖默认 `caseId`（默认会话标题，否则会话 ID）；应用于本次选中的所有轮次 |
| `--version <名称>` | 覆盖默认 `version`（默认模型名）；应用于本次选中的所有轮次 |
| `--outbox <目录>` | 本地文件输出目录，默认 `~/HarnessEvalInbox/<项目ID>` |
| `--local` | 只生成本地文件，不校验也不使用上报地址/密钥 |
| `--dry-run` | 预演解析结果，不写 outbox、不上报 |
| `--json` | 标准输出 JSON 汇总，便于脚本读取；不包含任何密钥或正文 |
| `--context <文件>` | 复用现有脱敏摘要机制，向 `collect-trace.py` 传入已审核的 `inputSummary` / `outputSummary` JSON |
| `--config <路径>` | 指定配置文件路径（默认 `~/.config/harness-eval/dsh-trace.json`） |
| `--sessions-root <目录>` | 覆盖会话根目录（等价于设置 `DSH_HOME` 下的 `sessions`） |

`--context` 文件示例（必须由人工审核并脱敏，内容会随每条选中轮次的 Trace 上报）：

```json
{
  "inputSummary": "已脱敏的任务输入摘要",
  "outputSummary": "已脱敏的交付物摘要"
}
```

### 幂等、outbox 与重试

- 每条已结束轮次生成一份 `.trace.json`，文件名为 `sha256(projectId, source, runId)`，写入后不会覆盖已有文件。
- `runId` 固定为 `<session-id>-turn-<n>`，重复运行不会改变命中文件；上报复用 `tools/push-trace.py`，服务端返回 `created` 或 `duplicate`，不会产生重复 Trace，已有人工标注会保留。
- 上报失败（网络、401/403/409/413/503 等）时，本地 `.trace.json` 留在 outbox 中，命令以非零退出码结束；修好配置或服务后重新运行同一 `sync` 命令即可重试。成功上报的文件也会保留在 outbox，便于核对或离线导入。
- 如果同一项目、来源、`runId` 的内容发生变化（例如会话标题或模型被改写），本地采集器不会覆盖已有文件并会报错；服务端对已存在的相同标识但内容不同会返回 `409`，请核对源会话，不要手工改写已有 Trace。

## 字段映射

| Trace 字段 | 来源与规则 |
|---|---|
| `source` | 固定 `deepseek-harness` |
| `runId` | `<session-id>-turn-<n>`，其中 `<n>` 取 `turn/start.data.turn`；稳定以保证重复同步幂等 |
| `state` | `turn/end.data.reason.kind`：`completed`/成功类 → `completed`，`error`/失败或未知 → `failed`，`interrupted`/`cancelled`/`aborted` 等 → `interrupted` |
| `steps` | 按 `tool/call` 顺序生成 `{stage:"Tool", name, status}`；`tool/result` 通过 `callId` 与 `toolCallId` 配对，`message.isError === true` 记为 `error`，否则为 `ok`；没有结果的调用记为 `error` |
| `tokens` | 该轮所有 `assistant/message` 的 `usage.totalTokens` 之和；该轮没有该字段时省略 |
| `durationMs` | 该轮首尾事件 `time` 的毫秒差（包含 `turn/start` 与 `turn/end`） |
| `caseId` | 默认取会话的 `session/title`（没有或为空时取 session id）；`--case` 可覆盖 |
| `version` | 默认取 `model/selection` 或 `request/header` 中的模型名；`--version` 可覆盖 |
| `title` | 自动生成 `DeepSeek Harness · <caseId> · turn <n>`，不包含任何对话正文 |
| `projectId` | `--project` > `PROJECT_ID` 环境变量 > 配置文件，默认 `default` |

只处理 `turn/start` ~ `turn/end` 之间完整的轮次；尚未结束的轮次不会导出。`--case` / `--version` 只改变本次生成的 Trace 字段，不修改原始会话。

## 隐私说明

默认只采集元数据和工具名称/状态：

- **绝不上报**：`user/message` 与 `assistant/message` 正文、`system/message` 内容、reasoning/思考内容、`tool/call` 参数、`tool/result` 输出内容，以及会话文件中的其他原始消息文本。
- 默认只上报：来源、运行 ID、结束状态、工具名称与成功/失败状态、Token 合计、耗时、模型名、会话标题或 session id、自动生成的 Trace 标题。
- 会话标题可能由对话内容自动生成，因此 `caseId` 默认使用 `session/title`（没有则用 session id）。如果标题本身可能含敏感信息，请用 `--case` 指定脱敏后的名称。
- 工具名称会出现在 `steps[].name` 中；自定义工具名如含客户信息，请在上报前评估或脱敏。Trace 只进入「Trace 观察」等待人工标注，不会自动写入评测成功的标签。
- 需要评审交付摘要时，不要额外打开正文采集；使用已人工审核脱敏的 `--context review.json`。该机制沿用现有采集器的 `inputSummary` / `outputSummary` 字段，其他正文字段不会被读取。
- 测试只使用运行时动态压缩的合成 session fixture；不要把真实 `~/.dsh/sessions` 日志、真实 Trace 或真实密钥提交进仓库或写进日志。

## Cloudflare Access 配置

如果实验台域名启用了 Cloudflare Access，浏览器登录策略不适用于脚本上报。请为上报路径配置只允许指定服务令牌的 Service Auth 策略，并在本机设置服务令牌：

1. 在 Cloudflare Zero Trust 创建 Access Service Token，保存仅显示一次的 Client ID 与 Client Secret。
2. 在 Access 应用策略中为 `POST /api/traces`（或相应上报路径）放行该服务令牌；不要使用会跳转到登录页的交互式策略。
3. 通过环境变量或 `dsh-trace init` 配置 `CF_ACCESS_CLIENT_ID` 与 `CF_ACCESS_CLIENT_SECRET`，两项必须同时存在。
4. `tools/push-trace.py` 不会跟随重定向，避免把服务令牌转发到登录页。出现 `301/302/303/307/308` 或 `401/403` 时，请检查服务令牌、策略以及项目接入密钥。

服务令牌和项目接入密钥都属于本机秘密：不要提交到仓库，不要通过聊天或日志明文传播；轮换后同步更新本机配置。

## 常见错误

| 现象 / 错误 | 处理 |
|---|---|
| `当前 Node.js 不支持 zstd` 或运行失败 | 升级到 Node.js 24+ 后重试；本地测试同样使用 Node 运行 |
| `缺少实验台地址` / `缺少项目接入密钥` | 设置 `HARNESS_EVAL_URL`、`TRACE_INGEST_TOKEN`，或运行 `node tools/dsh-trace.mjs init`；环境变量优先于配置文件 |
| `Cloudflare Access 服务令牌需要同时设置...` | `CF_ACCESS_CLIENT_ID` 与 `CF_ACCESS_CLIENT_SECRET` 必须成对配置 |
| `找不到会话` / `目录中没有 session.v4.jsonl.zstd` | 确认 `--session` 的 ID 或路径正确，或检查 `DSH_HOME` 是否指向正确的 `~/.dsh` |
| `无法解压会话文件` / `不是有效 JSON` | 会话文件损坏或未写完；等待当前轮次结束或检查源文件，不要提交真实会话数据 |
| 没有任何导出项 | 当前会话还没有 `turn/end`（轮次未结束），或都被 `--since` 过滤；可先用 `--dry-run --json` 查看 |
| `HTTP 401` / `HTTP 403` / 跳转到登录页 | 核对项目接入密钥是否已轮换，以及 Access 服务令牌和策略；检查是否配置到了错误的项目 |
| `HTTP 409` | 同一项目、来源、运行 ID 已有不同内容；保留原 Trace 和人工标注，核对会话文件或模型/标题是否发生变化 |
| `HTTP 413` | 单条 Trace 超过 5 MiB 或工作区达到约 10 MiB 容量上限；按会话分批同步或整理工作区后重试 |
| `HTTP 503` / 连接失败 | 服务或数据库暂不可用；本地文件已保留在 outbox，恢复后重新运行同一 `sync` 命令重试 |
| `python3` 找不到 | 安装 Python 3.9+ 并确保 `python3` 在 `PATH` 中；采集和上报脚本只使用标准库 |
| 配置文件权限或写入失败 | 确认 `~/.config/harness-eval` 可写；`init` 会重新写入 0600 文件，不要手动把密钥写进仓库 |

## 本地回归与手工验证

```bash
node --test tests/dsh-trace.test.mjs
node --test tests/*.test.mjs
python3 -B -m unittest discover -s tests
pnpm typecheck
pnpm lint
```

测试使用 Node 运行时压缩的合成 `session.v4.jsonl.zstd`，覆盖多轮切分、只导出已结束轮次、成功/失败工具、Token/耗时、`runId` 幂等、隐私字段不进入输出、`--local` 输出结构、`--context` 与上报失败重试。

可以用本机真实会话做只读手工验证（不要把真实数据写入仓库或提交）：

```bash
node tools/dsh-trace.mjs sync --session <真实会话路径> --local --project default --outbox /tmp/dsh-check --dry-run --json
node tools/dsh-trace.mjs sync --session <真实会话路径> --local --project default --outbox /tmp/dsh-check
# 检查完成或分享结果前删除临时目录
rm -rf /tmp/dsh-check
```

解析后得到标准 `harness.local-run/v1` 的 `.trace.json`，可以在浏览器中通过「本地 Agent 接入」连接目录导入，或在上报成功后刷新项目页面查看；新记录进入「Trace 观察」等待人工确认和标注。
