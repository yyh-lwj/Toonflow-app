# 诊断日志中转服务

中转服务已部署，客户端已配置上报地址 `https://toonflow-diagnostics.yyh-lwj.workers.dev/report`，并在 `apps/web/src/lib/diagnosticsRelay.ts` 中内嵌共享密钥。构建时无需注入密钥。

桌面用户确认后，客户端将脱敏日志提交到 `POST /report`。Worker 校验共享密钥并限流后，把日志写入 Cloudflare KV（命名空间 `toonflow-diagnostics-logs`，id `a2f9b333d5a74b5b9e4bb29e7003c9ab`，绑定名 `LOGS`），保留 30 天到期自动删除。旧的 GitHub Issue 投递方案已废弃，不再需要 GitHub 令牌，也不需要域名或邮件。Worker 不记录请求正文与密钥。

KV 里每条日志的 key 形如 `log/2026-12-30T09:00:00.000Z-<随机后缀>`，value 是 JSON：`{"version": "...", "receivedAt": "...", "log": "..."}`，日志保留前 60,000 个 UTF-16 码元，过长会注明截断。

## 读取日志

维护者用 Cloudflare API 读取（需要有该账号 Workers KV 读权限的凭据）：

- 列出日志 key：`GET /accounts/{account_id}/storage/kv/namespaces/a2f9b333d5a74b5b9e4bb29e7003c9ab/keys?prefix=log/`
- 读取单条：`GET /accounts/{account_id}/storage/kv/namespaces/a2f9b333d5a74b5b9e4bb29e7003c9ab/values/{key}`（key 需 URL 编码）

也可以在 Cloudflare 控制台的 Workers KV 页面里查看 `toonflow-diagnostics-logs` 命名空间。

## 部署到新环境

1. 生成一个随机共享密钥，例如使用密码管理器生成 64 位十六进制字符串。创建一个 KV 命名空间，把 id 填进 `wrangler.jsonc` 的 `kv_namespaces`。
2. 使用 Wrangler 4.36.0 或更高版本。核对 `wrangler.jsonc` 中的 Worker 名称和限流命名空间 `73421`，避免与账号内其他服务冲突。

   ```sh
   cd workers/diagnosticsRelay
   npx wrangler login
   npx wrangler kv namespace create toonflow-diagnostics-logs
   npx wrangler deploy
   npx wrangler secret put DIAGNOSTICS_KEY
   ```

   第一次部署会输出 Worker 地址。secret 配齐前，提交请求返回 503。后续修改代码或绑定时在此目录重新执行 `npx wrangler deploy`；注意通过 API 上传脚本时要在 metadata 的 bindings 里带上 `LOGS`（kv_namespace）、`reportLimiter`（ratelimit）和 `DIAGNOSTICS_KEY`（secret_text，`keep_bindings: ["secret_text"]` 可保留已有 secret），漏带会把绑定覆盖丢。

3. 在 `apps/web/src/lib/diagnosticsRelay.ts` 中，将 `diagnosticsRelay.url` 设为新环境的 HTTPS 地址，保留末尾的 `/report`。将 `diagnosticsRelay.key` 设为与 Worker 的 `DIAGNOSTICS_KEY` 一致的值，重新构建客户端。

共享密钥会随客户端分发，只能拦截简单滥用。更换它时需要同步更新客户端。

## 接口与排查

- 请求使用 `application/json`，携带 `X-Diagnostics-Key`。正文只有 `version` 和 `log`，日志首行为「Toonflow 诊断日志」。跨域预检允许本机 HTTP 页面，端口可变。
- 整个请求体最多 256 KiB。每个 IP 在每个 Cloudflare 站点约限 3 次/分钟，计数在各站点独立生效。
- 写入 KV 成功时客户端收到 201 和 `{"success":true}`。403 表示来源或共享密钥不符，413 表示请求过大，429 表示触发限流，503 表示配置缺失（密钥未配或 KV 未绑定）或限流服务异常，502 表示 KV 写入失败。
- 客户端本地生成和对外发送各限 15 秒。超时后日志可能已经写入，客户端不会自动重发；再次提交前可由维护者按时间在 KV 里核对。
