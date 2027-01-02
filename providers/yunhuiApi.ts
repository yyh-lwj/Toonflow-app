// 云绘API · Toonflow 视频供应商。可通过「获取模型」拉取账号可用列表，并支持配套更新小工具同步参数与价格。
type VideoMode =
  | "singleImage"
  | "startEndRequired"
  | "endFrameOptional"
  | "startFrameOptional"
  | "text"
  | (`${"video" | "image" | "audio"}Reference:${number}`)[];

type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type MediaAsset = MediaInput & { mediaType: "image" | "video" | "audio" };
type ProviderTaskValue = null | boolean | number | string | ProviderTaskValue[] | { [key: string]: ProviderTaskValue };
type ProviderTaskData = { [key: string]: ProviderTaskValue };

interface ProviderPrice {
  price: string;
  tips: string;
  totalAmount?: number;
}

interface ProviderPriceReference {
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  duration?: number;
  frameRate?: number;
}

type ProviderPriceRequest =
  | ({
      type: "video";
      images?: ProviderPriceReference[];
      videos?: ProviderPriceReference[];
      audios?: ProviderPriceReference[];
      firstFrame?: ProviderPriceReference;
      lastFrame?: ProviderPriceReference;
    } & Omit<VideoRequest, "images" | "videos" | "audios" | "firstFrame" | "lastFrame">)
  | {
      type: "image" | "audio";
      model: string;
      [key: string]: unknown;
    };

interface ProviderContext {
  config: { apiKey?: string; balanceToken?: string; onlySd?: boolean };
  signal?: AbortSignal;
  saveTaskData?: (data: ProviderTaskData) => Promise<void>;
  tool: {
    fetch: typeof globalThis.fetch;
    errorMessage(value: unknown): string;
  };
}

interface ProviderBalance {
  balance: number;
  unit: string;
  keyBalance?: number | null;
  totalConsumption?: number;
  totalRecharge?: number;
}

interface VideoRequest {
  model: string;
  prompt: string;
  mode?: VideoMode;
  images?: MediaInput[];
  videos?: MediaInput[];
  audios?: MediaInput[];
  firstFrame?: MediaInput;
  lastFrame?: MediaInput;
  duration?: number;
  ratio?: string;
  resolution?: string;
  generateAudio?: boolean;
  watermark?: boolean;
  other?: Record<string, unknown>;
}

interface ModelSpec {
  durations: number[];
  resolutions: string[];
  defaultResolution?: string;
  defaultDuration?: number;
  defaultRatio?: string;
  maxImages: number;
  maxVideos: number;
  maxAudios: number;
  maxTotalAssets?: number;
  maxAudioVideoAssets?: number;
  ratios: string[];
  maxSeconds?: Record<string, number>;
  // 2027-01-02（3.1.25）：带任意参考图/视频/音频时的最长允许秒数（如 ss-速刷-MAGI-2 纯文本 4–30 秒、带图/音频 4–25 秒）。
  maxDurationWithReference?: number;
  urlFields?: boolean;
  httpsOnly?: boolean;
  promptMaxChars?: number;
  refVideoBilled?: boolean;
  requiresImageWithAudio?: boolean;
  requiresAnyReference?: boolean;
  audioDurationRange?: [number, number];
  klingMode?: "startEndOnly";
}

interface RemoteResolutionPrice {
  resolution?: string;
  price?: number;
  unit?: string;
}

interface RemotePricingItem {
  model_name?: string;
  description?: string;
  tags?: string;
  quota_type?: number;
  model_price?: number;
  billing_expr?: string;
  resolution_prices?: RemoteResolutionPrice[];
  supported_endpoint_types?: string[];
  billing_usage_schema?: Record<string, { enum?: unknown; description?: { zh?: string; en?: string } }>;
}

type FallbackPricingEntry = {
  unit: "request" | "second";
  withVideo?: number;
  refVideoSecondPrice?: number;
} & ({ price: number } | { byResolution: Record<string, number> });

const BASE_URL = "https://ai.yunhuiart.cn";
const POLL_INTERVAL_MS = 15000;
const REQUEST_TIMEOUT_MS = 120000;
const DOWNLOAD_TIMEOUT_MS = 300000;
const MAX_WAIT_MS = 30 * 60 * 1000;
const PRICING_TIMEOUT_MS = 15000;
const PRICING_CACHE_TTL_MS = 5 * 60 * 1000;

const MI_HD = "mi-seedance2.5-1080p";

// 2026-12-27（3.1.11）：新增 低价-kling-4.5（3.1.14 时已下架的 速刷-seedance-2.6-flash 已移除）；标记块内须保持纯 JSON 勿加注释。
// 2026-12-28（3.1.12）：新增 速刷-happywan（内置 37→38 款）；标记块内须保持纯 JSON 勿加注释。
// 2026-12-28（3.1.14，未推送中间状态，已被 3.1.15 取代）：上新 3 款 SD（sc-seedance-2.5-720、撸口子-seedance-2.6、福利-seedance-2.5-480，其中 福利-seedance-2.5-480 已于 3.1.15 下架）、下架 1 款（速刷-seedance-2.6-flash）、修改 VA-seedance-2.6flash（不支持参考视频，maxVideos 5→0、maxTotalAssets 20→15、promptMaxChars 10000、defaultRatio 16:9），当时内置 38→40 款。注：撸口子-seedance-2.6 广场 schema 无 aspect_ratio 枚举，比例按描述默认 16:9 与同类 SD 全比例处理；其 4k 档位按 normalizeResolution 惯例写为 "4K" 避免校验失败。标记块内须保持纯 JSON 勿加注释。
// 2026-12-29（3.1.15，历史，已被 3.1.16 取代；巡检 04:37 / 04:38 复核，叠加于未推送 3.1.14 之上）：当时广场在售 41→40 款、内置 40→39 款（+2 上新 -3 下架）。
//   - 当时上新 2 款（均非 SD）：① MM-kling4.5动画版（已于 3.1.16 下架）；② 上新-happywan（图≤50、视频≤10、音频≤10、素材合计≤50，描述注明参考视频总时长≤45 秒）。
//   - 当时下架 3 款（已移除）：按条-wan4-happywan、速刷-happywan、福利-seedance-2.5-480。标记块内须保持纯 JSON 勿加注释。
// 2026-12-29（3.1.16，历史，已被 3.1.17 取代；巡检 16:37 / 16:38 复核，基线 10:38）：当时广场在售 40→37 款、内置 39→36 款（+1 上新 -4 下架）。
//   - 当时上新 1 款（非 SD）：特惠-magi-2-1080p（固定 1080p，按次 3.5 元/条）。
//   - 当时下架 4 款：B版-seedance-2.6-720、MM-kling4.5动画版、低价-kling-4.5、撸口子-seedance-2.6。
// 2026-12-29（3.1.17，历史，已被 3.1.18 取代；巡检 23:15 / 23:15 二次复核，基线 16:38）：当时广场在售 37→40 款、内置 36→39 款（+3 上新）。
//   - 上新 3 款 SD：cc-seedance-2.5-480（固定 480p，按秒 0.19 元/秒）、cc-seedance-2.5-720（固定 720p，按秒 0.23 元/秒）、cc-seedance-2.5-1080（固定 1080p，按秒 0.29 元/秒）；均为 5–30 秒整数、默认 5 秒、默认比例 16:9、图≤30/视频≤10/音频≤10。
//   - 规格不一致说明：三款的 billing_usage_schema resolution enum 都写了 [480p,720p,1080p]，但模型名与描述均为单一固定分辨率，照 you-seedance-2.5-720 先例按固定分辨率写入；描述未给比例清单和提示词上限，比例照同类 SD 惯例用六比例且不臆造 promptMaxChars / maxTotalAssets；描述注明「Seedance 2.5 技术人脸，不支持群像，不支持视频参考带真人脸，须遮盖或使用白膜」，已写入 readme。
//   - 广场仍有 X特价-happywan 未内置（靠动态解析），未改动。onlySd 正则 /seedance|seedence|\bsd\b/i 可识别并保留三款 cc-seedance-2.5-*。标记块内须保持纯 JSON 勿加注释。
// 2026-12-30（3.1.18，历史，已被 3.1.19 取代；巡检 04:37 / 04:38 二次复核，基线 2026-12-29 23:15）：当时广场在售 40→39 款、内置 39→38 款（-1 下架 新bb-seedance-2.5-720p；wt-seedance-2.5-720 曾改为不支持参考视频 maxVideos 10→0 且移除 maxAudioVideoAssets）。
// 2026-12-30（3.1.19，历史，已被 3.1.20 取代；巡检 16:37 / 16:38 二次复核一致，相对已推送基线 2026-12-30 04:38）：当时广场在售仍 39 款、内置仍 38 款（+2 上新 -2 下架，1 款参数恢复；X特价-happywan 仍未内置靠动态解析，未改动）。
//   - 上新 2 款：① 速刷-seedance-2.6-1080（SD，固定 1080p，5–30 秒整数默认 10 秒、默认比例 16:9；billing schema 无 aspect_ratio 枚举，按同类 SD 惯例写全比例 16:9/9:16/1:1/4:3/3:4/21:9；图≤30/视频≤10/音频≤10/合计≤50）；② 特惠-magi-2.5-1080p（非 SD，固定 1080p，4–30 秒整数默认 5 秒、默认比例 16:9，比例按 billing schema 枚举顺序 16:9/9:16/4:3/3:4/1:1/21:9；图≤30/视频≤10/音频≤10/合计≤50，与已下架的特惠-magi-2-1080p 参数不同勿照抄，多参考模式待实测）。
//   - 下架 2 款（已从 MODEL_SPECS 与 FALLBACK_PRICING 标记块移除）：特价-seedance-2.0-mini（SD）、特惠-magi-2-1080p（非 SD）。
//   - 参数变化 1 款 SD：wt-seedance-2.5-720 反转 3.1.18 改动，恢复支持参考视频（maxVideos 0→10，并恢复 maxAudioVideoAssets: 10；其余不变：maxImages 30、maxAudios 10、maxTotalAssets 30、promptMaxChars 15000、按条 4.5 元/条）。标记块内须保持纯 JSON 勿加注释。
// 2026-12-31（3.1.20，历史，已被 3.1.21 取代；巡检 04:37 / 04:38 二次复核一致，相对基线 2026-12-30 22:38）：当时广场在售视频 39→38 款、内置 38→37 款（X特价-happywan 仍未内置靠动态解析，未改动）。
//   - 下架 1 款 SD（已从 MODEL_SPECS 与 FALLBACK_PRICING 标记块移除）：uu-seedance-2.6-按秒（原规格：4–30 秒整数默认 10 秒、720p/1080p 默认 720p、比例 16:9/9:16/1:1/4:3/3:4/21:9、图≤30/视频≤10/音频≤10；该款已下架）。
// 2026-12-31（3.1.21，历史，已被 3.1.22 取代；巡检 22:37，相对本地 3.1.20；远程 GitHub 仍为 3.1.19）：当时广场在售视频 38→37 款、内置 37→36 款（下架 1 款 SD：速刷-seedance-2.6-1080）。
// 2027-01-01（3.1.22，历史，已被 3.1.23 取代；巡检 08:48 / 二次复核一致，相对本地 3.1.21；远程 GitHub 仍为 3.1.19）：广场在售视频 37→39 款、内置 36→38 款（X特价-happywan 仍未内置靠动态解析，未改动）。
//   - 上新 4 款（已加入 MODEL_SPECS 与 FALLBACK_PRICING 标记块；描述未给提示词上限者不编造 promptMaxChars，均沿用同类 urlFields/httpsOnly 惯例）：
//     ① 官渠-seedance-2.5-720（SD，固定 720p，5–30 秒整数默认 5 秒，比例 16:9/9:16/1:1/4:3/3:4/21:9，描述写不指定比例由模型决定故不设 defaultRatio；注：公共 resolveVideo 在省略比例时当前仍回落 16:9；图≤30/视频≤10/音频≤10/合计≤50，按次 4.8 元/条不乘时长、参考素材不加价）。
//     ② 官渠-seedance-2.5-1080（SD，同上但固定 1080p，按次 6.5 元/条；已于 3.1.23 下架）。
//     ③ BT-kling-4.5-1080-V2（非 SD，480p/1080p 默认 1080p，3–45 秒整数默认 10 秒，比例 16:9/9:16/1:1/4:3/3:4/21:9，klingMode=startEndOnly 文生/首帧/首尾帧最多 2 图，不支持其他参考素材或音频开关，按次 480p 3.5 元/1080p 5.5 元）。
//     ④ 福利款-happywan-V2（非 SD，2–45 秒整数默认 5 秒，480p/720p/1080p 默认 720p，比例 16:9/9:16/1:1/4:3/3:4/21:9，图≤50/视频≤10/音频≤10/合计≤60，按次 480p 3.5 元/720p 4.5 元/1080p 5.5 元、参考素材不加价）。
//   - 下架 2 款（已从 MODEL_SPECS 与 FALLBACK_PRICING 标记块删除，历史注释保留并标注下架版本）：BT-kling-4.5-1080（3.1.22 被 BT-kling-4.5-1080-V2 取代）、福利款-happywan（3.1.22 被 福利款-happywan-V2 取代）。标记块内须保持纯 JSON 勿加注释。
// 2027-01-02（3.1.23，历史，已被 3.1.24 取代；巡检 00:05 / 二次复核一致，相对 2027-01-01 17:16 本地 3.1.22；远程 GitHub 仍为 3.1.19）：当时广场在售视频 39→40 款、内置 38→39 款（X特价-happywan 仍未内置靠动态解析，未改动）。
//   - 上新 3 款（已加入 MODEL_SPECS 与 FALLBACK_PRICING 标记块；描述写不指定比例由模型决定故均不设 defaultRatio，均沿用同类 urlFields/httpsOnly 惯例；注：公共 resolveVideo 在省略比例时当前仍回落 16:9）：
//     ① ZT-happywan（非 SD，480p/720p 默认 720p，2–45 秒整数默认 5 秒，6 比例，图≤50/视频≤0/音频≤10/合计≤60，按次 480p 2.5 元/720p 3.5 元不乘时长、参考素材不加价）。
//     ② ZT-Seedance 2.5（SD，ID 含空格，480p/720p 默认 720p，5–30 秒整数默认 5 秒，6 比例，图≤30/视频≤0/音频≤10/合计≤40，按次 480p 3.3 元/720p 3.7 元）。
//     ③ ZT-Seedance 2.6（SD，ID 含空格，固定 720p，5–30 秒整数默认 5 秒，6 比例，图≤30/视频≤0/音频≤10/合计≤40，广场无 resolution_prices，model_price=3.7，按次 3.7 元/条）。
//   - 下架 2 款（已从 MODEL_SPECS 与 FALLBACK_PRICING 标记块删除，历史注释保留并标注 3.1.23 下架）：原生满血-seedance-2.5-按秒（原按秒 480p 0.20/720p 0.27/1080p 0.56 元）、官渠-seedance-2.5-1080（原固定 1080p 按次 6.5 元；官渠-seedance-2.5-720 仍在架保留）。标记块内须保持纯 JSON 勿加注释。
// 2027-01-02（3.1.24，历史，已被 3.1.25 取代；巡检 08:52 / 二次复核一致，相对 2027-01-02 00:05 本地 3.1.23；推送状态未确认）：广场在售视频 40→41 款、内置 39→40 款（X特价-happywan 仍未内置靠动态解析，未改动）。
//   - 上新 1 款（非 SD，已加入 MODEL_SPECS 与 FALLBACK_PRICING 标记块）：速刷kling-v4.5-480（固定 480p，4–29 秒整数默认 10 秒，6 比例，文生/1 张首帧图 maxImages 1，不支持尾帧/参考视频/参考音频 maxVideos 0/maxAudios 0；沿用 urlFields/httpsOnly，不设 klingMode="startEndOnly" 以免 specToModelInfo/generateVideo 误放尾帧与 startEndRequired；按次 2.5 元/条，广场无 resolution_prices，model_price=2.5，不乘时长）。
//   - 参数变化 BT-kling-4.5-1080-V2：3.1.24 曾收窄为仅 480p/3.5 元（3.1.25 已恢复 480p/1080p）。
//   - 价格变化 特价福利-happywan-按秒：1080p 0.25→0.29 元/秒（480p 0.12、720p 0.18 不变，其余规格不变）。标记块内须保持纯 JSON 勿加注释。
// 2027-01-02（3.1.25，巡检 16:01 / 二次复核一致，相对 2027-01-02 08:52 本地 3.1.24；3.1.24 推送状态未确认，本轮在本地基础上继续修改）：广场在售视频 41→45 款、内置 40→44 款（X特价-happywan 仍未内置靠动态解析，未改动）。
//   - 上新 4 款（均已加入 MODEL_SPECS 与 FALLBACK_PRICING 标记块，键集合 44=44 一致）：
//     ① ss-Kling 4.5 Preview-条（ID 含空格）：480p（默认）4–40 秒 / 1080p 4–10 秒（maxSeconds={"1080p":10}），整数默认 10 秒，defaultRatio 21:9（注：公共 resolveVideo 在省略比例时当前仍回落 16:9），6 比例 21:9/16:9/4:3/1:1/3:4/9:16，klingMode=startEndOnly 文生/首帧/首尾帧最多 2 图，不支持参考视频/音频，promptMaxChars 10000，按次 480p 1.8 元 / 1080p 1.8 元（不乘时长）。
//     ② ss-Wan3-480-残秒：固定 480p，2–13 秒整数默认 5 秒，defaultRatio 16:9，比例 auto/16:9/9:16/1:1/4:3/3:4，图≤10/音频≤5 合计≤15，不支持参考视频，promptMaxChars 20000，按次 0.7 元/条（广场无 resolution_prices，model_price=0.7，不乘时长）。
//     ③ ss-seedance-2.0mini：固定 480p，5–15 秒整数默认 5 秒，defaultRatio 16:9，6 比例，图≤9/视频≤3/音频≤3 合计≤15，promptMaxChars 20000，按次 0.8 元/条（广场无 resolution_prices，model_price=0.8，不乘时长，参考视频不加价）。
//     ④ ss-速刷-MAGI-2：固定 1080p，纯文本 4–30 秒、带图片或音频 4–25 秒（maxDurationWithReference=25），默认 15 秒，defaultRatio 21:9（注：公共 resolveVideo 省略比例时当前仍回落 16:9），6 比例 21:9/16:9/4:3/1:1/3:4/9:16，图≤10/音频≤5 合计≤15、可单独参考音频（不设 requiresImageWithAudio）、不支持参考视频，promptMaxChars 10000，按次 1.8 元/条（广场无 resolution_prices，model_price=1.8，不乘时长）。
//   - 参数变化 BT-kling-4.5-1080-V2：恢复 1080p 档，480p/1080p（默认 1080p），3–45 秒整数默认 10 秒不变，比例不变，仍仅文生/首帧/首尾帧最多 2 图（klingMode=startEndOnly），按次 480p 3.5 元 / 1080p 5.5 元。标记块内须保持纯 JSON 勿加注释。
const MODEL_SPECS: Record<string, ModelSpec> = /* __MODEL_SPECS_START__ */ {
  "上新-seedence-2.5-720": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["480p", "720p"],
    "defaultResolution": "720p",
    "defaultDuration": 15,
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "按秒-seedance-2.6": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "refVideoBilled": true
  },
  "满参-seedance-2.6-720p": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 15,
    "defaultRatio": "auto",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 30,
    "ratios": ["auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "按次-seedance-2.5-1080p": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["1080p"],
    "defaultResolution": "1080p",
    "defaultDuration": 15,
    "defaultRatio": "16:9",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 50,
    "ratios": ["auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "上新-seedance-2.6": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 15,
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "上新-seedance-2.6flash": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 15,
    "maxImages": 10,
    "maxVideos": 5,
    "maxAudios": 5,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "PW-muse-video-2": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "maxImages": 20,
    "maxVideos": 5,
    "maxAudios": 5,
    "ratios": [],
    "httpsOnly": true
  },
  "pw-pixverse-v7": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60],
    "resolutions": ["480p", "720p", "1080p"],
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 5,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 10000,
    "audioDurationRange": [3, 30]
  },
  "上新-magi-2-1080p": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["1080p"],
    "defaultResolution": "1080p",
    "defaultDuration": 4,
    "maxImages": 10,
    "maxVideos": 0,
    "maxAudios": 5,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "httpsOnly": true,
    "promptMaxChars": 10000,
    "requiresImageWithAudio": true
  },
  "mi-seedance2.5-1080p": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["1080p"],
    "defaultResolution": "1080p",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "ratios": [],
    "httpsOnly": true
  },
  "官转-happywan-按秒": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    "resolutions": ["480p", "720p", "1080p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 50,
    "maxVideos": 0,
    "maxAudios": 10,
    "maxTotalAssets": 60,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "httpsOnly": true
  },
  "wt-seedance-2.5-720": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 15,
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 30,
    "maxAudioVideoAssets": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "promptMaxChars": 15000
  },
  "福利款-seedance-2.0-fast": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 9,
    "maxVideos": 0,
    "maxAudios": 3,
    "maxTotalAssets": 9,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4"]
  },
  "新kk-seedance-2.5-720": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]
  },
  "you-seedance-2.5-720": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]
  },
  "mi-seedance2.5-480p": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["480p"],
    "defaultResolution": "480p",
    "defaultDuration": 15,
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]
  },
  "mi-seedance2.5-720p": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 15,
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]
  },
  "新满-seedance-2.0-720": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 9,
    "maxVideos": 0,
    "maxAudios": 3,
    "ratios": ["9:16", "16:9", "1:1", "4:3"]
  },
  "BT-kling-4.5-按秒": {
    "durations": [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    "resolutions": ["480p", "1080p"],
    "defaultResolution": "1080p",
    "defaultDuration": 3,
    "maxImages": 2,
    "maxVideos": 0,
    "maxAudios": 0,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "auto"],
    "urlFields": true,
    "httpsOnly": true,
    "klingMode": "startEndOnly"
  },
  "Jo-vidu-q4-nopeak": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
    "resolutions": ["720p", "1080p"],
    "defaultResolution": "720p",
    "defaultDuration": 4,
    "defaultRatio": "16:9",
    "maxImages": 15,
    "maxVideos": 0,
    "maxAudios": 3,
    "maxTotalAssets": 18,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4"],
    "urlFields": true,
    "httpsOnly": true
  },
  "VA-seedance-2.6flash": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["480p", "720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 10,
    "maxVideos": 0,
    "maxAudios": 5,
    "maxTotalAssets": 15,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 10000
  },
  "pw-Kling 4.5": {
    "durations": [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    "resolutions": ["480p", "1080p"],
    "defaultResolution": "1080p",
    "defaultDuration": 5,
    "maxImages": 10,
    "maxVideos": 0,
    "maxAudios": 0,
    "ratios": ["auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 20000
  },
  "特价-Kling-4.5-480p": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25],
    "resolutions": ["480p"],
    "defaultResolution": "480p",
    "defaultDuration": 4,
    "defaultRatio": "21:9",
    "maxImages": 2,
    "maxVideos": 0,
    "maxAudios": 0,
    "ratios": ["21:9", "16:9", "9:16", "1:1", "4:3", "3:4"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 12000,
    "klingMode": "startEndOnly"
  },
  "X-muse-2.0": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 4,
    "defaultRatio": "16:9",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 30,
    "ratios": ["16:9", "9:16", "1:1"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 25000
  },
  "官渠-seedance-2.6-720": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 10000
  },
  "特价福利-happywan-按秒": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    "resolutions": ["480p", "720p", "1080p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 50,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 60,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 25000,
    "refVideoBilled": true
  },
  "特价-seedance-2.6flash-按秒": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["480p", "720p"],
    "defaultResolution": "480p",
    "defaultDuration": 15,
    "defaultRatio": "16:9",
    "maxImages": 10,
    "maxVideos": 0,
    "maxAudios": 5,
    "maxTotalAssets": 15,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 10000
  },
  "sc-seedance-2.5-720": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 50,
    "ratios": ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 20000
  },
  "上新-happywan": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    "resolutions": ["480p", "720p", "1080p"],
    "defaultResolution": "480p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 50,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 50,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "cc-seedance-2.5-480": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["480p"],
    "defaultResolution": "480p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "cc-seedance-2.5-720": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "cc-seedance-2.5-1080": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["1080p"],
    "defaultResolution": "1080p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "特惠-magi-2.5-1080p": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["1080p"],
    "defaultResolution": "1080p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 50,
    "ratios": ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"],
    "httpsOnly": true
  },
  "官渠-seedance-2.5-720": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 30,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 50,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "BT-kling-4.5-1080-V2": {
    "durations": [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    "resolutions": ["480p", "1080p"],
    "defaultResolution": "1080p",
    "defaultDuration": 10,
    "maxImages": 2,
    "maxVideos": 0,
    "maxAudios": 0,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "klingMode": "startEndOnly"
  },
  "福利款-happywan-V2": {
    "durations": [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    "resolutions": ["480p", "720p", "1080p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 50,
    "maxVideos": 10,
    "maxAudios": 10,
    "maxTotalAssets": 60,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "ZT-happywan": {
    "durations": [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    "resolutions": ["480p", "720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 50,
    "maxVideos": 0,
    "maxAudios": 10,
    "maxTotalAssets": 60,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "ZT-Seedance 2.5": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["480p", "720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 10,
    "maxTotalAssets": 40,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "ZT-Seedance 2.6": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["720p"],
    "defaultResolution": "720p",
    "defaultDuration": 5,
    "maxImages": 30,
    "maxVideos": 0,
    "maxAudios": 10,
    "maxTotalAssets": 40,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "速刷kling-v4.5-480": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29],
    "resolutions": ["480p"],
    "defaultResolution": "480p",
    "defaultDuration": 10,
    "maxImages": 1,
    "maxVideos": 0,
    "maxAudios": 0,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true
  },
  "ss-Kling 4.5 Preview-条": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40],
    "resolutions": ["480p", "1080p"],
    "defaultResolution": "480p",
    "defaultDuration": 10,
    "defaultRatio": "21:9",
    "maxImages": 2,
    "maxVideos": 0,
    "maxAudios": 0,
    "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    "maxSeconds": {
      "1080p": 10
    },
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 10000,
    "klingMode": "startEndOnly"
  },
  "ss-Wan3-480-残秒": {
    "durations": [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
    "resolutions": ["480p"],
    "defaultResolution": "480p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 10,
    "maxVideos": 0,
    "maxAudios": 5,
    "maxTotalAssets": 15,
    "ratios": ["auto", "16:9", "9:16", "1:1", "4:3", "3:4"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 20000
  },
  "ss-seedance-2.0mini": {
    "durations": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    "resolutions": ["480p"],
    "defaultResolution": "480p",
    "defaultDuration": 5,
    "defaultRatio": "16:9",
    "maxImages": 9,
    "maxVideos": 3,
    "maxAudios": 3,
    "maxTotalAssets": 15,
    "ratios": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 20000
  },
  "ss-速刷-MAGI-2": {
    "durations": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    "resolutions": ["1080p"],
    "defaultResolution": "1080p",
    "defaultDuration": 15,
    "defaultRatio": "21:9",
    "maxImages": 10,
    "maxVideos": 0,
    "maxAudios": 5,
    "maxTotalAssets": 15,
    "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    "maxDurationWithReference": 25,
    "urlFields": true,
    "httpsOnly": true,
    "promptMaxChars": 10000
  }
} /* __MODEL_SPECS_END__ */;

// 广场备用单价，按人民币展示。优先读取广场实时公开价。
// 2026-12-27（3.1.11）：新增 低价-kling-4.5（按次 480p 2 元、1080p 3.5 元）；3.1.14 已移除下架的 速刷-seedance-2.6-flash；标记块内须保持纯 JSON 勿加注释。
// 2026-12-28（3.1.12）：新增 速刷-happywan（按条 480p 1.6 元、720p 2.2 元，不乘时长）；标记块内须保持纯 JSON 勿加注释。
// 2026-12-28（3.1.13）：福利款-happywan 降价（按条 480p 3.5→3 元、720p 4.2→4 元，1080p 5 元不变）；标记块内须保持纯 JSON 勿加注释。
// 2026-12-28（3.1.14，未推送中间状态，已被 3.1.15 取代）：上新 sc-seedance-2.5-720（按次 4.2 元）、撸口子-seedance-2.6（按次 720p 4 元/1080p 5.5 元/4K 7.5 元，键名 4K 对齐 normalizeResolution）、福利-seedance-2.5-480（按次 2.5 元，3.1.15 已下架）；移除 速刷-seedance-2.6-flash；上新-seedance-2.6 降价（按次 4.5→4 元）；VA-seedance-2.6flash 价格不变（480p 2.5/720p 3）。标记块内须保持纯 JSON 勿加注释。
// 2026-12-29（3.1.15，历史，已被 3.1.16 取代；巡检 04:37 / 04:38 复核）：当时上新 MM-kling4.5动画版（已于 3.1.16 下架）、上新-happywan（按次 480p 4 元/720p 4.5 元/1080p 6 元，不乘时长，参考素材不加价）；移除 按条-wan4-happywan、速刷-happywan、福利-seedance-2.5-480；mi-seedance2.5-720p 按秒价 0.33→0.35 元/秒。标记块内须保持纯 JSON 勿加注释。
// 2026-12-29（3.1.16，历史，已被 3.1.17 取代；巡检 16:37 / 16:38 复核，基线 10:38）：当时新增 特惠-magi-2-1080p（按次 3.5 元/条不乘时长）；移除 B版-seedance-2.6-720、MM-kling4.5动画版、低价-kling-4.5、撸口子-seedance-2.6。标记块内须保持纯 JSON 勿加注释。
// 2026-12-29（3.1.17，历史，已被 3.1.18 取代；巡检 23:15 / 23:15 二次复核，基线 16:38）：当时新增 3 款 SD 按秒计费备用价：cc-seedance-2.5-480（0.19 元/秒）、cc-seedance-2.5-720（0.23 元/秒）、cc-seedance-2.5-1080（0.29 元/秒）。标记块内须保持纯 JSON 勿加注释。
// 2026-12-30（3.1.18，历史，已被 3.1.19 取代；巡检 04:37 / 04:38 二次复核，基线 2026-12-29 23:15）：移除已下架 新bb-seedance-2.5-720p（原按次 5.5 元/条）；wt-seedance-2.5-720 备用价保持 4.5 元/次不变。
// 2026-12-30（3.1.19，历史，已被 3.1.20 取代；巡检 16:37 / 16:38 二次复核一致，相对已推送基线 2026-12-30 04:38）：新增 速刷-seedance-2.6-1080（按次 3.5 元/条不乘时长）、特惠-magi-2.5-1080p（按次 3.5 元/条不乘时长）；移除已下架 特价-seedance-2.0-mini、特惠-magi-2-1080p；wt-seedance-2.5-720 备用价保持 4.5 元/次不变。标记块内须保持纯 JSON 勿加注释。
// 2026-12-31（3.1.20，历史，已被 3.1.21 取代；巡检 04:37 / 04:38 二次复核一致，相对基线 2026-12-30 22:38）：移除已下架 uu-seedance-2.6-按秒（原备用价按秒 720p 0.18 元、1080p 0.32 元；该款已下架）；无新增、无其他调价。
// 2026-12-31（3.1.21，历史，已被 3.1.22 取代；巡检 22:37，相对本地 3.1.20；远程 GitHub 仍为 3.1.19）：移除已下架 速刷-seedance-2.6-1080（原备用价按次 3.5 元/条）。
// 2027-01-01（3.1.22，历史，已被 3.1.23 取代；巡检 08:48 / 二次复核一致，相对本地 3.1.21；远程 GitHub 仍为 3.1.19）：新增 4 款按次备用价（均不乘时长、参考素材不加价）：官渠-seedance-2.5-720（4.8 元）、官渠-seedance-2.5-1080（6.5 元；已于 3.1.23 下架）、BT-kling-4.5-1080-V2（480p 3.5 元/1080p 5.5 元）、福利款-happywan-V2（480p 3.5 元/720p 4.5 元/1080p 5.5 元）；移除已下架 BT-kling-4.5-1080（原 480p 3 元/1080p 5 元）与 福利款-happywan（原 480p 3 元/720p 4 元/1080p 5 元）。标记块内须保持纯 JSON 勿加注释。
// 2027-01-02（3.1.23，历史，已被 3.1.24 取代；巡检 00:05 / 二次复核一致，相对 2027-01-01 17:16 本地 3.1.22；远程 GitHub 仍为 3.1.19）：当时新增 3 款按次备用价（均不乘时长、参考素材不加价）：ZT-happywan（480p 2.5 元/720p 3.5 元）、ZT-Seedance 2.5（480p 3.3 元/720p 3.7 元）、ZT-Seedance 2.6（3.7 元/条，广场无 resolution_prices、model_price=3.7）；移除已下架 原生满血-seedance-2.5-按秒（原按秒 480p 0.20/720p 0.27/1080p 0.56 元）与 官渠-seedance-2.5-1080（原按次 6.5 元）。标记块内须保持纯 JSON 勿加注释。
// 2027-01-02（3.1.24，历史，已被 3.1.25 取代；巡检 08:52 / 二次复核一致，相对 2027-01-02 00:05 本地 3.1.23；推送状态未确认）：新增 速刷kling-v4.5-480 按次备用价 2.5 元/条（广场无 resolution_prices、model_price=2.5，不乘时长）；BT-kling-4.5-1080-V2 当时删 1080p 5.5 元档仅留 480p 3.5 元（3.1.25 已恢复）；特价福利-happywan-按秒 1080p 按秒价 0.25→0.29 元/秒（480p 0.12、720p 0.18 不变）。标记块内须保持纯 JSON 勿加注释。
// 2027-01-02（3.1.25，巡检 16:01 / 二次复核一致，相对 2027-01-02 08:52 本地 3.1.24；3.1.24 推送状态未确认）：新增 4 款按次备用价（均不乘时长、参考素材不加价）：ss-Kling 4.5 Preview-条（480p 1.8 元/1080p 1.8 元）、ss-Wan3-480-残秒（0.7 元/条，广场无 resolution_prices、model_price=0.7）、ss-seedance-2.0mini（0.8 元/条，广场无 resolution_prices、model_price=0.8）、ss-速刷-MAGI-2（1.8 元/条，广场无 resolution_prices、model_price=1.8）；BT-kling-4.5-1080-V2 恢复 1080p 5.5 元档（480p 3.5 元/1080p 5.5 元）。标记块内须保持纯 JSON 勿加注释。
const FALLBACK_PRICING: Record<string, FallbackPricingEntry> = /* __FALLBACK_PRICING_START__ */ {
  "上新-seedence-2.5-720": {
    "unit": "request",
    "byResolution": {
      "480p": 2.8,
      "720p": 3.8
    }
  },
  "按秒-seedance-2.6": {
    "unit": "second",
    "price": 0.32,
    "refVideoSecondPrice": 0.32
  },
  "满参-seedance-2.6-720p": {
    "unit": "request",
    "price": 5
  },
  "按次-seedance-2.5-1080p": {
    "unit": "request",
    "price": 5.5
  },
  "上新-seedance-2.6": {
    "unit": "request",
    "price": 4
  },
  "上新-seedance-2.6flash": {
    "unit": "request",
    "price": 3
  },
  "PW-muse-video-2": {
    "unit": "request",
    "price": 2.6
  },
  "pw-pixverse-v7": {
    "unit": "second",
    "byResolution": {
      "480p": 0.14,
      "720p": 0.18,
      "1080p": 0.29
    }
  },
  "上新-magi-2-1080p": {
    "unit": "request",
    "price": 4
  },
  "mi-seedance2.5-1080p": {
    "unit": "second",
    "price": 0.7,
    "withVideo": 1.4
  },
  "官转-happywan-按秒": {
    "unit": "second",
    "byResolution": {
      "480p": 0.14,
      "720p": 0.22,
      "1080p": 0.45
    }
  },
  "wt-seedance-2.5-720": {
    "unit": "request",
    "price": 4.5
  },
  "福利款-seedance-2.0-fast": {
    "unit": "request",
    "price": 0.8
  },
  "新kk-seedance-2.5-720": {
    "unit": "request",
    "price": 6
  },
  "you-seedance-2.5-720": {
    "unit": "request",
    "price": 6
  },
  "mi-seedance2.5-480p": {
    "unit": "second",
    "price": 0.28
  },
  "mi-seedance2.5-720p": {
    "unit": "second",
    "price": 0.35
  },
  "新满-seedance-2.0-720": {
    "unit": "request",
    "price": 3
  },
  "BT-kling-4.5-按秒": {
    "unit": "second",
    "byResolution": {
      "480p": 0.13,
      "1080p": 0.21
    }
  },
  "Jo-vidu-q4-nopeak": {
    "unit": "request",
    "byResolution": {
      "720p": 2.8,
      "1080p": 2.8
    }
  },
  "VA-seedance-2.6flash": {
    "unit": "request",
    "byResolution": {
      "480p": 2.5,
      "720p": 3
    }
  },
  "pw-Kling 4.5": {
    "unit": "request",
    "byResolution": {
      "480p": 3.8,
      "1080p": 6.8
    }
  },
  "特价-Kling-4.5-480p": {
    "unit": "request",
    "price": 1.8
  },
  "X-muse-2.0": {
    "unit": "second",
    "price": 0.08
  },
  "官渠-seedance-2.6-720": {
    "unit": "request",
    "price": 8
  },
  "特价福利-happywan-按秒": {
    "unit": "second",
    "byResolution": {
      "480p": 0.12,
      "720p": 0.18,
      "1080p": 0.29
    }
  },
  "特价-seedance-2.6flash-按秒": {
    "unit": "second",
    "byResolution": {
      "480p": 0.08,
      "720p": 0.1
    }
  },
  "sc-seedance-2.5-720": {
    "unit": "request",
    "price": 4.2
  },
  "上新-happywan": {
    "unit": "request",
    "byResolution": {
      "480p": 4,
      "720p": 4.5,
      "1080p": 6
    }
  },
  "cc-seedance-2.5-480": {
    "unit": "second",
    "price": 0.19
  },
  "cc-seedance-2.5-720": {
    "unit": "second",
    "price": 0.23
  },
  "cc-seedance-2.5-1080": {
    "unit": "second",
    "price": 0.29
  },
  "特惠-magi-2.5-1080p": {
    "unit": "request",
    "price": 3.5
  },
  "官渠-seedance-2.5-720": {
    "unit": "request",
    "price": 4.8
  },
  "BT-kling-4.5-1080-V2": {
    "unit": "request",
    "byResolution": {
      "480p": 3.5,
      "1080p": 5.5
    }
  },
  "福利款-happywan-V2": {
    "unit": "request",
    "byResolution": {
      "480p": 3.5,
      "720p": 4.5,
      "1080p": 5.5
    }
  },
  "ZT-happywan": {
    "unit": "request",
    "byResolution": {
      "480p": 2.5,
      "720p": 3.5
    }
  },
  "ZT-Seedance 2.5": {
    "unit": "request",
    "byResolution": {
      "480p": 3.3,
      "720p": 3.7
    }
  },
  "ZT-Seedance 2.6": {
    "unit": "request",
    "price": 3.7
  },
  "速刷kling-v4.5-480": {
    "unit": "request",
    "price": 2.5
  },
  "ss-Kling 4.5 Preview-条": {
    "unit": "request",
    "byResolution": {
      "480p": 1.8,
      "1080p": 1.8
    }
  },
  "ss-Wan3-480-残秒": {
    "unit": "request",
    "price": 0.7
  },
  "ss-seedance-2.0mini": {
    "unit": "request",
    "price": 0.8
  },
  "ss-速刷-MAGI-2": {
    "unit": "request",
    "price": 1.8
  }
} /* __FALLBACK_PRICING_END__ */;

let pricingCache: { fetchedAt: number; map: Map<string, RemotePricingItem> } | null = null;

const RULES = [
  {
    type: "input",
    field: "apiKey",
    title: "API Key",
    value: "",
    props: {
      type: "password",
      showPassword: true,
      autocomplete: "off",
      placeholder: "请输入云绘API密钥（sk-...）",
    },
    validate: [{ required: true, message: "请填写云绘API密钥", trigger: "blur" }],
  },
  {
    type: "input",
    field: "balanceToken",
    title: "余额只读令牌（可选，在 https://ai.yunhuiart.cn/balance-access/ 创建 yhbal_ 只读令牌）",
    value: "",
    props: {
      type: "password",
      showPassword: true,
      autocomplete: "off",
      placeholder: "可选：请输入 yhbal_ 开头的只读令牌",
    },
  },
  {
    type: "switch",
    field: "onlySd",
    title: "只保留 SD 模型（开启后点「获取模型」，非 SD 模型会被一键删除）",
    value: false,
  },
];

function createSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;
}

async function fetchRemotePricingMap(ctx: ProviderContext): Promise<Map<string, RemotePricingItem> | null> {
  if (pricingCache && Date.now() - pricingCache.fetchedAt < PRICING_CACHE_TTL_MS) {
    return pricingCache.map;
  }
  try {
    const res = await ctx.tool.fetch(`${BASE_URL}/api/pricing`, {
      method: "GET",
      signal: createSignal(ctx.signal, PRICING_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { success?: boolean; data?: unknown };
    if (!Array.isArray(json?.data) || json.success === false) return null;
    const map = new Map<string, RemotePricingItem>();
    for (const raw of json.data) {
      if (raw && typeof raw === "object") {
        const item = raw as RemotePricingItem;
        if (typeof item.model_name === "string" && item.model_name.trim()) {
          map.set(item.model_name.trim(), item);
        }
      }
    }
    ctx.signal?.throwIfAborted();
    if (!map.size) return null;
    pricingCache = { fetchedAt: Date.now(), map };
    return map;
  } catch {
    ctx.signal?.throwIfAborted();
    return null;
  }
}

type Rate = { unit: "request" | "second"; price: number };

function positivePrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

// 只取匹配的分辨率。分档不全时不能用另一档或整张表的第一个价格代替。
function getRemoteRate(item: RemotePricingItem | undefined, resolution: string, fallback: FallbackPricingEntry): Rate | null {
  if (!item) return null;
  const rows = item.resolution_prices;
  if (Array.isArray(rows) && rows.length) {
    const match = (key: string) => rows.find(row =>
      typeof row?.resolution === "string" && row.resolution.trim().toLowerCase() === key);
    const rate = match(resolution.toLowerCase()) ?? ("price" in fallback ? match("base") : undefined);
    const unit = typeof rate?.unit === "string" ? rate.unit.toLowerCase() : "";
    if (positivePrice(rate?.price) && (unit === "second" || unit === "request")) {
      return { price: rate.price, unit };
    }
    return null;
  }
  if ("price" in fallback && fallback.unit === "request" && item.quota_type === 1 && positivePrice(item.model_price)) {
    return { price: item.model_price, unit: "request" };
  }
  return null;
}

function roundAmount(value: number): number {
  return Number(value.toFixed(8));
}

// 仅读取广场表达式中的数字，绝不执行服务端返回的表达式。
function miRate(item: RemotePricingItem | undefined, hasVideo: boolean): Rate | null {
  const expr = item?.billing_expr;
  if (typeof expr !== "string" || expr.length > 512) return null;
  const match = /^u\("has_video"\)>0\?tier\("video",u\("seconds"\)\*(\d+(?:\.\d+)?)\):tier\("base",u\("seconds"\)\*(\d+(?:\.\d+)?)\)$/.exec(expr.replace(/\s+/g, ""));
  if (!match) return null;
  const price = Number(match[hasVideo ? 1 : 2]);
  return positivePrice(price) ? { price, unit: "second" } : null;
}

function refVideoSecondRates(item: RemotePricingItem | undefined): { basePrice: number; refPrice: number } | null {
  const expr = item?.billing_expr;
  if (typeof expr !== "string" || expr.length > 512) return null;
  const match = /^tier\("[^"]+",u\("seconds"\)\*(\d+(?:\.\d+)?)\+u\("reference_video_seconds"\)\*(\d+(?:\.\d+)?)\)$/.exec(expr.replace(/\s+/g, ""));
  if (!match) return null;
  const basePrice = Number(match[1]);
  const refPrice = Number(match[2]);
  return positivePrice(basePrice) && positivePrice(refPrice) ? { basePrice, refPrice } : null;
}

function simpleSecondExprRate(item: RemotePricingItem | undefined): number | null {
  const expr = item?.billing_expr;
  if (typeof expr !== "string" || expr.length > 512) return null;
  const compact = expr.replace(/\s+/g, "");
  const match =
    /^(?:tier\("[^"]+",)?u\("seconds"\)\*(\d+(?:\.\d+)?)\)?$/.exec(compact) ??
    /^(?:tier\("[^"]+",)?(\d+(?:\.\d+)?)\*u\("seconds"\)\)?$/.exec(compact);
  if (!match) return null;
  const price = Number(match[1]);
  return positivePrice(price) ? price : null;
}

function lookupByResolution(byResolution: Record<string, number>, resolution: string): number | undefined {
  const exact = byResolution[resolution];
  if (positivePrice(exact)) return exact;
  const lower = resolution.toLowerCase();
  for (const [k, v] of Object.entries(byResolution)) {
    if (k.toLowerCase() === lower && positivePrice(v)) return v;
  }
  return undefined;
}

function formatDurationRange(ds: number[]): string {
  if (!ds.length) return "";
  const isContiguous = ds.every((val, idx) => idx === 0 || val === ds[idx - 1] + 1);
  return ds.length === 1 ? String(ds[0]) : isContiguous ? ds[0] + "–" + ds[ds.length - 1] : ds.join("、");
}

function joinPriceTips(parts: string[]): string {
  const unique: string[] = [];
  for (const part of parts) {
    const text = part.trim();
    if (text && !unique.includes(text)) unique.push(text);
  }
  return unique.join(" ");
}

function quote(rate: Rate, seconds: number, backup: boolean): ProviderPrice {
  const suffix = (backup ? "（内置备用价）" : "（广场公开价）") + "，实际扣费以账号账单为准。";
  const totalAmount = roundAmount(rate.unit === "second" ? rate.price * seconds : rate.price);
  const basis = rate.unit === "request" ? "每次固定收费，不乘时长" : "¥" + rate.price + "/秒 × " + seconds + " 秒";
  return { price: "¥" + totalAmount, totalAmount, tips: basis + suffix };
}

function normalizeResolution(value?: string): string | undefined {
  const key = value?.trim().toLowerCase();
  if (!key) return undefined;
  if (key === "2k") return "2K";
  if (key === "4k") return "4K";
  return /^(480|720|1080)$/.test(key) ? key + "p" : key;
}


// 新模型未收录进 MODEL_SPECS 时，从广场 /api/pricing 的描述与计费 schema 解析规格，
// 免得每上新一个模型就要跑更新小工具。解析不到的字段用保守默认值，生成时上游仍会校验。
function parseDynamicSpec(item: RemotePricingItem): ModelSpec {
  const desc = typeof item.description === "string" ? item.description : "";
  const schema = item.billing_usage_schema ?? {};
  const secondsText = [schema.seconds?.description?.zh, schema.seconds?.description?.en, desc]
    .filter((v): v is string => typeof v === "string").join(" ");
  let durations: number[] = [];
  const discrete = /(?:固定|仅)\s*(\d+(?:\s*[/、]\s*\d+)+)\s*秒/.exec(desc);
  if (discrete) durations = discrete[1].split(/[/、]/).map(v => Number(v.trim())).filter(v => v > 0);
  const range = durations.length ? null : /(\d+)\s*[-–—~]\s*(\d+)\s*秒/.exec(secondsText);
  const fixed = /固定\s*(\d+)\s*秒/.exec(desc);
  if (range) {
    const lo = Math.max(1, Number(range[1])), hi = Math.min(120, Number(range[2]));
    if (hi >= lo) durations = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  } else if (fixed) durations = [Number(fixed[1])];
  if (!durations.length) durations = Array.from({ length: 12 }, (_, i) => i + 4);
  const schemaRes = Array.isArray(schema.resolution?.enum)
    ? schema.resolution.enum.filter((v): v is string => typeof v === "string" && v !== "base") : [];
  const priceRes = (item.resolution_prices ?? [])
    .map(r => typeof r.resolution === "string" ? r.resolution.trim() : "")
    .filter(v => v && v !== "base");
  const descRes = [...desc.matchAll(/(480|720|1080|2160)p|2K|4K/gi)].map(m => m[0].toLowerCase().replace("k", "K"));
  const resolutions = [...new Set(schemaRes.length ? schemaRes : priceRes.length ? priceRes : descRes)];
  if (!resolutions.length) resolutions.push("720p");
  const schemaRatios = Array.isArray(schema.aspect_ratio?.enum)
    ? schema.aspect_ratio.enum.filter((v): v is string => typeof v === "string") : [];
  const descRatios = [...desc.matchAll(/\b(16:9|9:16|1:1|4:3|3:4|21:9|3:2|2:3)\b/g)].map(m => m[1]);
  const ratios = [...new Set(schemaRatios.length ? schemaRatios : descRatios)];
  const count = (re: RegExp, fallback: number) => {
    const m = re.exec(desc); return m ? Number(m[1]) : fallback;
  };
  const maxImages = count(/最多\s*(\d+)\s*张参考图/, count(/(\d+)\s*张参考图片/, count(/(\d+)\s*图/, 9)));
  const maxVideos = /不支持视频参考|不支持参考视频/.test(desc) ? 0
    : count(/最多\s*(\d+)\s*(?:段|个)参考视频/, count(/(\d+)\s*段参考视频/, count(/(\d+)\s*视频/, 0)));
  const maxAudios = /不支持参考音频|不支持音频/.test(desc) ? 0
    : count(/最多\s*(\d+)\s*(?:段|个)参考音频/, count(/(\d+)\s*段参考音频/, count(/(\d+)\s*音频/, 0)));
  return {
    durations,
    resolutions,
    defaultResolution: resolutions.includes("720p") ? "720p" : resolutions[0],
    defaultDuration: durations.includes(5) ? 5 : durations[0],
    maxImages, maxVideos, maxAudios,
    ratios: ratios.length ? (/\bauto\b|全比例/.test(desc) && !ratios.includes("auto") ? ["auto", ...ratios] : ratios) : ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    urlFields: true,
    httpsOnly: true,
  };
}

function specToModelInfo(spec: ModelSpec) {
  const refs: string[] = [];
  if (spec.maxImages >= 2) refs.push(`imageReference:${spec.maxImages}`);
  if (spec.maxVideos > 0) refs.push(`videoReference:${spec.maxVideos}`);
  if (spec.maxAudios > 0) refs.push(`audioReference:${spec.maxAudios}`);
  if (spec.maxImages === 1 && refs.length > 0) refs.unshift("imageReference:1");
  const mode: unknown[] = spec.klingMode === "startEndOnly"
    ? ["text", "singleImage", "startEndRequired"]
    : [...(spec.requiresAnyReference ? [] : ["text"]), ...(spec.maxImages >= 1 ? ["singleImage"] : []), ...(refs.length ? [refs] : [])];
  // 2027-01-02（3.1.25）：若模型声明了 maxSeconds（如 ss-Kling 4.5 Preview-条 的 1080p 上限 10 秒），
  // 按分辨率的实际时长上限拆行输出 durationResolutionMap，避免界面出现不支持的时长×分辨率组合。
  const ratioField = spec.ratios.length ? { ratio: spec.ratios } : {};
  if (!spec.maxSeconds) {
    return {
      mode,
      durationResolutionMap: [{
        duration: spec.durations,
        resolution: spec.resolutions,
        ...ratioField,
      }],
    };
  }
  const groups = new Map<string, { duration: number[]; resolution: string[] }>();
  for (const res of spec.resolutions) {
    const limit = spec.maxSeconds[res];
    const ds = limit !== undefined ? spec.durations.filter(d => d <= limit) : spec.durations;
    const key = ds.join(",");
    if (!groups.has(key)) groups.set(key, { duration: ds, resolution: [] });
    groups.get(key)!.resolution.push(res);
  }
  return {
    mode,
    durationResolutionMap: [...groups.values()]
      .filter(row => row.duration.length)
      .map(row => ({ ...row, ...ratioField })),
  };
}

async function resolveVideoAsync(ctx: ProviderContext, request: Pick<VideoRequest, "model" | "duration" | "resolution" | "ratio">) {
  const model = request.model?.trim();
  if (model && !Object.hasOwn(MODEL_SPECS, model)) {
    const remoteMap = await fetchRemotePricingMap(ctx);
    const item = remoteMap?.get(model);
    if (item) return resolveVideo(request, parseDynamicSpec(item));
  }
  return resolveVideo(request);
}

// 估价和生成共用同一份规格；未收录的新模型用广场描述动态解析的规格。
function resolveVideo(request: Pick<VideoRequest, "model" | "duration" | "resolution" | "ratio">, specOverride?: ModelSpec) {
  const model = request.model?.trim();
  if (!model) throw new Error("请选择视频模型");
  if (!specOverride && !Object.hasOwn(MODEL_SPECS, model)) {
    throw new Error("该模型暂未收录到当前配置，且广场目录里也找不到，请刷新模型列表后重试");
  }
  const spec = specOverride ?? MODEL_SPECS[model];
  const seconds = request.duration ?? spec.defaultDuration;
  if (seconds === undefined) throw new Error("请选择视频时长");
  if (!Number.isInteger(seconds) || !spec.durations.includes(seconds)) {
    const ds = spec.durations;
    const isContiguous = ds.every((val, idx) => idx === 0 || val === ds[idx - 1] + 1);
    const range = ds.length === 1 ? String(ds[0]) : isContiguous ? ds[0] + "–" + ds[ds.length - 1] : ds.join("、");
    throw new Error("模型 " + model + " 仅支持 " + range + " 秒整数时长");
  }
  const resolution = normalizeResolution(request.resolution) ?? spec.defaultResolution;
  if (resolution && !spec.resolutions.includes(resolution)) {
    throw new Error("模型 " + model + " 仅支持分辨率 " + spec.resolutions.join(" / "));
  }
  if (spec.maxSeconds && resolution && spec.maxSeconds[resolution] !== undefined && seconds > spec.maxSeconds[resolution]) {
    throw new Error(model + " 在 " + resolution + " 下最长 " + spec.maxSeconds[resolution] + " 秒，请缩短时长或调整分辨率");
  }
  const ratio = request.ratio?.trim() || (spec.ratios.length ? (spec.ratios.includes("16:9") ? "16:9" : spec.ratios[0]) : undefined);
  if (ratio && spec.ratios.length && !spec.ratios.includes(ratio)) {
    throw new Error("模型 " + model + " 可选画面比例为 " + spec.ratios.join("、"));
  }
  return { model, spec, seconds, resolution, ratio };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("请求已取消"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("请求已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function makeFailedError(message: string): Error {
  return Object.assign(new Error(message), { code: "MEDIA_TASK_FAILED" });
}

function isPublicHttpUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]" && host !== "::1"
    && host !== "0.0.0.0" && !host.endsWith(".local");
}

function guessExtension(mimeType: string, fallbackKind: "image" | "video" | "audio"): string {
  const normalized = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (normalized === "image/png") return "png";
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "jpg";
  if (normalized === "image/webp") return "webp";
  if (normalized === "image/gif") return "gif";
  if (normalized === "video/mp4") return "mp4";
  if (normalized === "video/webm") return "webm";
  if (normalized === "video/quicktime") return "mov";
  if (normalized === "audio/mpeg" || normalized === "audio/mp3") return "mp3";
  if (normalized === "audio/wav" || normalized === "audio/x-wav") return "wav";
  if (normalized === "audio/ogg") return "ogg";
  if (normalized === "audio/flac") return "flac";
  if (normalized === "audio/mp4" || normalized === "audio/m4a" || normalized === "audio/aac") return "m4a";
  if (fallbackKind === "image") return "png";
  if (fallbackKind === "video") return "mp4";
  return "mp3";
}

function normalizeMimeType(mimeType: string | undefined, fallbackKind: "image" | "video" | "audio"): string {
  const cleaned = mimeType?.split(";")[0]?.trim().toLowerCase();
  if (cleaned) return cleaned;
  if (fallbackKind === "image") return "image/png";
  if (fallbackKind === "video") return "video/mp4";
  return "audio/mpeg";
}

function buildMultipartBody(fields: Record<string, string>, fileBytes: Uint8Array, fileName: string, contentType: string) {
  const boundary = `----YunhuiFormBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const safeKey = key.replace(/[\r\n"]/g, "");
    chunks.push(encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${safeKey}"\r\n\r\n${value}\r\n`));
  }
  const safeName = fileName.replace(/[\r\n"]/g, "_");
  const safeType = contentType.replace(/[\r\n]/g, "");
  chunks.push(encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${safeType}\r\n\r\n`));
  chunks.push(fileBytes);
  chunks.push(encoder.encode(`\r\n--${boundary}--\r\n`));
  const merged = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: merged, contentTypeHeader: `multipart/form-data; boundary=${boundary}` };
}

async function readMediaBytes(ctx: ProviderContext, input: MediaInput, kind: "image" | "video" | "audio") {
  let bytes: Uint8Array;
  let contentType = input.mimeType;
  if (input.type === "binary") {
    bytes = input.data;
  } else if (input.type === "base64") {
    const comma = input.data.indexOf(",");
    const raw = comma >= 0 ? input.data.slice(comma + 1) : input.data;
    bytes = new Uint8Array(Buffer.from(raw, "base64"));
  } else {
    const res = await ctx.tool.fetch(input.url, {
      method: "GET",
      signal: createSignal(ctx.signal, REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`读取参考素材失败，HTTP ${res.status}`);
    bytes = new Uint8Array(await res.arrayBuffer());
    contentType = contentType || res.headers.get("content-type") || undefined;
  }
  const mimeType = normalizeMimeType(contentType, kind);
  const fileName = input.name?.trim() || `asset.${guessExtension(mimeType, kind)}`;
  return { bytes, mimeType, fileName };
}

async function readErrorDetail(ctx: ProviderContext, response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      const message = ctx.tool.errorMessage(parsed);
      if (message) return message;
    } catch {
      // 非 JSON 响应交给宿主清理。
    }
    const message = ctx.tool.errorMessage(text);
    if (message) return message;
  }
  return `HTTP ${response.status}`;
}

async function uploadToYunhuiR2(ctx: ProviderContext, apiKey: string, input: MediaInput, kind: "image" | "video" | "audio", httpsOnly = false): Promise<string> {
  if (input.type === "url" && isPublicHttpUrl(input.url) && (!httpsOnly || new URL(input.url).protocol === "https:")) return input.url;
  ctx.signal?.throwIfAborted();
  if (input.type === "url" && (!URL.canParse(input.url) || !["http:", "https:"].includes(new URL(input.url).protocol))) {
    throw new Error("参考素材地址必须是 HTTP 或 HTTPS 链接");
  }
  const { bytes, mimeType, fileName } = await readMediaBytes(ctx, input, kind);
  if (!bytes.byteLength) throw new Error("参考素材内容为空，无法上传");

  const intentRes = await ctx.tool.fetch(`${BASE_URL}/v1/storage/uploads`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ content_type: mimeType, size: bytes.byteLength }),
    signal: createSignal(ctx.signal, REQUEST_TIMEOUT_MS),
  });
  if (!intentRes.ok) {
    const detail = await readErrorDetail(ctx, intentRes);
    throw new Error(`申请素材上传失败（HTTP ${intentRes.status}）：${detail}`);
  }

  const intentJson = (await intentRes.json()) as Record<string, unknown>;
  const uploadInfo = intentJson.upload && typeof intentJson.upload === "object"
    ? (intentJson.upload as Record<string, unknown>)
    : null;
  const uploadUrl = typeof uploadInfo?.url === "string" ? uploadInfo.url : "";
  const uploadMethod = typeof uploadInfo?.method === "string" ? uploadInfo.method.toUpperCase() : "POST";
  const assetUrl = typeof intentJson.asset_url === "string" ? intentJson.asset_url : "";
  const objectKey = typeof intentJson.object_key === "string" ? intentJson.object_key : "";
  if (!uploadUrl || !isPublicHttpUrl(uploadUrl)) throw new Error("云绘素材上传接口未返回有效的上传地址");

  let uploadRes: Response;
  if (uploadMethod === "POST") {
    const rawFields = uploadInfo?.fields && typeof uploadInfo.fields === "object" ? uploadInfo.fields : {};
    const fields: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(rawFields)) {
      if (value !== undefined && value !== null) fields[key] = String(value);
    }
    const multipart = buildMultipartBody(fields, bytes, fileName, mimeType);
    uploadRes = await ctx.tool.fetch(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": multipart.contentTypeHeader },
      body: multipart.body,
      signal: createSignal(ctx.signal, DOWNLOAD_TIMEOUT_MS),
    });
  } else if (uploadMethod === "PUT") {
    const rawHeaders = uploadInfo?.headers && typeof uploadInfo.headers === "object" ? uploadInfo.headers : {};
    const headers: Record<string, string> = Object.create(null);
    let hasContentType = false;
    for (const [key, value] of Object.entries(rawHeaders)) {
      const name = key.toLowerCase();
      if (value === undefined || value === null || name === "authorization") continue;
      headers[key] = String(value);
      if (name === "content-type") hasContentType = true;
    }
    if (!hasContentType) headers["Content-Type"] = mimeType;
    uploadRes = await ctx.tool.fetch(uploadUrl, {
      method: "PUT",
      headers,
      body: new Uint8Array(bytes),
      signal: createSignal(ctx.signal, DOWNLOAD_TIMEOUT_MS),
    });
  } else {
    throw new Error("云绘返回了不支持的素材上传方法");
  }
  if (!uploadRes.ok) {
    const detail = await readErrorDetail(ctx, uploadRes);
    throw new Error(`上传参考素材失败（HTTP ${uploadRes.status}）：${detail}`);
  }
  if (assetUrl && isPublicHttpUrl(assetUrl)) return assetUrl;

  if (objectKey) {
    const urlRes = await ctx.tool.fetch(`${BASE_URL}/v1/storage/urls`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ object_key: objectKey, expires_in: 86400 }),
      signal: createSignal(ctx.signal, REQUEST_TIMEOUT_MS),
    });
    if (!urlRes.ok) {
      const detail = await readErrorDetail(ctx, urlRes);
      throw new Error(`获取素材读取链接失败（HTTP ${urlRes.status}）：${detail}`);
    }
    const urlJson = (await urlRes.json()) as Record<string, unknown>;
    if (typeof urlJson.asset_url === "string" && isPublicHttpUrl(urlJson.asset_url)) return urlJson.asset_url;
  }
  throw new Error("素材上传成功，但未返回有效的素材读取地址");
}

function extractTaskError(ctx: ProviderContext, data: Record<string, unknown>): string {
  for (const value of [data.error, data.message, data.fail_reason]) {
    if (value === undefined || value === null || value === "") continue;
    const message = ctx.tool.errorMessage(value);
    if (message) return message;
  }
  return "视频生成失败，请检查提示词、参考素材或账户余额";
}

async function downloadCompletedVideo(ctx: ProviderContext, apiKey: string, taskId: string): Promise<MediaAsset[] | "not_ready"> {
  ctx.signal?.throwIfAborted();
  const contentUrl = `${BASE_URL}/v1/videos/${encodeURIComponent(taskId)}/content`;
  const response = await ctx.tool.fetch(contentUrl, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}` },
    redirect: "follow",
    signal: createSignal(ctx.signal, DOWNLOAD_TIMEOUT_MS),
  });
  if (response.status === 409) return "not_ready";
  if (!response.ok) {
    const detail = await readErrorDetail(ctx, response);
    if (detail.includes("artifact_not_ready")) return "not_ready";
    throw new Error(`下载生成结果失败（HTTP ${response.status}）：${detail}`);
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("application/json")) {
    const json = (await response.json()) as Record<string, unknown>;
    const candidateUrl = [json?.url, json?.video_url, json?.download_url].find(
      (value): value is string => typeof value === "string" && Boolean(value),
    );
    if (candidateUrl && URL.canParse(candidateUrl) && ["https:", "http:"].includes(new URL(candidateUrl).protocol)) {
      return [{ mediaType: "video", type: "url", url: candidateUrl }];
    }
    throw new Error("视频下载接口返回了 JSON，但未包含有效的视频地址");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.byteLength) throw new Error("下载到的视频内容为空");
  const mimeType = contentType.split(";")[0]?.trim() || "video/mp4";
  if (!mimeType.startsWith("video/") && mimeType !== "application/octet-stream" && mimeType !== "binary/octet-stream") {
    throw new Error("下载结果并非视频文件，请检查原任务。");
  }
  return [{ mediaType: "video", type: "binary", data: bytes, mimeType: mimeType.startsWith("video/") ? mimeType : "video/mp4" }];
}

async function pollAndDownloadVideo(ctx: ProviderContext, apiKey: string, taskId: string): Promise<MediaAsset[]> {
  const statusUrl = `${BASE_URL}/v1/videos/${encodeURIComponent(taskId)}`;
  const signal = createSignal(ctx.signal, MAX_WAIT_MS);
  const taskContext: ProviderContext = { config: ctx.config, tool: ctx.tool, signal };
  try {
    while (true) {
      signal.throwIfAborted();
      let statusRes: Response;
      try {
        statusRes = await ctx.tool.fetch(statusUrl, {
          method: "GET",
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: createSignal(signal, REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (signal.aborted) throw error;
        await sleep(POLL_INTERVAL_MS, signal);
        continue;
      }
      if (statusRes.status === 401 || statusRes.status === 403) {
        const detail = await readErrorDetail(ctx, statusRes);
        throw new Error(`查询任务鉴权失败（HTTP ${statusRes.status}）：${detail}`);
      }
      if (statusRes.status === 404 || statusRes.status === 410) {
        const detail = await readErrorDetail(ctx, statusRes);
        throw makeFailedError("任务已不存在或结果已过期（HTTP " + statusRes.status + "）:" + detail);
      }
      if (statusRes.status === 429 || statusRes.status >= 500) {
        await sleep(POLL_INTERVAL_MS, signal);
        continue;
      }
      if (!statusRes.ok) {
        const detail = await readErrorDetail(ctx, statusRes);
        throw new Error(`查询任务状态失败（HTTP ${statusRes.status}）：${detail}`);
      }
      let data: Record<string, unknown>;
      try {
        data = (await statusRes.json()) as Record<string, unknown>;
      } catch {
        signal.throwIfAborted();
        await sleep(POLL_INTERVAL_MS, signal);
        continue;
      }
      signal.throwIfAborted();
      const status = typeof data?.status === "string" ? data.status.trim().toLowerCase() : "";
      if (!status) throw new Error("查询结果缺少任务状态，请稍后恢复原任务");
      if (status === "completed") {
        const downloaded = await downloadCompletedVideo(taskContext, apiKey, taskId);
        signal.throwIfAborted();
        if (downloaded !== "not_ready") return downloaded;
      } else if (["failed", "failure", "error", "rejected", "cancelled", "canceled", "expired"].includes(status)) {
        throw makeFailedError(extractTaskError(ctx, data));
      }
      await sleep(POLL_INTERVAL_MS, signal);
    }
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (signal.aborted) {
      throw new Error(`等待视频生成超时（任务 ID：${taskId}），任务可能仍在远端处理中`);
    }
    throw error;
  }
}

export default {
  id: "yunhuiApi",
  label: "云绘API",
  // 2026-12-28 升版 3.1.13：福利款-happywan 降价（按条 480p 3.5→3 元、720p 4.2→4 元，1080p 5 元不变）；款数不变（内置 38 / 广场 39）
  // 2026-12-28 升版 3.1.14（未推送中间状态，22:37 巡检，已被 3.1.15 取代）：当时广场 39→41 款、内置 38→40 款（上新 sc-seedance-2.5-720、撸口子-seedance-2.6、福利-seedance-2.5-480；下架 速刷-seedance-2.6-flash；修改 VA-seedance-2.6flash；上新-seedance-2.6 降价 4.5→4 元/条）。
  // 2026-12-29 升版 3.1.15（历史，已被 3.1.16 取代；04:37 巡检、04:38 复核，叠加于未推送 3.1.14 之上）：当时广场 41→40 款、内置 40→39 款（+2 上新 -3 下架）。
  // 2026-12-29 升版 3.1.16（历史，已被 3.1.17 取代；16:37 巡检、16:38 复核，基线 10:38）：当时广场 40→37 款、内置 39→36 款（+1 上新 -4 下架）。
  // 2026-12-29 升版 3.1.17（历史，已被 3.1.18 取代；23:15 巡检、23:15 二次复核，基线 16:38）：当时广场 37→40 款、内置 36→39 款（+3 上新 cc-seedance-2.5-480/720/1080）。
  // 2026-12-30 升版 3.1.18（历史，已被 3.1.19 取代；04:37 巡检、04:38 二次复核，基线 2026-12-29 23:15）：广场 40→39 款、内置 39→38 款（-1 下架 新bb-seedance-2.5-720p；wt-seedance-2.5-720 曾改为不支持参考视频）。
  // 2026-12-30 升版 3.1.19（历史，已被 3.1.20 取代；16:37 巡检、16:38 二次复核一致，相对已推送基线 2026-12-30 04:38）：当时广场在售仍 39 款、内置仍 38 款（上新 速刷-seedance-2.6-1080 与 特惠-magi-2.5-1080p；下架 特价-seedance-2.0-mini 与 特惠-magi-2-1080p；wt-seedance-2.5-720 反转 3.1.18 改动恢复支持参考视频 maxVideos 0→10 并恢复 maxAudioVideoAssets: 10）。广场仍有 X特价-happywan 未内置（靠动态解析），未改动。
  // 2026-12-31 升版 3.1.20（历史，已被 3.1.21 取代；04:37 巡检、04:38 二次复核一致，相对基线 2026-12-30 22:38）：当时广场在售视频 39→38 款、内置 38→37 款（下架 1 款 SD：uu-seedance-2.6-按秒）。
  // 2026-12-31 升版 3.1.21（历史，已被 3.1.22 取代；22:37 巡检，相对本地 3.1.20；远程 GitHub 仍为 3.1.19）：当时广场在售视频 38→37 款、内置 37→36 款（下架 1 款 SD：速刷-seedance-2.6-1080）。
  // 2027-01-01 升版 3.1.22（历史，已被 3.1.23 取代；08:48 巡检 / 二次复核一致，相对本地 3.1.21；远程 GitHub 仍为 3.1.19）：广场在售视频 37→39 款、内置 36→38 款（上新 4 款：官渠-seedance-2.5-720、官渠-seedance-2.5-1080、BT-kling-4.5-1080-V2、福利款-happywan-V2；下架 2 款旧版：BT-kling-4.5-1080、福利款-happywan）。广场仍有 X特价-happywan 未内置（靠动态解析），未改动。
  // 2027-01-02 升版 3.1.23（历史，已被 3.1.24 取代；00:05 巡检 / 二次复核一致，相对 2027-01-01 17:16 本地 3.1.22；远程 GitHub 仍为 3.1.19）：当时广场在售视频 39→40 款、内置 38→39 款（上新 3 款：ZT-happywan、ZT-Seedance 2.5、ZT-Seedance 2.6；下架 2 款：原生满血-seedance-2.5-按秒、官渠-seedance-2.5-1080，官渠-seedance-2.5-720 仍在架保留）。广场仍有 X特价-happywan 未内置（靠动态解析），未改动。
  // 2027-01-02 升版 3.1.24（历史，已被 3.1.25 取代；08:52 巡检 / 二次复核一致，相对 2027-01-02 00:05 本地 3.1.23；推送状态未确认）：广场在售视频 40→41 款、内置 39→40 款（上新 1 款：速刷kling-v4.5-480 固定 480p 按次 2.5 元/条；参数变化 BT-kling-4.5-1080-V2 当时仅开放 480p/3.5 元，3.1.25 已恢复 1080p；价格变化 特价福利-happywan-按秒 1080p 0.25→0.29 元/秒）。广场仍有 X特价-happywan 未内置（靠动态解析），未改动。
  // 2027-01-02 升版 3.1.25（16:01 巡检 / 二次复核一致，相对 2027-01-02 08:52 本地 3.1.24）：广场在售视频 41→45 款、内置 40→44 款（上新 4 款：ss-Kling 4.5 Preview-条、ss-Wan3-480-残秒、ss-seedance-2.0mini、ss-速刷-MAGI-2；参数变化 BT-kling-4.5-1080-V2 恢复 480p/1080p 默认 1080p、按次 3.5/5.5 元）。广场仍有 X特价-happywan 未内置（靠动态解析），未改动。
  version: "3.1.25",
  apiUrl: "https://ai.yunhuiart.cn",
  modelsUrl: "https://ai.yunhuiart.cn/v1/models?type=video",

  // /v1/models 只给 id，参数从广场 /api/pricing 的描述与 schema 补齐；
  // 列表以当前在架为准整体替换，下架模型自动删除。
  async transformModels(this: ProviderContext, payload: unknown) {
    const raw = (payload as { data?: unknown })?.data;
    const v1Available = Array.isArray(raw);
    const ids = (Array.isArray(raw) ? raw : [])
      .map(item => typeof (item as { id?: unknown })?.id === "string" ? (item as { id: string }).id.trim() : "")
      .filter(Boolean);
    const remoteMap = await fetchRemotePricingMap(this);
    // 广场 /api/pricing 的 data 才是当前在架名单（与广场页面 45 个一致，2027-01-02 16:01）；
    // /v1/models 会混入已下架模型，只在广场接口失败时兜底。
    const plazaIds = [...(remoteMap?.keys() ?? [])];
    const wanted = remoteMap && v1Available ? ids.filter(id => plazaIds.includes(id)) : remoteMap ? plazaIds : ids;
    const onlySd = this.config.onlySd === true;
    const seen = new Set<string>();
    const data: Record<string, unknown>[] = [];
    for (const id of wanted) {
      if (onlySd && !/seedance|seedence|\bsd\b/i.test(id)) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      const item = remoteMap?.get(id);
      const spec = Object.hasOwn(MODEL_SPECS, id) ? MODEL_SPECS[id]
        : item ? parseDynamicSpec(item) : null;
      if (!spec && !remoteMap) continue;
      data.push({
        id, label: id, type: "video",
        ...(spec ? { modelInfo: specToModelInfo(spec) } : {}),
      });
    }
    return { data };
  },
  // 2026-12-28（3.1.14，未推送中间状态，已被 3.1.15 取代）：当时内置 40 款/广场 41 款，其中 福利-seedance-2.5-480 已下架。
  // 2026-12-29（3.1.15，历史，已被 3.1.16 取代）：当时内置 39 款、广场 40 款。
  // 2026-12-29（3.1.16，历史，已被 3.1.17 取代）：当时内置 36 款、广场 37 款。
  // 2026-12-29（3.1.17，历史，已被 3.1.18 取代）：当时内置 39 款、广场 40 款。
  // 2026-12-30（3.1.18，历史，已被 3.1.19 取代）：当时内置 38 款、广场 39 款，wt-seedance-2.5-720 曾记为不支持参考视频。
  // 2026-12-30（3.1.19，历史，已被 3.1.20 取代）：当时更新日期为 2026-12-30、内置仍 38 款/广场 39 款；新增 速刷-seedance-2.6-1080、特惠-magi-2.5-1080p（多参考模式待实测），移除 特价-seedance-2.0-mini、特惠-magi-2-1080p 在架说明，wt-seedance-2.5-720 改回支持参考视频（maxVideos 10、maxAudioVideoAssets 10）。
  // 2026-12-31（3.1.20，历史，已被 3.1.21 取代；巡检 04:37 / 04:38 复核）：当时内置 37 款/广场 38 款；历史注明 3.1.20 已下架移除 uu-seedance-2.6-按秒。
  // 2026-12-31（3.1.21，历史，已被 3.1.22 取代；巡检 22:37）：当时更新日期 2026-12-31、内置 36 款/广场 37 款。
  // 2027-01-01（3.1.22，历史，已被 3.1.23 取代；巡检 08:48）：当时更新日期 2027-01-01、巡检 08:48、内置 38 款/广场 39 款；上新 4 款、下架 2 款旧版（BT-kling-4.5-1080、福利款-happywan）。
  // 2027-01-02（3.1.23，历史，已被 3.1.24 取代；巡检 00:05）：当时更新日期 2027-01-02、巡检 00:05、内置 39 款/广场 40 款。
  // 2027-01-02（3.1.24，历史，已被 3.1.25 取代；巡检 08:52）：当时更新日期 2027-01-02、巡检 08:52、内置 40 款/广场 41 款；新增 速刷kling-v4.5-480 规格与价格说明，修正 BT-kling-4.5-1080-V2 当时仅 480p/3.5 元叙述，注明 特价福利-happywan-按秒 1080p 0.25→0.29 元/秒。
  // 2027-01-02（3.1.25，巡检 16:01）：更新日期 2027-01-02、巡检 16:01、内置改 44 款/广场改 45 款；新增 4 款上新规格/价格说明，恢复 BT-kling-4.5-1080-V2 的 480p/1080p（3.5/5.5 元）叙述。
  readme: "已内置 44 款视频模型规格（公开广场在售 45 款，未内置型号如 X特价-happywan 由广场接口动态解析；更新日期：2027-01-02，巡检 16:01；本轮上新 4 款、参数变化 1 款），支持在 Toonflow 中点击「获取模型」拉取当前密钥可用名单与广场在售名单交集。\n- 请在配置中填写云绘 API Key。人民币估价优先读取广场实时价并缓存 5 分钟，失败时使用内置备用价并标注；未填提示词或尚未添加参考素材时亦可预估价格，实际扣费以账号账单为准。\n- 账户余额查询：请在配置中可选填写「余额只读令牌」（登录 https://ai.yunhuiart.cn/balance-access/ 创建 yhbal_ 开头的只读令牌），余额数值与站内显示一致（单位：元）；不填不影响生成，仅查询余额时会提示填写。\n- 支持通过「获取模型」同步账号可见模型；价格接口故障时按 Key 可用名单降级，但无内置规格的新模型不会写入配置。若拉到已收录规格外的新模型，生成视频时会先拦下并提醒运行更新小工具。\n- ss-Kling 4.5 Preview-条（ID 含空格）支持 480p（默认，4–40 秒）与 1080p（4–10 秒），整数秒默认 10 秒、默认比例 21:9（注：当前公共比例解析在省略比例时默认回落 16:9），比例 21:9/16:9/4:3/1:1/3:4/9:16，仅支持文生、首帧或首尾帧（最多 2 张图），不支持参考视频/音频，提示词最多 10000 字符，按次计费 480p 1.8 元/1080p 1.8 元（不乘时长）。\n- ss-Wan3-480-残秒 固定 480p、2–13 秒整数（默认 5 秒）、默认比例 16:9，比例 auto/16:9/9:16/1:1/4:3/3:4，参考图≤10、参考音频≤5、合计≤15、不支持参考视频，提示词最多 20000 字符，按次计费 0.7 元/条（广场无 resolution_prices，model_price=0.7，不乘时长）。\n- ss-seedance-2.0mini 固定 480p、5–15 秒整数（默认 5 秒）、默认比例 16:9，比例 16:9/9:16/1:1/4:3/3:4/21:9，参考图≤9、参考视频≤3、参考音频≤3、合计≤15，提示词最多 20000 字符，按次计费 0.8 元/条（广场无 resolution_prices，model_price=0.8，不乘时长，参考视频不加价）。\n- ss-速刷-MAGI-2 固定 1080p、纯文本 4–30 秒、带图片或音频 4–25 秒（默认 15 秒）、默认比例 21:9（注：当前公共比例解析在省略比例时默认回落 16:9），比例 21:9/16:9/4:3/1:1/3:4/9:16，参考图≤10、参考音频≤5、合计≤15、可单独参考音频、不支持参考视频，提示词最多 10000 字符，按次计费 1.8 元/条（广场无 resolution_prices，model_price=1.8，不乘时长）。\n- 速刷kling-v4.5-480 固定 480p、4–29 秒整数（默认 10 秒）、比例 16:9/9:16/1:1/4:3/3:4/21:9，仅支持文生视频或上传 1 张首帧图（maxImages 1），不支持尾帧、参考视频或参考音频，按次计费 2.5 元/条（广场无 resolution_prices，model_price=2.5，不乘时长）。\n- ZT-happywan 支持 480p/720p（默认 720p）、2–45 秒整数（默认 5 秒）、比例 16:9/9:16/1:1/4:3/3:4/21:9（描述写不指定比例由模型决定；注：当前公共比例解析在省略比例时默认回落 16:9），参考图≤50、参考音频≤10、素材合计≤60、不支持参考视频，按次计费 480p 2.5 元/720p 3.5 元（不乘时长，参考素材不加价）。\n- ZT-Seedance 2.5（ID 含空格）支持 480p/720p（默认 720p）、5–30 秒整数（默认 5 秒）、比例 16:9/9:16/1:1/4:3/3:4/21:9（描述写不指定比例由模型决定；注：当前公共比例解析在省略比例时默认回落 16:9），参考图≤30、参考音频≤10、素材合计≤40、不支持参考视频，按次计费 480p 3.3 元/720p 3.7 元（不乘时长，参考素材不加价）。\n- ZT-Seedance 2.6（ID 含空格）固定 720p、5–30 秒整数（默认 5 秒）、比例 16:9/9:16/1:1/4:3/3:4/21:9（描述写不指定比例由模型决定；注：当前公共比例解析在省略比例时默认回落 16:9），参考图≤30、参考音频≤10、素材合计≤40、不支持参考视频，按次计费 3.7 元/条（广场无 resolution_prices，model_price=3.7，不乘时长）。\n- BT-kling-4.5-按秒 仅支持文字、首帧或首尾帧（最多 2 张图）；480p 选择 3–9 秒将原样提交，上游可能拒绝。\n- BT-kling-4.5-1080-V2 支持 480p/1080p（默认 1080p；3.1.25 已恢复 1080p 档）、3–45 秒整数（默认 10 秒）、比例 16:9/9:16/1:1/4:3/3:4/21:9，仅支持文字、首帧或首尾帧（最多 2 张图，第一张为首帧、第二张为尾帧），不支持其他参考素材或音频开关，按次 480p 3.5 元/1080p 5.5 元。（旧版 BT-kling-4.5-1080 已于 3.1.22 下架。）\n- 特价-Kling-4.5-480p 仅支持文字、首帧或首尾帧（最多 2 张图），提示词最多 12000 字符。\n- pw-Kling 4.5（ID 含空格）支持文生、1 张首帧、2 张首尾帧及 3–10 张全能参考，提示词最多 20000 字符，请通过参考图传入。\n- Jo-vidu-q4-nopeak 参考素材合计最多 18 份；VA-seedance-2.6flash 参考素材合计最多 15 份（参考图最多 10 张、参考音频最多 5 段，不支持参考视频，提示词最多 10000 字符）。\n- X-muse-2.0 参考素材合计最多 30 份，提示词最多 25000 字符。\n- 官渠-seedance-2.5-720 固定 720p、5–30 秒整数（默认 5 秒）、比例 16:9/9:16/1:1/4:3/3:4/21:9（描述写不指定比例由模型决定；注：当前公共比例解析在省略比例时默认回落 16:9），参考图≤30、参考视频≤10、参考音频≤10、素材合计≤50，按次 4.8 元（不乘时长，参考素材不加价）。（同系 官渠-seedance-2.5-1080 已于 3.1.23 下架。）\n- 官渠-seedance-2.6-720 支持首尾帧（请通过参考图传入）、最多 30 张图与 10 段音频，不支持参考视频，提示词最多 10000 字符。\n- PW-muse-video-2 与 mi-seedance2.5-1080p 省略比例时交由平台决定。\n- 满参-seedance-2.6-720p 默认比例为 auto，混合素材最多 30 项。\n- 按秒-seedance-2.6 若附带参考视频，实测总时长四舍五入后与生成秒数相加计费（取整须为正数且取整前不超生成时长）；估价缺少参考视频时长时仅显示起步价。\n- 特价福利-happywan-按秒 参考素材合计最多 60 份，提示词最多 25000 字符，按秒 480p 0.12 元/720p 0.18 元/1080p 0.29 元（3.1.24 1080p 由 0.25 上调至 0.29）；若附带参考视频，参考视频时长合计向上取整到秒按同档秒价另收，估价缺少参考视频时长时仅显示起步价。\n- 福利款-happywan-V2 支持 2–45 秒整数（默认 5 秒）、480p/720p（默认）/1080p、比例 16:9/9:16/1:1/4:3/3:4/21:9，参考图≤50、参考视频≤10、参考音频≤10、素材合计≤60，按次 480p 3.5 元/720p 4.5 元/1080p 5.5 元（不乘时长，参考素材不加价）。（旧版 福利款-happywan 已于 3.1.22 下架。）\n- 上新-happywan 支持 480p（默认）/720p/1080p、5–45 秒（默认 5 秒），参考图≤50、参考视频≤10、参考音频≤10、素材合计≤50（参考视频总时长≤45 秒）；按次 480p 4 元/720p 4.5 元/1080p 6 元（不乘时长，参考素材不加价）。\n- sc-seedance-2.5-720 参考素材合计最多 50 份（图≤30、音≤10、视频≤10），提示词最多 20000 字符，按次 4.2 元/条。\n- cc-seedance-2.5-480 / cc-seedance-2.5-720 / cc-seedance-2.5-1080 分别固定 480p / 720p / 1080p、5–30 秒整数，参考图≤30、参考视频≤10、参考音频≤10，按秒 0.19 / 0.23 / 0.29 元/秒；Seedance 2.5 技术人脸，不支持群像，不支持视频参考带真人脸，须遮盖或使用白膜。\n- mi-seedance2.5-1080p 有参考视频时按另一档单价计费。\n- 上新-magi-2-1080p 参考音频需搭配图片且合计不超过 30 秒。\n- 特惠-magi-2.5-1080p 固定 1080p、4–30 秒（默认 5 秒）、默认比例 16:9，参考图≤30、参考视频≤10、参考音频≤10、素材合计≤50，按次 3.5 元/条（不乘时长），多参考模式待实测。（注：3.1.23 已下架移除 原生满血-seedance-2.5-按秒 与 官渠-seedance-2.5-1080；3.1.22 已下架移除旧版 BT-kling-4.5-1080 与 福利款-happywan；3.1.21 已下架移除 速刷-seedance-2.6-1080；3.1.20 已下架移除 uu-seedance-2.6-按秒；3.1.19 已下架移除 特价-seedance-2.0-mini 与旧款 特惠-magi-2-1080p。）\n- pw-pixverse-v7 按专项文档与广场计费不支持参考视频，每段参考音频须为 3–30 秒。\n- 官转-happywan-按秒 支持 4–45 秒。\n- wt-seedance-2.5-720 支持参考图最多 30 张、参考视频最多 10 个、参考音频最多 10 段，音视频合计最多 10 项，所有素材合计最多 30 项，提示词最多 15000 字，按条 4.5 元/条。\n- 素材上传与任务恢复沿用云绘 R2 接口及原任务编号恢复机制。",
  rules: RULES,
  models: [],

  // 余额：使用只读令牌（yhbal_）查询账户余额，数值与站内显示一致（单位：元）。
  async getBalance(this: ProviderContext): Promise<ProviderBalance> {
    this.signal?.throwIfAborted();
    const balanceToken = this.config.balanceToken?.trim().replace(/^Bearer\s+/i, "");
    if (!balanceToken) {
      throw new Error(
        "请先在云绘供应商设置中填写「余额只读令牌」（可在 https://ai.yunhuiart.cn/balance-access/ 创建 yhbal_ 只读令牌）",
      );
    }
    const res = await this.tool.fetch(`${BASE_URL}/api/account/balance`, {
      method: "GET",
      headers: { Authorization: `Bearer ${balanceToken}` },
      signal: createSignal(this.signal, PRICING_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = await readErrorDetail(this, res);
      const extra = detail && detail !== `HTTP ${res.status}` ? `：${detail}` : "";
      if (res.status === 401) {
        throw new Error(
          `余额只读令牌无效、已过期或已撤销，请前往 https://ai.yunhuiart.cn/balance-access/ 检查或重新创建 yhbal_ 令牌（HTTP 401）${extra}`,
        );
      }
      if (res.status === 405) {
        throw new Error(`余额查询接口请求方式不受支持（HTTP 405）${extra}`);
      }
      if (res.status === 503) {
        throw new Error(`云绘余额查询服务暂时不可用或正在维护中，请稍后重试（HTTP 503）${extra}`);
      }
      throw new Error(`查询账户余额失败（HTTP ${res.status}）${extra}`);
    }
    const json = (await res.json().catch(() => null)) as {
      success?: boolean;
      data?: Record<string, unknown>;
      message?: unknown;
    } | null;
    if (!json || json.success === false || !json.data || typeof json.data !== "object") {
      const reason = json ? this.tool.errorMessage(json) : "";
      throw new Error(reason ? `查询账户余额失败：${reason}` : "余额接口返回格式异常");
    }
    const rawBalance = json.data.balance;
    const balance =
      typeof rawBalance === "number"
        ? rawBalance
        : typeof rawBalance === "string" && rawBalance.trim() !== ""
          ? Number(rawBalance.trim())
          : NaN;
    if (!Number.isFinite(balance)) {
      throw new Error("余额接口未返回有效的账户余额数值");
    }
    return {
      balance,
      unit: "元",
    };
  },

  async getPrice(this: ProviderContext, request: ProviderPriceRequest): Promise<ProviderPrice | null> {
    this.signal?.throwIfAborted();
    if (request.type !== "video") return null;
    const model = request.model?.trim();
    if (!model) return null;

    const remoteMap = await fetchRemotePricingMap(this);
    this.signal?.throwIfAborted();
    const item = remoteMap?.get(model);

    const hasBuiltInSpec = Object.hasOwn(MODEL_SPECS, model);
    const spec: ModelSpec | null = hasBuiltInSpec
      ? MODEL_SPECS[model]
      : item
        ? parseDynamicSpec(item)
        : null;
    if (!spec) return null;

    let fallback: FallbackPricingEntry | undefined = Object.hasOwn(FALLBACK_PRICING, model)
      ? FALLBACK_PRICING[model]
      : undefined;
    if (!fallback && item) {
      // 新模型没有内置备用价时，从广场公开价推导。
      const rows = (item.resolution_prices ?? []).filter(r => positivePrice(r.price));
      if (rows.length) {
        const byResolution: Record<string, number> = {};
        for (const r of rows) {
          const norm = typeof r.resolution === "string" ? normalizeResolution(r.resolution) : undefined;
          if (norm && norm.toLowerCase() !== "base") byResolution[norm] = r.price!;
        }
        const base = rows.find(r => r.resolution?.trim().toLowerCase() === "base") ?? rows[0];
        const unit = base.unit?.toLowerCase() === "second" ? "second" : "request";
        fallback = Object.keys(byResolution).length
          ? { unit, byResolution }
          : { unit, price: base.price! };
      } else {
        const exprRef = refVideoSecondRates(item);
        const exprSec = simpleSecondExprRate(item);
        if (exprRef) {
          fallback = { unit: "second", price: exprRef.basePrice, refVideoSecondPrice: exprRef.refPrice };
        } else if (exprSec !== null) {
          fallback = { unit: "second", price: exprSec };
        } else if (positivePrice(item.model_price)) {
          fallback = { unit: /seconds/.test(item.billing_expr ?? "") ? "second" : "request", price: item.model_price };
        }
      }
    }
    if (!fallback) return null;

    const extraTips: string[] = [];

    // 时长：缺省或不合法时回退模型默认，不阻断报价
    const defaultSeconds = spec.defaultDuration ?? (spec.durations.includes(5) ? 5 : spec.durations[0]);
    let seconds = defaultSeconds;
    let durationDefaulted = false;
    if (request.duration !== undefined) {
      if (Number.isInteger(request.duration) && (!spec.durations.length || spec.durations.includes(request.duration))) {
        seconds = request.duration;
      } else {
        extraTips.push(
          `模型仅支持 ${formatDurationRange(spec.durations)} 秒整数时长，已按默认 ${seconds} 秒估算。`,
        );
      }
    } else {
      durationDefaulted = true;
    }

    // 分辨率：缺省时优先模型默认，无默认则逐档列价；不合法时回退默认或逐档列价
    const requestedRes = normalizeResolution(request.resolution);
    let resolution: string | undefined = spec.defaultResolution;
    let resolutionDefaulted = false;
    if (requestedRes) {
      const matchedRes = spec.resolutions.find(r => r.toLowerCase() === requestedRes.toLowerCase());
      if (matchedRes) {
        resolution = matchedRes;
      } else if (!spec.resolutions.length) {
        resolution = requestedRes;
      } else {
        extraTips.push(
          `模型仅支持分辨率 ${spec.resolutions.join(" / ")}，以下按${resolution ? `默认 ${resolution}` : "可选档位"}估算。`,
        );
      }
    } else if (resolution && spec.resolutions.length > 1) {
      resolutionDefaulted = true;
    }

    if (spec.maxSeconds && resolution && spec.maxSeconds[resolution] !== undefined && seconds > spec.maxSeconds[resolution]) {
      const limit = spec.maxSeconds[resolution];
      extraTips.push(`${model} 在 ${resolution} 下最长 ${limit} 秒，以下按 ${limit} 秒估算。`);
      seconds = limit;
      durationDefaulted = false;
    }

    const requestedRatio = request.ratio?.trim();
    if (requestedRatio && spec.ratios.length && !spec.ratios.includes(requestedRatio)) {
      extraTips.push(`模型可选画面比例为 ${spec.ratios.join("、")}。`);
    }

    // 附加参数、提示词超长、模式/参考素材校验均仅作 tips 提醒，不阻断报价
    if (request.generateAudio === true) {
      extraTips.push("云绘此接口无单独音频生成开关，音频参数未计入估价。");
    }
    if (request.watermark === true) {
      extraTips.push("云绘此接口无单独水印开关，水印参数未计入估价。");
    }
    if (request.other && Object.keys(request.other).some(k => request.other?.[k] !== undefined)) {
      extraTips.push("额外参数未计入估价，以实际账单为准。");
    }
    const promptText = typeof request.prompt === "string" ? request.prompt.trim() : "";
    if (spec.promptMaxChars !== undefined && Array.from(promptText).length > spec.promptMaxChars) {
      extraTips.push(`提示词超过上限（最多 ${spec.promptMaxChars} 字符），生成前请精简。`);
    }

    const isKling = spec.klingMode === "startEndOnly";
    const imageCount = (request.images?.length ?? 0) + Number(!!request.firstFrame) + Number(!!request.lastFrame);
    const videoCount = request.videos?.length ?? 0;
    const audioCount = request.audios?.length ?? 0;

    if (request.mode && !Array.isArray(request.mode) && !["text", "singleImage", ...(isKling ? ["startEndRequired"] : [])].includes(request.mode)) {
      extraTips.push("当前模型不支持独立首尾帧模式，以下按基础参数估算。");
    }
    if (request.lastFrame) {
      if (!isKling) {
        extraTips.push("当前模型不支持独立尾帧，生成时请改用参考图传入。");
      } else if (!request.firstFrame || (request.images?.length ?? 0) > 0) {
        extraTips.push("首尾帧模式需同时提供首帧且勿与参考图混用。");
      }
    }
    if (request.mode === "text" && imageCount > 0) {
      extraTips.push("文生视频模式生成时不支持参考图。");
    } else if (request.mode === "singleImage" && imageCount > 1) {
      extraTips.push("单图模式生成时仅支持 1 张图片。");
    } else if (request.mode === "startEndRequired" && imageCount > 2) {
      extraTips.push("首尾帧模式生成时仅支持 2 张图片。");
    }
    if (imageCount > spec.maxImages) {
      extraTips.push(`参考图片超过上限（最多 ${spec.maxImages} 张），以下先按当前参数估算。`);
    }
    if (videoCount > spec.maxVideos) {
      extraTips.push(
        spec.maxVideos === 0
          ? "该模型不支持参考视频，生成前请移除参考视频。"
          : `参考视频超过上限（最多 ${spec.maxVideos} 段），以下先按当前参数估算。`,
      );
    }
    if (audioCount > spec.maxAudios) {
      extraTips.push(
        spec.maxAudios === 0
          ? "该模型不支持参考音频，生成前请移除参考音频。"
          : `参考音频超过上限（最多 ${spec.maxAudios} 段），以下先按当前参数估算。`,
      );
    }
    if (spec.maxAudioVideoAssets !== undefined && videoCount + audioCount > spec.maxAudioVideoAssets) {
      extraTips.push(`参考音视频合计超过上限（最多 ${spec.maxAudioVideoAssets} 项）。`);
    }
    if (spec.maxTotalAssets !== undefined && imageCount + videoCount + audioCount > spec.maxTotalAssets) {
      extraTips.push(`参考素材合计超过上限（最多 ${spec.maxTotalAssets} 份）。`);
    }
    if (spec.requiresImageWithAudio && audioCount > 0 && imageCount === 0) {
      extraTips.push("参考音频需搭配图片使用。");
    }
    // 2027-01-02（3.1.25）：提醒带参考图/视频/音频时的时长上限（如 ss-速刷-MAGI-2 带图或音频最长 25 秒），不阻断估价。
    if (spec.maxDurationWithReference !== undefined && (imageCount > 0 || videoCount > 0 || audioCount > 0) && seconds > spec.maxDurationWithReference) {
      extraTips.push(`带参考素材时最长支持 ${spec.maxDurationWithReference} 秒，生成前请缩短时长。`);
    }
    if (spec.audioDurationRange && request.audios?.some(a => a.duration !== undefined &&
        (!Number.isFinite(a.duration) || a.duration < spec.audioDurationRange![0] || a.duration > spec.audioDurationRange![1]))) {
      extraTips.push(`每段参考音频须为 ${spec.audioDurationRange[0]}–${spec.audioDurationRange[1]} 秒。`);
    }

    const options = resolution ? [resolution] : (spec.resolutions.length ? spec.resolutions : ["base"]);
    const hasVideo = videoCount > 0;
    const pricedOptions: { size: string; estimate: ProviderPrice; usesSeconds: boolean }[] = [];

    for (const size of options) {
      let estimate: ProviderPrice;
      let usesSeconds = false;
      const effectiveSeconds =
        spec.maxSeconds && spec.maxSeconds[size] !== undefined && seconds > spec.maxSeconds[size]
          ? spec.maxSeconds[size]
          : seconds;

      if (spec.refVideoBilled) {
        usesSeconds = true;
        const remoteRef = refVideoSecondRates(item);
        const remoteTier = remoteRef ? null : getRemoteRate(item, size, fallback);
        const remoteTierSec = remoteTier?.unit === "second" ? remoteTier.price : undefined;
        const fallbackBase = "price" in fallback ? fallback.price : lookupByResolution(fallback.byResolution, size);
        const fallbackRef = fallback.refVideoSecondPrice ?? fallbackBase;
        const basePrice = remoteRef?.basePrice ?? remoteTierSec ?? fallbackBase;
        const refPrice = remoteRef?.refPrice ?? remoteTierSec ?? fallbackRef;
        if (!positivePrice(basePrice) || !positivePrice(refPrice)) continue;
        const isRemote = Boolean(remoteRef || remoteTierSec !== undefined);
        const suffix = (isRemote ? "（广场公开价）" : "（内置备用价）") + "，实际扣费以账号账单为准。";
        if (!hasVideo) {
          const totalAmount = roundAmount(basePrice * effectiveSeconds);
          estimate = {
            price: "¥" + totalAmount,
            totalAmount,
            tips: "¥" + basePrice + "/秒 × " + effectiveSeconds + " 秒" + suffix,
          };
        } else {
          const ceilRef = model === "特价福利-happywan-按秒";
          const roundLabel = ceilRef ? "向上取整" : "四舍五入";
          const refVideos = request.videos ?? [];
          const allKnown = refVideos.every(v => typeof v.duration === "number" && Number.isFinite(v.duration) && v.duration > 0);
          const baseAmount = roundAmount(basePrice * effectiveSeconds);
          if (!allKnown) {
            estimate = {
              price: "¥" + baseAmount + " 起（另计参考视频）",
              tips: "参考视频时长未知，服务器实测合计" + roundLabel + "后按 ¥" + refPrice + "/秒另计（取整须为正数且取整前不超生成时长）" + suffix,
            };
          } else {
            const rawRefTotal = refVideos.reduce((sum, v) => sum + (v.duration ?? 0), 0);
            const roundedRef = ceilRef ? Math.ceil(rawRefTotal) : Math.round(rawRefTotal);
            if (roundedRef <= 0 || rawRefTotal > effectiveSeconds) {
              estimate = {
                price: "¥" + baseAmount + " 起（参考视频时长超限）",
                tips: "参考视频合计取整须为正数，且取整前总时长不得超过生成时长（" + effectiveSeconds + " 秒），以上为不含超限参考视频的起步估价" + suffix,
              };
            } else {
              const totalAmount = roundAmount(basePrice * effectiveSeconds + refPrice * roundedRef);
              estimate = {
                price: "¥" + totalAmount,
                totalAmount,
                tips: "¥" + basePrice + "/秒 × " + effectiveSeconds + " 秒 + 参考视频 " + roundedRef + " 秒（实测 " + roundAmount(rawRefTotal) + " 秒" + (ceilRef ? "向上取整" : "取整") + "）× ¥" + refPrice + "/秒" + suffix,
              };
            }
          }
        }
      } else {
        const remote = model === MI_HD ? miRate(item, hasVideo) : getRemoteRate(item, size, fallback);
        const fallbackPrice = model === MI_HD && hasVideo
          ? fallback.withVideo
          : "price" in fallback
            ? fallback.price
            : lookupByResolution(fallback.byResolution, size);
        const rate = remote ?? (positivePrice(fallbackPrice) ? { price: fallbackPrice, unit: fallback.unit } : null);
        if (!rate) continue;
        usesSeconds = rate.unit === "second";
        estimate = quote(rate, effectiveSeconds, !remote && hasBuiltInSpec);
        if (model === MI_HD) estimate.tips += hasVideo ? " 已按含参考视频的单价计算。" : " 添加参考视频会改变单价。";
      }

      if (spec.klingMode === "startEndOnly" && imageCount === 2) {
        estimate.tips += " 两张图按先后顺序作为首帧和尾帧。";
      }
      if (spec.requiresImageWithAudio && audioCount > 0) {
        estimate.tips += " 请同时提供图片，音频合计不超过 30 秒。";
      }
      if (spec.requiresAnyReference) {
        estimate.tips += " 需至少提供一项图片、视频或音频参考。";
      }
      if (spec.audioDurationRange && audioCount > 0) {
        estimate.tips += " 每段音频须为 " + spec.audioDurationRange[0] + "–" + spec.audioDurationRange[1] + " 秒，音频不另计费。";
      }
      pricedOptions.push({ size, estimate, usesSeconds });
    }

    if (!pricedOptions.length) return null;

    const finalExtraTips = [...extraTips];
    if (durationDefaulted && pricedOptions.some(p => p.usesSeconds)) {
      finalExtraTips.unshift(`未选时长，按默认 ${seconds} 秒估算。`);
    }
    if (resolutionDefaulted && resolution && pricedOptions.length === 1) {
      const hasMultiPrices =
        ("byResolution" in fallback && new Set(Object.values(fallback.byResolution)).size > 1) ||
        new Set((item?.resolution_prices ?? []).map(r => r.price).filter(positivePrice)).size > 1;
      if (hasMultiPrices) {
        finalExtraTips.unshift(`未选分辨率，按默认 ${resolution} 估算。`);
      }
    }

    if (pricedOptions.length === 1) {
      const only = pricedOptions[0].estimate;
      return {
        price: only.price,
        ...(only.totalAmount !== undefined ? { totalAmount: only.totalAmount } : {}),
        tips: joinPriceTips([only.tips, ...finalExtraTips]),
      };
    }

    // 尚未选定分辨率时逐档显示，不把某一档误作总价。
    const tierTips = [
      "请选择分辨率后查看该档总价。",
      ...(pricedOptions.some(p => p.estimate.tips.includes("备用价")) ? ["含内置备用价。"] : []),
      "实际扣费以账号账单为准。",
      ...finalExtraTips,
    ];
    return {
      price: pricedOptions.map(p => p.size + " " + p.estimate.price).join(" / "),
      tips: joinPriceTips(tierTips),
    };
  },

  async generateVideo(this: ProviderContext, request: VideoRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    const apiKey = this.config.apiKey?.trim().replace(/^Bearer\s+/i, "");
    if (!apiKey) throw new Error("请先填写云绘 API Key");
    const { model, spec, seconds, resolution, ratio } = await resolveVideoAsync(this, request);
    const prompt = request.prompt?.trim();
    if (!prompt) throw new Error("请输入视频生成提示词");
    const isKling = spec.klingMode === "startEndOnly";
    const useUrlFields = !!spec.urlFields;
    const httpsOnly = !!spec.httpsOnly || useUrlFields;
    if (!resolution && (spec.audioDurationRange || spec.maxSeconds)) throw new Error("请先选择视频分辨率");
    if (spec.promptMaxChars !== undefined && Array.from(prompt).length > spec.promptMaxChars) {
      throw new Error(model + " 的提示词最多 " + spec.promptMaxChars + " 个字符");
    }
    if (request.lastFrame && !isKling) throw new Error("当前模型不支持独立首尾帧模式，请改用参考图片传入");
    if (request.mode && !Array.isArray(request.mode) && !["text", "singleImage"].includes(request.mode)
        && !(isKling && request.mode === "startEndRequired")) {
      throw new Error("当前模型不支持独立首尾帧，请使用参考图片模式");
    }
    if (request.other && Object.keys(request.other).some(k => request.other?.[k] !== undefined)) throw new Error("此供应商不支持额外的自定义生成参数");
    if (request.watermark === true || request.generateAudio === true) {
      throw new Error("云绘此接口没有单独开启水印或生成音频的选项，请使用模型默认设置");
    }
    const inputImages: MediaInput[] = request.firstFrame ? [request.firstFrame, ...(request.images ?? [])] : [...(request.images ?? [])];
    if (isKling) {
      if (request.lastFrame && !request.firstFrame) throw new Error("请先添加首帧，再添加尾帧");
      if ((request.firstFrame || request.lastFrame) && request.images?.length) throw new Error("首尾帧和参考图请分开使用");
      if (request.lastFrame) inputImages.push(request.lastFrame);
      if (request.mode === "startEndRequired" && inputImages.length !== 2) throw new Error("可灵首尾帧模式需要两张图片");
      if (request.mode === "singleImage" && inputImages.length !== 1) throw new Error("可灵单图模式需要一张首帧图片");
    }
    const inputVideos: MediaInput[] = request.videos ?? [];
    const inputAudios: MediaInput[] = request.audios ?? [];
    if (inputImages.length > spec.maxImages) throw new Error(`模型 ${model} 最多支持 ${spec.maxImages} 张参考图片`);
    if (inputVideos.length > spec.maxVideos) {
      if (spec.maxVideos === 0) throw new Error(`模型 ${model} 不支持参考视频`);
      throw new Error(`模型 ${model} 最多支持 ${spec.maxVideos} 段参考视频`);
    }
    if (inputAudios.length && !spec.maxAudios) throw new Error("当前模型不支持参考音频");
    if (inputAudios.length > spec.maxAudios) throw new Error(`模型 ${model} 最多支持 ${spec.maxAudios} 段参考音频`);
    if (spec.maxAudioVideoAssets !== undefined && inputVideos.length + inputAudios.length > spec.maxAudioVideoAssets) {
      throw new Error(`模型 ${model} 参考音视频合计最多 ${spec.maxAudioVideoAssets} 项`);
    }
    if (spec.maxTotalAssets !== undefined && inputImages.length + inputVideos.length + inputAudios.length > spec.maxTotalAssets) {
      throw new Error(`模型 ${model} 参考素材合计最多 ${spec.maxTotalAssets} 份`);
    }
    if (spec.requiresImageWithAudio && inputAudios.length && !inputImages.length) {
      throw new Error("此模型的参考音频需要搭配图片");
    }
    if (spec.requiresAnyReference && inputImages.length + inputVideos.length + inputAudios.length === 0) {
      throw new Error(`模型 ${model} 至少需要提供一项图片、视频或音频参考`);
    }
    // 2027-01-02（3.1.25）：提交前校验带参考素材时的时长上限（如 ss-速刷-MAGI-2 带图或音频仅支持 4–25 秒）。
    if (spec.maxDurationWithReference !== undefined && (inputImages.length > 0 || inputVideos.length > 0 || inputAudios.length > 0) && seconds > spec.maxDurationWithReference) {
      throw new Error(`模型 ${model} 带参考素材时最长支持 ${spec.maxDurationWithReference} 秒，请缩短时长`);
    }
    const imageUrls: string[] = [];
    for (const input of inputImages) imageUrls.push(await uploadToYunhuiR2(this, apiKey, input, "image", httpsOnly));
    const videoUrls: string[] = [];
    for (const input of inputVideos) videoUrls.push(await uploadToYunhuiR2(this, apiKey, input, "video", httpsOnly));
    const audioUrls: string[] = [];
    for (const input of inputAudios) audioUrls.push(await uploadToYunhuiR2(this, apiKey, input, "audio", httpsOnly));
    if (httpsOnly && [...imageUrls, ...videoUrls, ...audioUrls].some(url => new URL(url).protocol !== "https:")) {
      throw new Error("此模型需要可公开读取的 HTTPS 素材链接");
    }

    const payload: Record<string, unknown> = { model, prompt, seconds };
    if (ratio) payload.aspect_ratio = ratio;
    if (resolution) payload.resolution = resolution;
    if (imageUrls.length) payload[useUrlFields ? "image_urls" : "images"] = imageUrls;
    if (videoUrls.length) payload[useUrlFields ? "video_urls" : "videos"] = videoUrls;
    if (audioUrls.length) payload[useUrlFields ? "audio_urls" : "audios"] = audioUrls;

    this.signal?.throwIfAborted();
    let createRes: Response;
    try {
      createRes = await this.tool.fetch(`${BASE_URL}/v1/videos`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: createSignal(this.signal, REQUEST_TIMEOUT_MS),
      });
    } catch {
      this.signal?.throwIfAborted();
      throw new Error("未收到建单结果，请先查看云绘任务记录，避免重复提交扣费");
    }
    if (!createRes.ok) {
      const detail = await readErrorDetail(this, createRes);
      throw new Error(`创建视频任务失败（HTTP ${createRes.status}）：${detail}`);
    }
    const createJson = (await createRes.json().catch(() => null)) as Record<string, unknown> | null;
    const taskId = typeof createJson?.id === "string" ? createJson.id.trim() : "";
    if (!taskId) throw new Error("未获得任务编号，请先核对云绘任务记录，避免重复提交扣费");
    await this.saveTaskData?.({ taskId, model });
    return pollAndDownloadVideo(this, apiKey, taskId);
  },

  async resumeTask(this: ProviderContext, data: ProviderTaskData): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    const apiKey = this.config.apiKey?.trim().replace(/^Bearer\s+/i, "");
    if (!apiKey) throw new Error("请先填写云绘 API Key");
    const taskId = typeof data?.taskId === "string" ? data.taskId.trim() : "";
    if (!taskId) throw new Error("任务恢复数据缺少有效的 taskId");
    return pollAndDownloadVideo(this, apiKey, taskId);
  },
};
