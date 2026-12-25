export function createDiagnosticsDraft(content: string, summary: string, repository: string, title: string) {
  // 插在版本、运行环境和窗口统计之后。服务端已脱敏，供用户复制的原文不裁剪。
  const sections = content.split("\n\n");
  if (summary) sections[0] += "\n" + summary;
  const full = sections.join("\n\n");
  const prefix = repository + "/issues/new?title=" + encodeURIComponent(title) + "&body=";
  // 服务端限长可能切在代理对之间，替换孤立代理项，以免编码失败。
  const link = (text: string) => prefix + encodeURIComponent(("```\n" + text + "\n```\n\n问题描述（可补充）：").replace(/[\uD800-\uDFFF]/gu, "�"));
  // ACT: 无法从 WebView 回读系统浏览器地址。正文上限 6000 字符，外部链接按编码后 2000 字符保守估算。
  const fits = (text: string) => text.length <= 6000 && link(text).length <= 2000;
  if (fits(full)) return { url: link(full), copy: "" };

  // 先保留环境、帧统计和最慢几次，再交替取最新轨迹和供应商。仅选择完整行，明确提示截断。
  let brief = "预填已截断，可在客户端复制完整日志。";
  function append(line: string) {
    const next = brief + "\n" + line;
    if (fits(next)) brief = next;
  }
  for (const line of sections[0].split("\n")) append(line);
  const trail = sections[1]?.split("\n").slice(1).reverse() ?? [];
  const providers = sections[2]?.split("\n").slice(1) ?? [];
  for (let i = 0; i < Math.max(trail.length, providers.length); i++) {
    if (trail[i]) append("轨迹 " + trail[i]);
    if (providers[i]) append("供应商 " + providers[i]);
  }
  return { url: link(brief), copy: full };
}
