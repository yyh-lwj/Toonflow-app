const diagnosticsRelay = {
  url: "https://toonflow-diagnostics.yyh-lwj.workers.dev/report",
  // 共享密钥随客户端分发，只能防止简单滥用。GitHub 令牌仅保存在 Worker 中。
  key: "847ef3330b2b8d0fd8a7aaf8b8c3aab27f181e9546f80f7dc80af5a90cf7e322",
  timeout: 15000,
};

export async function sendDiagnostics(version: string, log: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), diagnosticsRelay.timeout);
  try {
    // 仅提交脱敏正文和版本，不转发桌面请求头、凭据或来源页面地址。
    const response = await fetch(diagnosticsRelay.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Diagnostics-Key": diagnosticsRelay.key },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      body: JSON.stringify({ version, log }),
      signal: controller.signal,
    });
    if (response.status === 429) throw new Error("提交过于频繁，请稍后再试");
    if (response.status === 413) throw new Error("诊断日志过大，无法发送");
    if (response.status === 504) throw new Error("发送超时，无法确认是否提交成功");
    if (response.status !== 201 || (await response.json())?.success !== true) {
      throw new Error("诊断日志发送失败，请稍后再试");
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error("发送超时，无法确认是否提交成功");
    if (error instanceof TypeError || error instanceof SyntaxError) throw new Error("诊断日志发送失败，请检查网络或稍后再试");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
