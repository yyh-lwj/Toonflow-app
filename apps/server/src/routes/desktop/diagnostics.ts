import { Router } from "express";
import conf from "@/utils/conf";
import { success } from "@/lib/responseFormat";
import { listMediaProviders } from "@/utils/media/provider";

const router = Router();

// ACT: 导出诊断日志供用户发给维护者排查；只含版本、系统与供应商元数据，绝不包含 API Key 等密钥。
export default router.post("/", async (_req, res) => {
  const settings = conf.get("settings", {}) as Record<string, unknown>;
  const configs = (settings.mediaProviderConfigs ?? {}) as Record<string, Record<string, unknown>>;
  const providers = await listMediaProviders().catch(() => []);
  const lines = [
    "Toonflow 诊断日志",
    `导出时间：${new Date().toISOString()}`,
    `系统：${process.platform} ${process.arch}`,
    `运行时：Bun ${typeof Bun !== "undefined" ? Bun.version : "未知"} / Node ${process.version}`,
    `更新源设置：${typeof settings.desktopUpdateSource === "string" ? settings.desktopUpdateSource : "默认"}`,
    "",
    "媒体供应商：",
    ...providers.map((provider: Record<string, unknown>) => {
      const config = configs[String(provider.id)] ?? {};
      const models = Array.isArray(provider.models) ? provider.models.length : 0;
      return `- ${provider.id}（${provider.label ?? ""}）v${provider.version || "?"}，模型 ${models} 个，API Key ${config.apiKey ? "已填写" : "未填写"}，只保留SD ${config.onlySd === true ? "开" : "关"}${provider.loadError ? `，加载错误：${provider.loadError}` : ""}`;
    }),
    "",
    "说明：本日志不含 API Key、提示词与项目内容。把此文件发给维护者即可排查。",
  ];
  res.set("Cache-Control", "no-store");
  res.json(success({ fileName: `toonflow-diagnostics-${Date.now()}.txt`, content: lines.join("\n") }));
});
