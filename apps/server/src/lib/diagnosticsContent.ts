// core.ts 会把 routes 下的每个 .ts 文件注册为接口，因此将零依赖的诊断工具放在 lib。

// 先脱敏再截断，避免截断后只留下半截密钥。外部文本不能另起一行伪造日志。
function safeText(value: string) {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/(?:sk-|yhbal_|Bearer\s+)[a-z0-9._~+/=-]+/gi, "***")
    .replace(/(?:apiKey|balanceToken)["']?\s*[:=]\s*["']?[^\s"',}]+/gi, "***")
    .slice(0, 300);
}

const trail: string[] = [];
let cursor = 0;

// 环形缓冲只写入脱敏后的完成记录，路径不保留查询参数、编码内容或疑似令牌的长串。
export function recordTrail(method: string, path: string, status: number) {
  const pathname = path.split(/[?#]/, 1)[0].split("/")
    .map(part => part.includes("%") || /[a-z0-9._~-]{24,}/i.test(part) ? "***" : safeText(part))
    .join("/").slice(0, 240);
  trail[cursor] = `${new Date().toISOString()} ${safeText(method)} ${pathname} ${status}`;
  cursor = (cursor + 1) % 50;
}

export function listTrail() {
  return trail.slice(cursor).concat(trail.slice(0, cursor)).slice(-20);
}

type DiagnosticsInput = {
  exportedAt: string;
  appVersion?: string;
  commit?: string;
  system: string;
  runtime: string;
  updateSource: string;
  providers: { id: string; label?: string; version?: string; models: unknown[]; loadError?: string }[];
  configs: Record<string, Record<string, unknown>>;
  trail: string[];
  windowSummary?: string;
};

// 由调用方提供时间、环境与轨迹。配置不序列化，连没有标准前缀的凭据也从外部文本中剔除。
export function buildDiagnosticsContent(input: DiagnosticsInput) {
  const secrets = Object.values(input.configs).flatMap(config => [config?.apiKey, config?.balanceToken])
    .filter((value): value is string => typeof value === "string" && !!value.trim());
  function redact(value: string) {
    for (const secret of secrets) value = value.replaceAll(secret.trim(), "***");
    return safeText(value);
  }

  return [
    "Toonflow 诊断日志",
    `导出时间：${safeText(input.exportedAt)}`,
    `应用版本：${safeText(input.appVersion?.trim() || "未知")}`,
    `commit：${safeText(input.commit?.trim() || "未知（构建未注入）")}`,
    `系统：${safeText(input.system)}`,
    `运行时：${safeText(input.runtime)}`,
    `更新源设置：${redact(input.updateSource)}`,
    // 窗口与前端性能摘要合计不超过约一千字，沿用原脱敏规则。
    ...(input.windowSummary ? [redact(input.windowSummary).slice(0, 180)] : []),
    "",
    "最近操作轨迹：",
    ...input.trail.slice(-20).map(redact),
    "",
    "媒体供应商：",
    ...input.providers.map(provider => {
      const config = input.configs[provider.id] ?? {};
      const error = provider.loadError ? `，加载错误：${redact(provider.loadError)}` : "";
      return `- ${redact(provider.id)}（${redact(provider.label ?? "")}）v${redact(provider.version || "?")}，模型 ${provider.models.length} 个，API Key ${config.apiKey ? "已填写" : "未填写"}，只保留SD ${config.onlySd === true ? "开" : "关"}${error}`;
    }),
    "",
    "说明：本日志不含 API Key、提示词与项目内容。把此文件发给维护者即可排查。",
  ].join("\n");
}
