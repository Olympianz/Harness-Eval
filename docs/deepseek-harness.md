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

也可以直接运行 `node tools/dsh-trace.mjs init` 按提示输入；未在交互终端中提供的密钥项会以不回显方式提示输入。`init` 默认写入 `~/.config/harness-eval/dsh-trace.json`；默认专用配置目录 `~/.config/harness-eval` 若已存在会被纠正为 `0700`，通过 `--config` 新创建的专用目录设为 `0700`，但**不会修改**已有自定义/共享目录的权限；配置文件本身始终为 `0600`。`init` 只输出配置路径和非敏感字段，不打印密钥。配置 JSON 的字段为：

```json
{
  "url": "https://你的实验台域名",
  "origin": "https://你的实验台域名",
  "projectId": "你的项目ID",
  "token": "你的项目接入密钥",
  "cfAccessClientId": "可选",
  "cfAccessClientSecret": "可选"
}
```

`origin` 记录 `init` 时的服务地址源（scheme + host + port）。配置文件里的 Bearer Token 和 Cloudflare Access 凭据只绑定到该 origin：如果之后只修改 `HARNESS_EVAL_URL` 指向另一个地址，`sync` 会拒绝把旧凭据发给新服务器并报错，提示重新运行 `init`，或通过环境变量显式提供新地址所需的凭据；在交互终端中重新 `init` 新地址时也需要重新提供凭据。未配置 `origin` 的旧配置按其中的 `url` 推导绑定地址；**配置中存在但已损坏或不符合 origin 格式的 `origin` 不会回退到 `url` 或复用旧凭据**，`sync` 会安全失败并提示重新运行 `init`，重新 `init` 时也必须提供新凭据。无法绑定地址的配置凭据不会被使用。

密钥只能通过环境变量或交互终端的隐藏输入提供，`init` **不接受** `--token`、`--client-id`、`--client-secret` 等命令行明文密钥参数（传入会直接以退出码 2 拒绝且不回显值）。`init` 只支持 `--url`、`--project`、`--config`、`--json`。由于 `pnpm run` 会在执行前打印完整命令行参数，`package.json` 不再提供会暴露参数的 `pnpm dsh:init` / `pnpm dsh:sync` 别名，统一使用 `node tools/dsh-trace.mjs ...`。

## 同步本机会话

```bash
# 同步全部会话中所有已结束轮次（未指定 --all / --session 时默认等价于 --all）
node tools/dsh-trace.mjs sync --all

# 只同步一个会话：可用会话 ID、会话目录或 session.v4.jsonl.zstd 路径
node tools/dsh-trace.mjs sync --session <session-id>
node tools/dsh-trace.mjs sync --session ~/.dsh/sessions/<workspace>/<session-id>/session.v4.jsonl.zstd

# 只看会导出什么，不写文件也不上报
node tools/dsh-trace.mjs sync --all --dry-run --json

# 只生成本地 .trace.json，不上报
node tools/dsh-trace.mjs sync --session <id> --local --outbox /tmp/dsh-outbox
```

参数解析是严格模式：只接受下表列出的精确选项名（不接受 `--dryRun`、`--projectId`、`--dry_run` 等变体），未知参数或拼写错误（例如 `--sesion`）、空值（例如 `--project=`、`--outbox=""`）、缺少参数值、给布尔参数赋值（例如 `--dry-run=1`）、任意选项重复（例如 `--dry-run --dry-run`）都会直接以退出码 2 失败；非法参数绝不会静默回退到默认项目或触发上传。`--local` / `--dry-run` 一旦生效，后续任何参数都不能覆盖它。常用参数：

| 参数 | 说明 |
|---|---|
| `--all` | 同步 `$DSH_HOME/sessions`（默认 `~/.dsh/sessions`）下的全部会话；与 `--session` 互斥 |
| `--session <id\|path>` | 只同步指定会话；`id` 匹配会话目录名，也可以直接给目录或 `.zstd` 文件路径 |
| `--since <时间>` | 只导出结束时间不早于该时间的轮次；支持 ISO 时间（如 `2026-12-18`、`2026-12-18T10:00:00Z`）或至少 10 位的毫秒时间戳；短数字不会被当作年份解析 |
| `--project <ID>` | 覆盖配置/环境变量中的项目 ID |
| `--case <名称>` | 显式覆盖默认 `caseId`（默认会话 ID）；应用于本次选中的所有轮次 |
| `--version <名称>` | 显式覆盖默认 `version`（默认取该轮实际生效的模型名）；应用于本次选中的所有轮次 |
| `--outbox <目录>` | 本地文件输出目录，默认 `~/HarnessEvalInbox/<项目ID>` |
| `--local` | 只生成本地文件，不校验也不使用上报地址/密钥；不发出任何网络请求 |
| `--dry-run` | 预演解析结果，不写 outbox、不上报、不发出任何网络请求；会执行与真实生成一致的完整字段、步骤数（≤5000）、输出大小（≤5 MiB）、Unicode 与 `--context` 校验，校验失败按失败项计数并以非零退出 |
| `--json` | 标准输出 JSON 汇总，便于脚本读取；不包含任何密钥或正文 |
| `--context <文件>` | 显式传入已审核脱敏的 `inputSummary` / `outputSummary` JSON；其他字段会被忽略，非法 JSON、空值或超长字段在本地失败 |
| `--config <路径>` | 指定配置文件路径（默认 `~/.config/harness-eval/dsh-trace.json`） |
| `--sessions-root <目录>` | 覆盖会话根目录（等价于设置 `DSH_HOME` 下的 `sessions`） |

`--local`、`--dry-run` 以及两者任意组合都不会发出网络请求，即使已配置 `HARNESS_EVAL_URL`、`TRACE_INGEST_TOKEN`、`CF_ACCESS_*` 或同时传入 `--outbox`。`--all` 与 `--session` 互斥。项目 ID 必须是单个安全路径段（字母、数字、点、下划线、连字符，且以字母、数字或下划线开头，最长 240 字符），避免默认 outbox 被写到 `~/HarnessEvalInbox/<项目ID>` 之外；显式传入空值或非法项目 ID 会直接失败，不会回退到默认项目。

`--context` 文件示例（必须由人工审核并脱敏，内容会随每条选中轮次的 Trace 上报）：

```json
{
  "inputSummary": "已脱敏的任务输入摘要",
  "outputSummary": "已脱敏的交付物摘要"
}
```

### 幂等、outbox 与重试

- 每条已结束轮次生成一份 `.trace.json`，文件名为 `sha256(projectId, source, runId)`，写入后不会覆盖已有文件。
- `runId` 固定为 `<session-id>-turn-<n>`，重复运行不会改变命中文件；上报复用 `tools/push-trace.py`，成功回执只解析并输出白名单字段 `status`（`created`/`duplicate`）、`id`（可选，字符串且长度/字符受校验）与 `revision`（可选，非负安全整数），其余服务端字段一律丢弃，不会产生重复 Trace，已有人工标注会保留。
- 已结束轮次的 `caseId`、`version`、`title`、步骤、Token、耗时只由该轮事件和该轮实际生效的模型决定。会话之后追加新轮次，或 `session/title`、后续 `model/selection` 发生变化，不会改写旧轮次已生成的 Trace；因此同一 `runId` 重跑不会触发本地内容冲突或服务端 `409`。`version` 只取该轮实际生效的模型（优先该轮 `request/header`，其次该轮 `model/selection`，再其次进入该轮前生效的选择），不会回退到之后轮次的最新模型。
- 上报失败（网络、401/403/409/413/503 等）时，本地 `.trace.json` 留在 outbox 中，命令以非零退出码结束；即使之后会话追加了新轮次、标题或模型变化，重新运行同一 `sync` 命令也会复用旧文件并重试成功。成功上报的文件也会保留在 outbox，便于核对或离线导入。
- 如果同一项目、来源、`runId` 的内容仍发生变化（例如手工修改 `--case`/`--version` 后重跑同一会话），本地采集器不会覆盖已有文件并会报错；服务端对已存在的相同标识但内容不同会返回 `409`，请核对源会话和显式参数，不要手工改写已有 Trace。

## 字段映射

| Trace 字段 | 来源与规则 |
|---|---|
| `source` | 固定 `deepseek-harness` |
| `runId` | `<session-id>-turn-<n>`，其中 `<n>` 必须取 `turn/start` 中存在的合法非负整数 `turn` 编号；缺失或非法（字符串、负数、小数、`null` 等）会让整个会话失败，不再回退顺序号或默认分组 |
| `state` | `turn/end.data.reason.kind` 精确匹配已知值：`completed`/`complete`/`success`/`successful`/`ok`/`done` → `completed`；`interrupted`/`interrupt`/`cancelled`/`canceled`/`cancel`/`aborted`/`abort`/`stopped`/`stop` → `interrupted`；缺失、非字符串或任何其他异常原因 → 保守记为 `failed`（不做子串猜测） |
| `steps` | 严格按该轮事件过滤后，按 `tool/call` 顺序生成 `{stage:"Tool", name, status}`；`tool/result` 通过 `callId` 与 `toolCallId` 配对，`message.isError === true` 记为 `error`，否则为 `ok`；同轮重复 `callId` 按出现顺序一一配对，没有结果的调用记为 `error` |
| `tokens` | 只汇总该轮所有 `assistant/message` 的 `usage.totalTokens`；该轮没有该字段时省略 |
| `durationMs` | 仅当 `turn/start` 与 `turn/end` 都有合法时间戳且结束时间不早于开始时间时，取两者毫秒差；数值时间戳必须是 `0` 到 JavaScript 最大日期范围（`8640000000000000`）内的安全整数毫秒，字符串只接受带时区的完整 ISO-8601 时间（如 `2026-12-18T10:00:00Z` / `+02:00`），短数字字符串（如 `"2026"`）或宽松日期格式不会被当作年份解析；任一缺失、非法或时间倒序时保守省略 |
| `caseId` | 默认取稳定的会话 ID（`session` 事件 ID，缺失时取会话目录名）；不使用可能变化的 `session/title`；`--case` 可显式覆盖 |
| `version` | 默认取该轮实际生效的模型：优先该轮 `request/header`，其次该轮 `model/selection`，再其次进入该轮前生效的选择；`--version` 可显式覆盖 |
| `title` | 自动生成 `DeepSeek Harness · <caseId> · turn <n>`；默认 `caseId` 是会话 ID，因此标题默认不包含会话标题或对话正文 |
| `projectId` | `--project` > `PROJECT_ID` 环境变量 > 配置文件，默认 `default` |

只处理 `turn/start` ~ `turn/end` 之间完整的轮次；尚未结束的轮次不会导出。事件严格按活动轮次窗口收集：`turn/start` 之前或已结束轮次 `turn/end` 之后的事件（含带 `turn` 编号的 Token、工具调用/结果、请求头或模型选择）会被忽略，绝不会挂接到任何轮次；交错轮次中其他轮次的消息、工具结果不会影响当前轮的 Token、状态和步骤；没有匹配轮次的异常 `turn/end` 不会误关闭其他轮次，未知/缺失结束原因的已结束轮次按 `failed` 处理。`--case` / `--version` 是显式覆盖，只改变本次生成的 Trace 字段，不修改原始会话。

本地字段校验与服务端 `app/local-runs.ts`、`app/api/traces/route.ts` 及 PostgreSQL/JSONB 可接受规则保持一致（按 JavaScript UTF-16 长度计算）：`caseId`、`version`、`title`、`source`、`runId` 最长 240，步骤名最长 500，`steps` 最多 5000 项，单份输出最多 5 MiB，`inputSummary`/`outputSummary` 最长 16000；任何要入库的字符串（含工具名、步骤名、摘要与会话派生字段）含有 PostgreSQL/JSONB 不接受的 NUL（`U+0000`）或未配对代理项时都会在本地直接报错，服务端对 `\u0000` 返回 400 而不是触发数据库 503。超长、含控制字符或含无效 Unicode 的显式参数和字段同样在本地直接报错，不会生成服务端必然拒绝的 Trace；`--dry-run` 与真实生成（`--local`/上报）执行同一套完整校验，预演通过的内容实际入库不会因字段字符失败。

会话日志解析失败（无法解压、任意非空行不是有效 JSON/事件对象、事件缺少有效 `type`、`data` 不是对象、重复 `turn/start`、`turn` 编号缺失/非法或 `turn/end` 缺少有效轮号等）时，该会话明确记为失败并以非零退出码结束，不会生成半成品 Trace；错误信息只包含文件名和行号，不回显日志内容。只有轮号合法且匹配当前未结束轮次的 `turn/end` 才能结束对应轮次；合法的错配 `turn/end` 会被忽略而不会误关闭其他轮次。

## 隐私说明

默认只采集元数据和工具名称/状态：

- **绝不上报**：`user/message` 与 `assistant/message` 正文、`system/message` 内容、reasoning/思考内容、`tool/call` 参数、`tool/result` 输出内容，以及会话文件中的其他原始消息文本。
- 默认只上报：来源、运行 ID、结束状态、工具名称与成功/失败状态、Token 合计、耗时、模型名、会话 ID、自动生成的 Trace 标题。
- 会话标题可能由对话内容自动生成，因此默认不上报 `session/title`，`caseId` 默认使用稳定的会话 ID，`title` 默认只包含会话 ID 与轮次号。只有显式传入 `--case` 时才会使用自定义名称；如果该名称可能含敏感信息，请先脱敏。
- 工具名称会出现在 `steps[].name` 中；自定义工具名如含客户信息，请在上报前评估或脱敏。Trace 只进入「Trace 观察」等待人工标注，不会自动写入评测成功的标签。
- 需要评审交付摘要时，不要额外打开正文采集；使用已人工审核脱敏的 `--context review.json`。该机制沿用现有采集器的 `inputSummary` / `outputSummary` 字段，其他字段（包括可能夹带的敏感键）不会被读取或上报；非法 JSON、非对象、空值或超长字段会在本地报错。
- 测试只使用运行时动态压缩的合成 session fixture；不要把真实 `~/.dsh/sessions` 日志、真实 Trace 或真实密钥提交进仓库或写进日志。

## Cloudflare Access 配置

如果实验台域名启用了 Cloudflare Access，浏览器登录策略不适用于脚本上报。请为上报路径配置只允许指定服务令牌的 Service Auth 策略，并在本机设置服务令牌：

1. 在 Cloudflare Zero Trust 创建 Access Service Token，保存仅显示一次的 Client ID 与 Client Secret。
2. 在 Access 应用策略中为 `POST /api/traces`（或相应上报路径）放行该服务令牌；不要使用会跳转到登录页的交互式策略。
3. 通过环境变量或 `dsh-trace init` 配置 `CF_ACCESS_CLIENT_ID` 与 `CF_ACCESS_CLIENT_SECRET`，两项必须同时存在。
4. `tools/push-trace.py` 不会跟随重定向，避免把服务令牌转发到登录页。出现 `301/302/303/307/308` 或 `401/403` 时，请检查服务令牌、策略以及项目接入密钥。

服务令牌和项目接入密钥都属于本机秘密：不要提交到仓库，不要通过聊天或日志明文传播；轮换后同步更新本机配置。`dsh-trace` 与 `push-trace.py` **不向任何输出透传任意服务端响应内容**：成功回执只解析并输出并校验白名单字段 `status`/`id`/`revision`；失败只输出按 HTTP 状态码或异常类型映射的固定错误摘要，绝不打印原始响应体、HTML/纯文本响应、回显字段、对象 key 或子进程原始 stderr/stdout。对任何仍会输出的字符串（如白名单 `id`、错误摘要）仍会做凭据脱敏兜底，覆盖 JSON 单/多次转义、逐字符 `\uXXXX` 转义（大小写十六进制）、HTML 实体转义与嵌套形式，统一替换为 `[REDACTED]`。包含换行/控制字符或无法作为 HTTP 头发送的 token、Client ID、Client Secret 会在发出请求前被拒绝，且不会打印原值。配置文件中的项目密钥与 Access 凭据只会在 `init` 绑定的 origin 上使用；切换 `HARNESS_EVAL_URL` 或配置中的 origin 损坏时需要重新 `init`，损坏的 origin 不会回退使用旧凭据。

## 常见错误

| 现象 / 错误 | 处理 |
|---|---|
| `当前 Node.js 不支持 zstd` 或运行失败 | 升级到 Node.js 24+ 后重试；本地测试同样使用 Node 运行 |
| `未知参数` / `参数 --xxx 缺少值` / `不需要值` | 检查命令和参数拼写，或查看 `node tools/dsh-trace.mjs --help`；严格解析不会在拼写错误时退回到全量上传 |
| `缺少实验台地址` / `缺少项目接入密钥` | 设置 `HARNESS_EVAL_URL`、`TRACE_INGEST_TOKEN`，或运行 `node tools/dsh-trace.mjs init`；环境变量优先于配置文件 |
| `配置文件中的凭据绑定于 ...` | 当前 `HARNESS_EVAL_URL` 与 `init` 时的 origin 不同；重新运行 `init` 保存新地址凭据，或通过环境变量显式提供 `TRACE_INGEST_TOKEN`（及需要的 `CF_ACCESS_*`）。旧凭据不会被发送到新服务器 |
| `配置文件中的 origin 已损坏` | 配置中的 `origin`/`credentialOrigin` 不是合法的 `scheme://host[:port]`；不会回退到 `url` 或旧凭据，请重新运行 `init` 并重新提供凭据 |
| `包含换行或控制字符` / `包含无法发送的字符` | 重新配置合法的项目密钥或 Access 凭据；错误输出不会回显原值 |
| `Cloudflare Access 服务令牌需要同时设置...` | `CF_ACCESS_CLIENT_ID` 与 `CF_ACCESS_CLIENT_SECRET` 必须成对配置 |
| `找不到会话` / `目录中没有 session.v4.jsonl.zstd` | 确认 `--session` 的 ID 或路径正确，或检查 `DSH_HOME` 是否指向正确的 `~/.dsh` |
| `无法解压会话文件` / `第 N 行不是有效 JSON` / `第 N 行不是有效事件对象` | 会话文件损坏或未写完；该会话会明确失败且不会生成半成品 Trace，检查源文件或重新生成会话日志，不要提交真实会话数据 |
| `项目 ID 只能包含...` / `项目 ID 不能超过 240 个字符` | 使用单个安全路径段作为项目 ID，避免默认 outbox 被写到预期目录之外 |
| `--context` 相关校验错误 | `--context` 必须是 JSON 对象；存在的 `inputSummary`/`outputSummary` 必须是非空字符串、不超过 16000 个 UTF-16 字符且不含 NUL（`U+0000`）或未配对代理项；其他字段会被忽略 |
| 没有任何导出项 | 当前会话还没有 `turn/end`（轮次未结束），或都被 `--since` 过滤（缺少合法 `turn/end` 时间戳的轮次在 `--since` 下按保守策略跳过）；可先用 `--dry-run --json` 查看 |
| `HTTP 401` / `HTTP 403` / 跳转到登录页 | 核对项目接入密钥是否已轮换，以及 Access 服务令牌和策略；检查是否配置到了错误的项目 |
| `HTTP 409` | 同一项目、来源、运行 ID 已有不同内容；保留原 Trace 和人工标注，核对是否手工修改了 `--case`/`--version` 或源会话事件。追加轮次、会话标题或后续模型变化不会再导致旧轮次 409 |
| `HTTP 413` | 单条 Trace 超过 5 MiB 或工作区达到约 10 MiB 容量上限；按会话分批同步或整理工作区后重试 |
| `HTTP 503` / 连接失败 | 服务或数据库暂不可用；本地文件已保留在 outbox，恢复后重新运行同一 `sync` 命令重试 |
| `python3` 找不到 | 安装 Python 3.9+ 并确保 `python3` 在 `PATH` 中；采集和上报脚本只使用标准库 |
| 配置文件权限或写入失败 | 确认目标配置目录可写；默认专用目录或 `--config` 新建的专用目录会设为 0700，已有自定义/共享目录权限保持不变，配置文件设为 0600；不要手动把密钥写进仓库 |

## 本地回归与手工验证

```bash
node --test tests/dsh-trace.test.mjs
node --test tests/*.test.mjs
python3 -B -m unittest discover -s tests
pnpm typecheck
pnpm lint
```

测试使用 Node 运行时压缩的合成 `session.v4.jsonl.zstd`，覆盖多轮切分、只导出已结束轮次、成功/失败工具、Token/耗时、`runId` 幂等、隐私字段不进入输出、`--local` 输出结构、`--context` 校验与上报失败重试；以及严格参数拒绝（空值、未知/变体/重复参数、`--dry-run`/`--local` 不可被覆盖、`init` 拒绝命令行明文密钥参数且不回显）、`--local`/`--dry-run` 零网络请求、多工作区 `--all`、对抗性模拟服务端响应（逐字符 `\uXXXX`/大小写/多次 JSON 转义、JSON 键注入、白名单外字段与非法 `id`/`revision`/`status` 类型、HTML/纯文本成功与错误响应）下成功回执只输出白名单字段且终端/`--json`/直接 `push-trace.py` 都不泄露凭据、失败只输出固定 HTTP/异常摘要、子进程原始 stderr/stdout 含凭据也不会输出、含换行凭据拒绝、跨 origin 凭据隔离、损坏配置 origin 安全失败不复用旧凭据并可重新 `init` 修复、默认配置目录 0700 且自定义共享目录权限不变、追加重跑稳定幂等（本地冲突与 HTTP 409 场景）、失败后追加日志重试、交错轮次/轮次窗口外事件（turn/start 前与 turn/end 后）不污染 Token/工具/状态、重复工具 ID/缺失时间戳/异常 `turn/end` 原因保守处理、严格时间戳单位与合理范围（短数字字符串不按年份解析、合法 ISO-8601 正确计算耗时）、非法 turn 编号与事件结构整会话拒绝、损坏日志不生成半成品 Trace、`--dry-run` 与真实生成一致的字段/步骤数/大小/NUL 校验、项目 ID 路径校验、Unicode 长字段与服务端长度一致。

手动端到端检查 `tests/check-ingestion.py` 也包含 DSH 路径：运行时用 Node 生成 zstd 压缩的合成会话日志，经 `dsh-trace.mjs sync -> collect-trace.py -> push-trace.py -> /api/traces` 写入临时 NAS 模式实例的 PostgreSQL，并验证重复上报幂等与人工标注保留。

可以用本机真实会话做只读手工验证（不要把真实数据写入仓库或提交）：

```bash
node tools/dsh-trace.mjs sync --session <真实会话路径> --local --project default --outbox /tmp/dsh-check --dry-run --json
node tools/dsh-trace.mjs sync --session <真实会话路径> --local --project default --outbox /tmp/dsh-check
# 检查完成或分享结果前删除临时目录
rm -rf /tmp/dsh-check
```

解析后得到标准 `harness.local-run/v1` 的 `.trace.json`，可以在浏览器中通过「本地 Agent 接入」连接目录导入，或在上报成功后刷新项目页面查看；新记录进入「Trace 观察」等待人工确认和标注。
