type Env = {
  DIAGNOSTICS_KEY: string;
  // 诊断日志存入 KV，不再走 GitHub Issue，也不需要 GitHub 令牌。
  LOGS: {
    put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  };
  reportLimiter: { limit(input: { key: string }): Promise<{ success: boolean }> };
};

const logHeader = "Toonflow 诊断日志\n";
const maxRequestBytes = 256 * 1024;
const maxLogLength = 60000;
// 日志在 KV 里保留 30 天，到期自动删除。
const logTtlSeconds = 30 * 24 * 60 * 60;

// 按实际字节数限制分块请求，避免缺少 Content-Length 时读入过大的正文。
async function readReport(request: Request) {
  if (Number(request.headers.get("Content-Length")) > maxRequestBytes) return 413;
  if (!request.body) return 400;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxRequestBytes) {
        await reader.cancel();
        return 413;
      }
      text += decoder.decode(value, { stream: true });
    }
    const { version, log } = JSON.parse(text + decoder.decode());
    if (typeof version !== "string" || !/^(?:未知|[0-9a-zA-Z][0-9a-zA-Z.+_-]{0,63})$/.test(version)) return 400;
    if (typeof log !== "string" || !log.startsWith(logHeader) || !log.slice(logHeader.length).trim()) return 400;
    return { version, log };
  } catch {
    return 400;
  }
}

function clippedLog(log: string) {
  // 与旧 Issue 方案一致保留前 60,000 个 UTF-16 码元；截断时清理残缺的代理对。
  const clipped = log.length > maxLogLength;
  const text = log.slice(0, maxLogLength).replace(/[\uD800-\uDFFF]/gu, "�");
  return clipped ? text + "\n\n日志过长，以上内容已截断。" : text;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // 桌面 WebView 通过本机随机端口访问，预检不消耗提交次数。
    const origin = request.headers.get("Origin");
    const headers = new Headers({ "Cache-Control": "no-store", Vary: "Origin" });
    const reply = (status: number) => Response.json({ success: status === 201 }, { status, headers });
    if (new URL(request.url).pathname !== "/report") return reply(404);
    if (origin) {
      if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(origin)) return reply(403);
      headers.set("Access-Control-Allow-Origin", origin);
    }
    if (request.method === "OPTIONS") {
      headers.set("Access-Control-Allow-Methods", "POST");
      headers.set("Access-Control-Allow-Headers", "Content-Type, X-Diagnostics-Key");
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") return reply(405);
    if (!env.DIAGNOSTICS_KEY || env.DIAGNOSTICS_KEY === "replace-before-deploy" || !env.LOGS) return reply(503);
    if (request.headers.get("X-Diagnostics-Key") !== env.DIAGNOSTICS_KEY) return reply(403);
    if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return reply(415);

    // 只用 Cloudflare 注入的地址限流，不写进日志。
    const key = request.headers.get("CF-Connecting-IP") || "unknown";
    // 限流服务异常时停止转发，仍让客户端收到可识别的失败响应。
    try {
      const { success } = await env.reportLimiter.limit({ key });
      if (!success) return reply(429);
    } catch {
      return reply(503);
    }
    const report = await readReport(request);
    if (typeof report === "number") return reply(report);

    // 写入 KV：key 带接收时间方便按时间列举，随机后缀避免同一秒内互相覆盖。
    const receivedAt = new Date().toISOString();
    const suffix = crypto.randomUUID().slice(0, 8);
    try {
      await env.LOGS.put(
        "log/" + receivedAt + "-" + suffix,
        JSON.stringify({ version: report.version, receivedAt, log: clippedLog(report.log) }),
        { expirationTtl: logTtlSeconds },
      );
      return reply(201);
    } catch {
      // KV 写入失败只回 502，不把内部错误细节透给客户端。
      return reply(502);
    }
  },
};
