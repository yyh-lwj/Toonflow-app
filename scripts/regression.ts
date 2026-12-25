import chengfengdu from "../providers/chengfengdu";
import yunhui from "../providers/yunhuiApi";
import { buildDiagnosticsContent, listTrail, recordTrail } from "../apps/server/src/lib/diagnosticsContent";
import { appVersion } from "../appVersion";
import appVersionSource from "../appVersion.ts" with { type: "text" };

let passed = 0;
let failed = 0;
let skipped = 0;

// 单项失败继续检查其他链路，只输出断言名称，避免把请求或供应商异常原文带到日志。
function assert(condition: unknown, name: string) {
  if (condition) {
    passed++;
    console.log("PASS", name);
  } else {
    failed++;
    console.error("FAIL", name);
  }
}

function throws(fn: () => unknown, name: string) {
  try {
    fn();
    assert(false, name);
  } catch {
    assert(true, name);
  }
}

// 运行时拼接无效凭据，所有请求都交给本地模拟，报价接口固定失败以验证备用价。
const fakeKey = ["sk", "offline".repeat(4)].join("-");
const fakeToken = ["yhbal", "offline".repeat(4)].join("_");
function context(config: { apiKey?: string; balanceToken?: string; onlySd?: boolean }, fetchMock = async (_url: string) => new Response(null, { status: 503 })) {
  return {
    config,
    signal: new AbortController().signal,
    tool: {
      fetch: fetchMock as typeof fetch,
      hash: Bun.hash,
      errorMessage: String,
    },
  };
}

const imageId = "gpt-image-2.6-sunburst-s2";
const videoId = "seedance_v2.6";
const catalog = { data: [
  {
    id: videoId, modality: "video",
    capabilities: {
      duration: { options: [5, 10] }, resolutions: ["720p", "1080p"],
      duration_by_resolution: { "1080p": { min: 5, max: 5 } },
    },
  },
  { id: imageId, modality: "image" },
] };

function models(onlySd?: boolean) {
  const result = chengfengdu.transformModels.call(context({ onlySd }), catalog) as {
    data: { id: string; type: string; modelInfo: { durationResolutionMap?: { resolution: string[]; duration: number[] }[] } }[];
  };
  return result.data;
}

const all = models();
const rows = all.find(item => item.id === videoId && item.type === "video")?.modelInfo.durationResolutionMap;
assert(rows?.some(row => row.resolution.includes("720p") && row.duration.join() === "5,10")
  && rows.some(row => row.resolution.includes("1080p") && row.duration.join() === "5"), "乘风渡按分辨率拆分视频时长");
assert(all.some(item => item.id === imageId && item.type === "image"), "乘风渡默认保留图片模型");
const sd = models(true);
assert(sd.length === 1 && sd[0].id === videoId, "onlySd 开启后过滤图片并保留 SD 视频");

const offline = context({ apiKey: fakeKey });
for (const n of [1, 3]) {
  const image = await chengfengdu.getPrice.call(offline, { type: "image", model: imageId, prompt: "", n }).catch(() => null);
  assert(image?.totalAmount === n && image.price.includes("积分"), "乘风渡空提示词图片按每张 1 积分计费 × " + n);
}
const video = { type: "video", prompt: "", duration: 5, resolution: "720p", ratio: "16:9" } as const;
const quote = await chengfengdu.getPrice.call(offline, { ...video, model: videoId }).catch(() => null);
assert(quote?.price || quote?.tips, "乘风渡空提示词视频有报价或提示");
const fallback = await yunhui.getPrice.call(offline, { ...video, model: "按秒-seedance-2.6" }).catch(() => null);
assert(fallback?.price, "云绘空提示词视频有内置备用价");

// 即使已有生成用 Key，也必须明确提示补填只读余额令牌。
const missing = await yunhui.getBalance.call(offline).catch(error => error instanceof Error ? error.message : String(error));
const hint = typeof missing === "string" ? missing : JSON.stringify(missing);
assert(/[\u4e00-\u9fff]/.test(hint) && /令牌|token|yhbal_|只读/i.test(hint), "云绘缺少余额令牌给出中文提示");
const account = context({ balanceToken: fakeToken }, async url => {
  if (new URL(url).pathname !== "/api/account/balance") return new Response(null, { status: 404 });
  return Response.json({ success: true, data: { balance: "10.250000", currency: "USD" } });
});
const balance = await yunhui.getBalance.call(account).catch(() => null);
assert(balance?.balance === 10.25 && balance.unit === "元", "云绘余额原值直返 10.25 元");

// 跨过缓冲区上限再导出，核对顺序、查询串剥离和日志脱敏。
for (let i = 1; i <= 55; i++) recordTrail("POST", "/api/session/" + i + "?prompt=hiddenQuery", 200);
recordTrail("GET", "/api/media/" + fakeToken, 403);
const trail = listTrail();
assert(trail.length === 20 && trail[0].endsWith("POST /api/session/37 200") && trail.at(-1)?.endsWith("GET /api/media/*** 403"),
  "环形缓冲按完成顺序返回最近 20 条");
const input = {
  exportedAt: new Date().toISOString(), system: "本地", runtime: "Bun", updateSource: "默认",
  providers: [{ id: "example", models: [], loadError: fakeKey + "\n" + fakeToken + " Bearer hiddenBearer " + "字".repeat(300) + "尾部" }],
  configs: { example: { apiKey: fakeKey, balanceToken: fakeToken } },
  trail,
};
const content = buildDiagnosticsContent({ ...input, appVersion: "1.2.3", commit: "abcd1234" });
assert(content.includes("应用版本：1.2.3") && content.includes("commit：abcd1234") && content.includes("最近操作轨迹") && content.includes(trail[0]),
  "诊断日志包含版本、commit 和轨迹");
assert(![fakeKey, fakeToken, "hiddenBearer", "hiddenQuery", "尾部"].some(value => content.includes(value))
  && content.includes("加载错误：*** *** ***"), "诊断日志去除凭据和查询串，错误单行截断");
const unknown = buildDiagnosticsContent(input);
assert(unknown.includes("应用版本：未知") && unknown.includes("commit：未知（构建未注入）"), "缺失构建信息时明确标注未知");

// 零依赖校验 appVersion.ts 格式与默认字面量（供工作流与 CircleCI 动态解析）。
const defaultMatch = appVersionSource.match(/\|\|\s*["'](\d+\.\d+\.\d+)["']/);
assert(/^\d+\.\d+\.\d+$/.test(appVersion) && Boolean(defaultMatch?.[1]), "appVersion.ts 格式与默认版本字面量有效");

// CI 环境（CI=true）下导入失败直接判 FAIL；仅本地零依赖环境缺少工作区包时标记 SKIP。
const isCi = process.env.CI === "true";
let macAppUpdater: typeof import("../apps/desktop/src/update/macAppUpdater") | undefined;
try {
  macAppUpdater = await import("../apps/desktop/src/update/macAppUpdater");
} catch (error) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : String(error);
  if (!isCi && (code === "ERR_MODULE_NOT_FOUND" || /Cannot find (?:package|module)/i.test(message))) {
    skipped++;
    console.log("SKIP macOS 热更新纯函数回归（缺少 @toonflow/file 等工作区依赖）");
  } else {
    failed++;
    console.error("FAIL 加载 macAppUpdater 失败");
  }
}

if (macAppUpdater) {
  const { isAppTranslocated, isSafeAppBundlePath, validateTarMembers, validateTarVerboseListing } = macAppUpdater;
  assert(
    isAppTranslocated("/private/var/folders/aa/bb/T/AppTranslocation/1234/d/Toonflow.app")
      && !isAppTranslocated("/Applications/Toonflow.app"),
    "macAppUpdater 准确识别 AppTranslocation 路径",
  );
  assert(
    isSafeAppBundlePath("/Applications/Toonflow.app")
      && isSafeAppBundlePath("/Users/alice/Applications/toonflow.app")
      && !isSafeAppBundlePath("/Toonflow.app")
      && !isSafeAppBundlePath("/System/Applications/Toonflow.app")
      && !isSafeAppBundlePath("/Applications/Toonflow.app/")
      && !isSafeAppBundlePath("/Applications/../Toonflow.app")
      && !isSafeAppBundlePath("/Applications/.hidden.app")
      && !isSafeAppBundlePath("/Applications/notBundle"),
    "macAppUpdater 严格限制安全 .app 路径",
  );
  assert(
    validateTarMembers("toonflow.app/\ntoonflow.app/Contents/Info.plist\n") === "toonflow.app"
      && validateTarMembers("./toonflow.app/Contents/MacOS/launcher\n", "toonflow.app") === "toonflow.app",
    "macAppUpdater 接受单一合法 .app tar 条目",
  );
  throws(() => validateTarMembers(""), "macAppUpdater 拒绝空 tar 清单");
  throws(() => validateTarMembers("../evil\n"), "macAppUpdater 拒绝上级穿越 tar 条目");
  throws(() => validateTarMembers("/etc/passwd\n"), "macAppUpdater 拒绝绝对路径 tar 条目");
  throws(() => validateTarMembers("toonflow.app/../../evil\n"), "macAppUpdater 拒绝嵌套 .. 穿越");
  throws(() => validateTarMembers("a.app/\nb.app/\n"), "macAppUpdater 拒绝多根目录 tar");
  throws(() => validateTarMembers("toonflow.app//Contents\n"), "macAppUpdater 拒绝双斜杠 tar 路径");
  throws(() => validateTarMembers("other.app/\n", "toonflow.app"), "macAppUpdater 拒绝名称不匹配应用");
  validateTarVerboseListing([
    "drwxr-xr-x@ 0 root wheel 0 Dec 25 10:00 toonflow.app/",
    "-rwxr-xr-x+ 0 root wheel 123 Dec 25 10:00 toonflow.app/Contents/MacOS/launcher",
    "lrwxr-xr-x 0 root wheel 0 Dec 25 10:00 toonflow.app/Contents/Link -> Info.plist",
  ].join("\n"));
  assert(true, "macAppUpdater 放行合法文件/目录/软链接权限行");
  throws(() => validateTarVerboseListing("hrwxr-xr-x 0 root wheel 0 Dec 25 10:00 a link to b"), "macAppUpdater 拒绝 tar 硬链接");
  throws(() => validateTarVerboseListing("crw-r--r-- 0 root wheel 0, 0 Dec 25 10:00 dev/null"), "macAppUpdater 拒绝 tar 设备节点");
  throws(() => validateTarVerboseListing("prw-r--r-- 0 root wheel 0 Dec 25 10:00 toonflow.app/fifo"), "macAppUpdater 拒绝 tar 管道");
  throws(() => validateTarVerboseListing("-rwsr-xr-x 0 root wheel 100 Dec 25 10:00 toonflow.app/suid"), "macAppUpdater 拒绝 setuid 权限");
}

console.log("最小回归汇总", "PASS", passed, "FAIL", failed, "SKIP", skipped);
if (failed) process.exitCode = 1;
