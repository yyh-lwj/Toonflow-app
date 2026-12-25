import chengfengdu from "../providers/chengfengdu";
import yunhui from "../providers/yunhuiApi";
import { buildDiagnosticsContent, listTrail, recordTrail } from "../apps/server/src/lib/diagnosticsContent";

let passed = 0;
let failed = 0;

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

console.log("最小回归汇总", "PASS", passed, "FAIL", failed);
if (failed) process.exitCode = 1;
