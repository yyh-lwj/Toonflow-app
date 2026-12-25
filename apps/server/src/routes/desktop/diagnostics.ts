import { Router } from "express";
import conf from "@/utils/conf";
import { success } from "@/lib/responseFormat";
import { listMediaProviders } from "@/utils/media/provider";
import { buildDiagnosticsContent, listTrail } from "@/lib/diagnosticsContent";

const router = Router();

// 只使用本次运行的版本和构建注入的提交号，不从开发目录猜测安装包来源。
export default router.post("/", async (req, res) => {
  const settings = conf.get("settings", {}) as Record<string, unknown>;
  const content = buildDiagnosticsContent({
    exportedAt: new Date().toISOString(),
    appVersion: req.app.locals.appVersion,
    commit: process.env.TOONFLOW_COMMIT?.trim() || process.env.GIT_COMMIT,
    system: `${process.platform} ${process.arch}`,
    runtime: `Bun ${typeof Bun !== "undefined" ? Bun.version : "未知"} / Node ${process.version}`,
    updateSource: typeof settings.desktopUpdateSource === "string" ? settings.desktopUpdateSource : "默认",
    providers: await listMediaProviders().catch(() => []),
    configs: (settings.mediaProviderConfigs ?? {}) as Record<string, Record<string, unknown>>,
    trail: listTrail(),
  });
  res.set("Cache-Control", "no-store");
  res.json(success({ fileName: `toonflow-diagnostics-${Date.now()}.txt`, content }));
});
