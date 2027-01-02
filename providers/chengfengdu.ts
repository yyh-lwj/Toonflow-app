type ImageMode = "text" | "singleImage" | "multiReference";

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

type ProviderTaskValue =
  | null
  | boolean
  | number
  | string
  | ProviderTaskValue[]
  | { [key: string]: ProviderTaskValue };

type ProviderTaskData = { [key: string]: ProviderTaskValue };

interface ImageRequest {
  model: string;
  prompt: string;
  images?: MediaInput[];
  mask?: MediaInput;
  n?: number;
  ratio?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  other?: Record<string, unknown>;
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
      type: "image";
      images?: ProviderPriceReference[];
      mask?: ProviderPriceReference;
    } & Omit<ImageRequest, "images" | "mask">)
  | ({
      type: "video";
      images?: ProviderPriceReference[];
      videos?: ProviderPriceReference[];
      audios?: ProviderPriceReference[];
      firstFrame?: ProviderPriceReference;
      lastFrame?: ProviderPriceReference;
    } & Omit<VideoRequest, "images" | "videos" | "audios" | "firstFrame" | "lastFrame">)
  | {
      type: "audio";
      model: string;
      [key: string]: unknown;
    };

interface ProviderPrice {
  price: string;
  tips: string;
  totalAmount?: number;
}

interface ProviderBalance {
  balance: number;
  unit: string;
  keyBalance?: number | null;
  totalConsumption?: number;
  totalRecharge?: number;
}

interface ProviderConfig {
  apiKey?: string;
  onlySd?: boolean;
}

interface ProviderContext {
  config: ProviderConfig;
  signal?: AbortSignal;
  saveTaskData?: (data: ProviderTaskData) => Promise<void>;
  tool: {
    fetch: typeof globalThis.fetch;
    hash(value: string): number | bigint;
    errorMessage(value: unknown): string;
  };
}

type PricingRule =
  | { type: "fixed"; credits: number }
  | { type: "per_resolution"; rates: Record<string, number> }
  | { type: "per_second"; rates: Record<string, number> }
  | { type: "unknown" };

interface ModelSpec {
  label: string;
  resolutions: readonly string[];
  defaultResolution: string;
  durations: readonly number[];
  defaultDuration: number;
  ratios: readonly string[];
  maxImages: number;
  maxPrompt: number;
  pricing: PricingRule;
}

interface ImageModelSpec {
  label: string;
  sizes: readonly string[];
  defaultSize: string;
  ratios: readonly string[];
  defaultRatio: string;
  maxImages: number;
  maxPrompt: number;
  defaultDuration: number;
  pricing: PricingRule;
}

interface DynamicCatalogCache {
  expiresAt: number;
  apiKeyHash: string;
  specs: Record<string, ModelSpec>;
  imageSpecs: Record<string, ImageModelSpec>;
  unsupportedModels: Record<string, { label: string; modality: string }>;
}

const BASE_URL = "https://chengfengdu.icu";
// 2026-12-29（2.6.25）：移除单模型常量 SUPPORTED_IMAGE_MODEL_ID，改为统一以 IMAGE_MODEL_SPECS 为准支持多款图片模型
const DEFAULT_IMAGE_SIZES = ["1K", "2K", "4K"] as const;
const DEFAULT_IMAGE_RATIOS = ["1:1", "3:2", "2:3", "16:9", "9:16", "4:3", "3:4"] as const;
const MAX_IMAGE_BATCH_N = 10;
const TERMINAL_FAILURE_STATUSES = new Set([
  "failed",
  "failure",
  "error",
  "rejected",
  "cancelled",
  "canceled",
  "expired",
]);
const MAX_ASSET_BYTES = 15 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const QUERY_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 600_000;
const POLL_INTERVAL_MS = 5_000;
const MAX_WAIT_MS = 45 * 60 * 1000;
const DYNAMIC_CATALOG_TTL_MS = 5 * 60 * 1000;

let dynamicCatalogCache: DynamicCatalogCache | null = null;

const IMAGE_MODEL_SPECS: Record<string, ImageModelSpec> = {
  "gpt-image-2.6-sunburst-s2": {
    label: "gpt-image-2.6-sunburst · 高清生图",
    sizes: DEFAULT_IMAGE_SIZES,
    defaultSize: "1K",
    ratios: DEFAULT_IMAGE_RATIOS,
    defaultRatio: "1:1",
    maxImages: 16,
    maxPrompt: 12000,
    defaultDuration: 5,
    pricing: { type: "fixed", credits: 1 },
  },
  // 2026-12-29（2.6.25）：新增图片模型 Seedream 5.5（achernar-seedream-5.5），
  // 参数以平台公开目录 capabilities 为准：max_images 为 4（描述文案写 10 张，以 capabilities 的 4 为准）、max_prompt 20000；
  // 价格按分辨率分档（pricing_rule type=tier）：1K=4、2K=8、4K=12 积分/张；defaultDuration 沿用 5。
  "achernar-seedream-5.5": {
    label: "Seedream 5.5",
    sizes: DEFAULT_IMAGE_SIZES,
    defaultSize: "1K",
    ratios: ["1:1", "16:9", "9:16", "3:2", "2:3", "5:4", "4:5", "21:9", "9:21"],
    defaultRatio: "1:1",
    maxImages: 4,
    maxPrompt: 20000,
    defaultDuration: 5,
    pricing: { type: "per_resolution", rates: { "1K": 4, "2K": 8, "4K": 12 } },
  },
};

// 2026-12-29（2.6.25）：统一从 IMAGE_MODEL_SPECS 判断并格式化受支持的图片模型集合，避免单模型硬编码与原型键误判
function isSupportedImageModelId(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(IMAGE_MODEL_SPECS, id);
}

function formatSupportedImageModelIds(): string {
  return Object.keys(IMAGE_MODEL_SPECS).join("、");
}

function intRange(min: number, max: number): number[] {
  const list: number[] = [];
  for (let i = min; i <= max; i++) {
    list.push(i);
  }
  return list;
}

// 2026-12-25（2.6.13）：下架 lz-sd2.6flash（wan-3-480p、wan-pro-480p 不在静态表，靠动态目录自动删除）；静态视频 21→20 款。
// 2026-12-26（2.6.16）：上新 SD 模型 lz-sd2.6（分辨率保留目录原样 720P，maxPrompt 按同类未声明惯例设为 0）；静态视频 20→21 款。
// 2026-12-27（2.6.18）：下架 SD 模型 seedance_v2.5_full、seedance_v2.5-s2（保留相近 ID capella-seedance-2.5-full）；静态视频 21→19 款。
// 2026-12-27（2.6.19）：上新 SD 模型 7 款（seedance2.0-mini-s2、seedance2.5、seedance2.5-flash、seedance2.6-flash、seedance2.6-flash-s2，以及回归上架的 seedance_v2.5_full、seedance_v2.5-s2）；静态视频 19→26 款。（注：seedance2.0-mini-s2 曾于 2.6.29 下架，已于 2.6.31 回归上架。）
// 2026-12-28（2.6.20，巡检 2026-12-27 10:37→2026-12-28 03:57）：移除今晚已不在公开目录的 seedance2.5、seedance2.5-flash，静态视频 26→24 款；保留 2.6.19 其余 5 款 SD 及 capella-seedance-2.5-full、seedance-2.6-flash、gpt-image-2.6-sunburst-s2。
// 非 SD 上新 7 款仅靠 transformModels 动态带出，不进静态表：acrux-kling-4.5-frames、kling-45、magi2、minimax-h3-15s、minimax-h3-30s、wan-pro-720p、wan-pro-s4。
// 新上新两款非 SD 目录原始参数（仅供注释核对，勿进静态表）：kling-45（按条-Kling-45-剑客-480p-1080p，480p/1080p 默认 480p，3–45 秒默认 45，比例 16:9/9:16/21:9/4:3/3:4/1:1，参考图≤10，pricing_by_resolution 480p=300 积分/1080p=450 积分）；wan-pro-720p（按条-快乐wan-720p-特惠，固定 720p，2–45 秒默认 5，比例 16:9/9:16/4:3/3:4/1:1/21:9，参考图≤50，300 积分/条）。
// 2026-12-28（2.6.21，巡检 10:37 / 10:38 复核，基线 08:14）：公开目录在架视频 53→50 款。以下 6 款均为非 SD、不在静态表且 transformModels 无写死白名单/回退残留，均靠动态目录自动生效：下架 3 款（kling-4.0-line-d、kling-4.5-preview-line-a、wan-pro-4.5-prime）；参数变化 3 款（lz-wan-pro-h 分辨率 [480P,720P,1080P]→仅[480P]，duration_by_resolution 同步仅剩 480P、4–45 秒默认 5 不变；wan-pro-720p 显示名修正为「按条-快乐wan-720p-特惠」；wan-pro-s4 显示名「快乐wan-特价45S-不是很稳定」→「快乐wan-特价45S-限时特惠」、max_audios 10→0，且开放 API v1 仅收参考图故 mode 不含音频参考上限）。静态 MODEL_SPECS 保持 24 款不变。
// 2026-12-28（2.6.22，未推送中间状态，巡检 16:37 / 16:38 复核，已被 2.6.23 取代）：当时记录 52 款及 kling-4.0-line-d / kling-4.5-preview-line-a / wan-pro-4.5-prime 回归、kling-4.5-reference-480p 扩档、maia-kling-4.5-1080p 扩档、wan-pro-s3 上限 19 秒；上述状态已于 22:37 翻转，请以 2.6.23 净变化为准。
// 2026-12-28（2.6.23，未推送中间状态，巡检 22:37 / 22:38 复核，已被 2.6.24 取代）：公开目录在架视频当时为 50 款（与远程 2.6.21 基线持平）。
//   - 上新 2 款：① seedance2.5-flash「按条-Seedance2.5-flash」（SD，2.6.20 下架后回归，已加回静态 MODEL_SPECS 与内置 models，静态视频 24→25 款、内置 25→26 款）；开放 API v1 仅接收参考图字段，故 mode 不含参考音频≤5；② cfd-wan-pro「按条-快乐wan- 满血」（非 SD，不进静态表，靠 transformModels 动态带出：480p/720p/1080p 默认 480p，4–45 秒整数默认 5，比例 16:9/9:16/1:1/4:3/3:4/21:9，参考图 50/视频 10/音频 10，按条 480p 350/720p 450/1080p 650 积分；注：cfd-wan-pro 已于 2.6.34 下架）。
//   - 下架 2 款（均非 SD、不在静态表，靠动态目录自动删除）：lz-wan-pro-h、maia-kling-4.5-1080p。
//   - 参数变化（均非 SD、不在静态表，靠动态目录生效）：lz-wan-pro-480p 时长上限 40→39 秒（4–39 整数默认 5，480P）；wan-pro-s3 时长上限 20→22 秒（4–22 整数默认 5，480p/720p 同步）。（注：当时记录的 procyon-wan-pro 参数变化已于 2.6.24 下架，请以 2.6.24 净状态为准。）
//   - 16:37 中间状态翻转说明：kling-4.0-line-d、kling-4.5-preview-line-a、wan-pro-4.5-prime 已不在目录；kling-4.5-reference-480p 参数已恢复基线；wan-pro-s3 上限现为 22 秒（非 16:37 的 19 秒）。
// 2026-12-29（2.6.24，已被 2.6.26 取代，巡检 04:37 / 04:38 复核，叠加于未推送 2.6.23 之上，相对远程 2.6.21 基线净状态）：当时公开目录在架视频 50→47 款，静态 MODEL_SPECS 保持 25 款、内置当时为 26 款（25 款 SD 视频 + 1 款图片；2.6.25 新增图片模型 achernar-seedream-5.5 后升为 27 款）。
//   - 当时下架 3 款（均非 SD、不在静态表且 transformModels 无白名单/回退残留，靠动态目录自动删除）：acrux-kling-4.5-frames、procyon-magi-2、procyon-wan-pro（注：procyon-wan-pro 在未推送 2.6.23 注释中曾记为参数变化，现已下架，相对远程 2.6.21 基线它是下架而非参数变化）。
//   - 当时参数变化 1 款（非 SD、不在静态表，靠动态目录生效）：kling4.5-preview 参考图上限 max_images 2→9。
//   - 完整保留图片模型 gpt-image-2.6-sunburst-s2 与 generateImage，以及 seedance2.5-flash、capella-seedance-2.5-full、seedance-2.6-flash。
// 2026-12-29（2.6.26，历史，已被 2.6.27 取代；巡检 10:37 / 10:38 复核，基线 04:38）：当时公开目录在架视频 47→51 款，静态 MODEL_SPECS 25→26 款、内置 27→28 款（26 款 SD 视频 + 2 款图片）。
//   - 上新 1 款 SD（已加入静态 MODEL_SPECS 与内置 models）：lz-sd2.6-s2「按条-SD2.6特价」（series LZ，描述「满血，满参版」；固定 720P 大写，4–30 秒整数默认 4，比例 16:9/9:16/4:3/3:4/21:9 无 1:1，参考图≤30，参考视频 10/参考音频 10 因开放 API v1 仅接收参考图字段不写入能力限制，maxPrompt: 0，固定 450 积分）。
//   - 当时上新 3 款非 SD（不进静态表/内置 models，靠 transformModels 动态目录带出）：
//     ① wan-3-480p「按条 · Wan 3.0 · 480P 13秒」（series Wan 3，曾下架回归）：固定 480p，时长选项 2/5/8/10/12/13 秒默认 5，比例 16:9/9:16/1:1/4:3/3:4，参考图≤10/视频≤5/音频≤5，提示词上限 20000，按条 70 积分。
//     ② wan-pro-480p「按条· 快乐wan · 480P 10秒」（series 服务，曾下架回归）：固定 480p，时长选项 2/5/8/10 秒默认 5，比例 16:9/9:16/1:1/4:3/3:4/21:9，参考图≤50/视频≤10/音频≤10，提示词上限 20000，按条 70 积分。
//     ③ wan-pro-b「按条-快乐wan-A线」（series Wan）：当时上新，已于 2.6.27 下架。
//   - 参数变化 1 款非 SD（不在静态表，靠动态目录生效）：wan-pro「按秒-快乐Wan-稳定」分辨率顺序 [720p,480p,1080p]→[480p,720p,1080p]、默认分辨率 720p→480p（其余不变；注：wan-pro 曾于 2.6.30 下架，已于 2.6.34 回归上架）。
// 2026-12-29（2.6.27，历史，已被 2.6.28 取代；巡检 16:37 / 16:38 复核，基线 10:38）：当时公开目录在架视频 51→50 款，静态 MODEL_SPECS 26→29 款、内置 28→31 款（29 款 SD 视频 + 2 款图片）。
//   - 当时上新 3 款 SD（均已加入静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，参考视频/音频上限不写入能力限制）：
//     ① sd2.5-4.9-720p「按条-2.5满参-720P」（series SD2.5满参真人脸，描述支持真人脸）：固定 720P（保留目录原样大写），4–30 秒整数默认 4 秒（以 capabilities 为准，描述写的 5–30 勿照抄），比例 16:9/9:16/4:3/3:4/1:1/21:9，参考图≤30（目录参考视频 10/参考音频 10），maxPrompt: 0，固定 500 积分。
//     ② seedance2.5「按条-Seedance2.5-限时」（series Seedance，曾下架本轮回归）：480p/720p 默认 480p，4–30 秒整数默认 5 秒，比例 16:9/9:16/4:3/3:4/1:1/21:9（描述提自适应但 capabilities 无 adaptive），参考图≤30（目录参考音频 10、不支持参考视频），maxPrompt: 8000，按分辨率按条 480p 300 / 720p 350 积分。
//     ③ seedance2.5-s2「按条-Seedance2.5-A线」（series Seedance）：固定 720p，4–30 秒整数默认 5 秒，比例 16:9/9:16/4:3/3:4/1:1/21:9，参考图≤30（目录参考视频 10/参考音频 10），maxPrompt: 8000，固定 370 积分。
//   - 当时下架 4 款非 SD：kling-45、wan-pro-720p、wan-pro-b、wan-pro-s4；参数变化 1 款非 SD：wan-pro-s3 max_images 30→50。
// 2026-12-29（2.6.28，历史，已被 2.6.29 取代；巡检 23:15 / 23:15 二次复核，基线 16:38）：当时公开目录在架视频 50→49 款，静态 MODEL_SPECS 29→25 款、内置 31→27 款（25 款 SD 视频 + 2 款图片）。
//   - 当时下架 4 款 SD（均已从静态 MODEL_SPECS 与内置 models 移除，核对无其他写死白名单/回退表残留）：lz-sd2.6、lz-sd2.6-s2、seedance2.5-flash、seedance2.6-flash-s2。
//   - 当时上新 3 款非 SD（不进静态表/内置 models，核对 transformModels 无写死白名单挡住，靠动态目录自动生效）：
//     ① kling-4.5-preview-line-a「按条-Kling 4.5 P· 按条」（曾下架本轮回归）：480p/1080p（capabilities default_resolution 为 480p，描述说默认 1080P，以 capabilities 为准）、时长档位 3/5/10/15/30/45 秒默认 10 秒、比例 16:9/9:16/1:1/21:9/4:3/3:4、仅首帧/首尾帧（max_images 2，不支持参考视频/音频）、按条 480p 300 / 1080p 500 积分。
//     ② lz-kling-4.5-10-480「按条-kling-4.5-条-10图-480」：固定 480P（保留目录原样大写）、4–45 秒整数默认 4 秒、比例 16:9/9:16/1:1/4:3/3:4/21:9、参考图≤10、不支持参考视频/音频、按条固定 350 积分。
//     ③ wan3「按秒-Wan3」：当时上新，已于 2.6.29 下架。
//   - 参数变化 2 款非 SD（不在静态表，靠动态目录生效）：
//     ① muse-line-a「按秒-Muse Video 2-特价」：分辨率 720p→720p/1080p（默认仍 720p）；时长 4–15 秒档位 [4,5,8,10,12,15] → min 1 / max 30、档位 [1,5,10,15,20,30]、默认仍 5 秒（描述写的 10/20/…/60 与 capabilities 不一致，以 capabilities 为准）；参考图上限 9→20、参考视频 3→5、参考音频 3→5；开放 API v1 仅接收参考图字段，参考视频/音频上限不写入能力限制。
//     ② kling-4.5-1080 显示名「按条-全参kling-4.5-1080」→「按条-kling-4.5-1080」，其余参数不变。
// 2026-12-30（2.6.29，历史，已被 2.6.30 取代；巡检 04:37 / 04:38 二次复核，基线 2026-12-29 23:15）：当时公开目录在架视频 49→47 款，静态 MODEL_SPECS 25→24 款、内置 27→26 款（24 款 SD 视频 + 2 款图片）。
//   - 下架 1 款 SD（已从静态 MODEL_SPECS 与内置 models 移除，核对无其他写死白名单/回退表残留）：seedance2.0-mini-s2「按条-Seedance2.0-mini」（注意与带连字符的 seedance-2.0-mini-s2 为不同模型，后者保留）。
//   - 下架 1 款非 SD（不在静态表/内置 models，靠动态目录自动生效，上轮 2.6.28 刚上新本轮已不在目录）：wan3「按秒-Wan3」。
//   - 参数变化 1 款非 SD（不在静态表，勿加进静态表，靠 transformModels 动态目录生效）：wan-pro-s3 时长上限 22→45 秒（4–45 秒整数、默认仍 5 秒，480p/720p 的 duration_by_resolution 同步 4–45）。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage，以及 capella-seedance-2.5-full、seedance-2.6-flash。
// 2026-12-30（2.6.30，未推送中间状态，已被 2.6.31 取代；巡检 10:37 / 二次复核一致，基线 2026-12-30 04:38）：当时公开目录在架视频 47→48 款，静态 MODEL_SPECS 保持 24 款、内置 models 保持 26 款（24 款 SD 视频 + 2 款图片）。
//   - 上新 2 款非 SD（不进静态表/内置 models，已核对 transformModels 无写死白名单会漏掉它们，靠动态目录自动带出；开放 API v1 仅接收参考图字段，参考视频/音频上限不写入能力限制）：
//     ① deneb-wan-pro-720p「按条· 快乐wan · 720P45秒- 限时速打」（series 服务）：固定 720p，capabilities 时长选项 5/10/15/30/45 秒、默认 5 秒，比例 16:9/9:16/1:1/4:3/3:4，参考图≤19、参考音频≤10、不支持参考视频、合计≤19，提示词上限 20000，按条 250 积分。注：目录 description 写 5–45 连续整数秒、默认 15 秒，与 capabilities 选项/默认值不一致，以 capabilities 为准。
//     ② deneb-magi-2.5-1080p「按条 · MAGI-2.5 · 1080P- 限时速打」（series MAGI）：固定 1080p，capabilities 时长选项 4/5/10/15/20/30 秒、默认 5 秒，比例 16:9/9:16/1:1/4:3/3:4/21:9，参考图≤50、参考视频≤10、参考音频≤10，提示词上限 20000，按条 250 积分。注：目录 description 写 4–30 连续整数秒，与 capabilities 选项不一致，以 capabilities 为准。
//   - 下架 1 款非 SD（不在静态表/内置 models，无写死白名单/回退表残留，靠动态目录自动删除）：wan-pro「按秒-快乐Wan-稳定」（2.6.26 曾记录其分辨率顺序变更，曾被 2.6.30 下架取代，已于 2.6.34 回归上架）。
//   - 当时参数变化 3 款 SD（其中 seedance_v2.5_full、seedance_v2.5-s2 的分辨率收窄已于 2.6.31 恢复；seedance_v2.6 维持不变）：
//     ① seedance_v2.5_full：当时分辨率收窄为 [720p,1080p]（删 2k/4k），时长 5–30 默认 30 → 4–30 整数默认 5（保留），pricing rates 720p=398、1080p=580。
//     ② seedance_v2.6：分辨率收窄为 [720p,1080p]（删 2k/4k），默认时长 30 → 5（4–30 不变），pricing rates 更新为 720p=500、1080p=700（删 2k 与异常 4k=11）；2.6.31 复核仍维持此规格（pricing_rule.map 仍列 2k/4k 但 capabilities 与 pricing_by_resolution 只有 720p/1080p，以后者为准）。
//     ③ seedance_v2.5-s2：当时分辨率收窄为 [720p,1080p]（删 4k），时长 4–30 默认 5 不变，pricing per_second rates 更新为 720p=170、1080p=390（旧静态值 156/379/608 已过期）。
//   - 参数变化 1 款非 SD（不在静态表，勿加进静态表，靠动态目录生效）：wan-pro-s3 显示名「按条-快乐Wan-20秒」→「按条-快乐Wan-特惠-赶紧冲」，其余参数不变。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2026-12-30（2.6.31，巡检 16:37 / 16:38 二次复核一致，相对已推送基线 2026-12-30 04:38；合并未推送 2.6.30 与本轮变化发布）：公开目录在架视频 47→48 款（相对基线），静态 MODEL_SPECS 24→25 款，内置 models 26→27 款（25 款 SD 视频 + 2 款图片）。
//   - 相对基线上新 4 款：2 款非 SD（deneb-wan-pro-720p、deneb-magi-2.5-1080p，2.6.30 已记录，不进静态表靠动态目录）；本轮静态与内置新增 2 款 SD：
//     ① seedance2.0-mini-s2「按条-Seedance2.0-mini」（2.6.29 下架后回归，显示名已无「-油条」后缀；注意与带连字符 seedance-2.0-mini-s2 不同）：固定 720p，4–15 秒整数默认 5，6 比例，maxImages 10（目录参考视频≤1、不支持参考音频，开放 API v1 仅收参考图字段不写入能力限制），maxPrompt 8000，按条固定 60 积分。
//     ② seedance_v2.5「按条- 2.5（满血）」（新 SD，注意与 seedance2.5、seedance_v2.5_full、seedance_v2.5-s2 是不同模型）：720p/1080p/2k/4k 默认 720p，4–30 秒整数默认 5，6 比例，maxImages 30（目录参考视频/音频各≤10，开放 API v1 仅收参考图字段不写入能力限制），maxPrompt 45000，per_resolution 按 pricing_by_resolution 为 720p=398、1080p=600、2k=600、4k=600（pricing_rule.map 只列 720p/1080p，2k/4k 以 pricing_by_resolution 为准）。
//   - 相对基线下架 3 款：wan-pro（非 SD，2.6.30 已处理）；kling-4.5-reference-480p（非 SD，不在静态表/内置 models 且无白名单/回退表残留，靠动态目录自动删除）；seedance2.5「按条-Seedance2.5-限时」（SD，本轮从静态 MODEL_SPECS 与内置 models 移除）。
//   - 参数变化（相对基线 3 款 SD；相对未推送 2.6.30 恢复前两款）：
//     ① seedance_v2.5_full：分辨率恢复 [720p,1080p,2k,4k]，时长 4–30 整数默认 5（保留 2.6.30 改动），pricing rates 恢复为 720p=398、1080p=580、2k=796、4k=1115。
//     ② seedance_v2.5-s2：分辨率恢复 [720p,1080p,4k]，时长 4–30 默认 5 不变，pricing per_second rates 为 720p=170、1080p=390、4k=849（按 pricing_rule.map）。
//     ③ seedance_v2.6：维持 2.6.30 改动不变（[720p,1080p]、默认时长 5、rates 720p=500/1080p=700；pricing_rule.map 仍列 2k/4k 但 capabilities 与 pricing_by_resolution 只有 720p/1080p，以后者为准）。
//     ④ wan-pro-s3（非 SD）：显示名已改为「按条-快乐Wan-特惠-赶紧冲」（2.6.30 已记录，靠动态目录生效）。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2026-12-30（2.6.32，历史，已被 2.6.33 取代；巡检 22:37 / 22:38 二次复核一致，相对基线 2026-12-30 16:38）：公开目录在架视频 48→49 款，静态 MODEL_SPECS 25→26 款，内置 models 27→28 款（26 款 SD 视频 + 2 款图片）。
//   - 上新 2 款 SD（已加入静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，参考视频/音频上限不写入能力限制）：
//     ① seedance-2.6-pro「按条-Seedance2.6-720/1080P-同价，特惠速刷」：720p/1080p 默认 720p，时长档位 [4,5,10,15,20,30] 默认 15（以 capabilities options 为准），比例 16:9/9:16/4:3/3:4/1:1/21:9/adaptive，maxImages 30（目录参考视频/音频各≤10），maxPrompt 10000，pricing per_resolution 720p=290、1080p=290。
//     ② seedance-2.6-1080p「按条-seedance-2.6-1080P」：固定 1080p，时长档位 [4,5,10,15,20,29] 默认 15（以 capabilities options 为准；描述写 4–29 任意整数与 options 不一致），比例 16:9/9:16/1:1/adaptive，maxImages 9（目录不支持参考视频/音频），maxPrompt 15000，pricing fixed 350 积分。
//   - 下架 1 款 SD（已从静态 MODEL_SPECS 与内置 models 移除）：seedance_v2.5「按条- 2.5（满血）」（16:37 刚上新本轮下架；注意与在架 seedance_v2.5_full、seedance_v2.5-s2、seedance2.5-s2 是不同模型，后三者保留）。
//   - 参数变化 1 款 SD：seedance_v2.6「按条-sd2.6-满血」分辨率恢复 [720p,1080p,2k,4k]（2.6.30/2.6.31 曾收窄为 720p/1080p），时长 4–30 整数默认 5 不变，pricing per_resolution rates 更新为 720p=500、1080p=700、2k=1092、4k=1706（本轮 capabilities、pricing_by_resolution、pricing_rule.map 三处一致）。
//   - 非 SD 动态变化 3 款（不进静态表/内置 models，核对无写死白名单/回退表残留，靠 transformModels 动态目录生效）：
//     ① muse-line-a「按秒-Muse Video 2-特价」：时长改为档位 [5,10,15,20,30,45,60] 默认 10（720p/1080p 两档同），比例新增 21:9（现 16:9/9:16/1:1/4:3/3:4/21:9）。
//     ② veo-3.1-lite-line-a「按条-Veo 3.1 Lite」与 veo-3.1-lite-hd-line-a「按条-Veo 3.1 Lite HD」：比例收窄为 [16:9,9:16]，参考图上限 9→3，参考视频/音频上限 3→0。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2026-12-31（2.6.33，历史，已被 2.6.34 取代；巡检 10:37 / 10:39 二次复核一致，相对基线 2026-12-30 22:38）：公开目录在架视频 49→50 款，静态 MODEL_SPECS 保持 26 款、内置 models 保持 28 款（26 款 SD 视频 + 2 款图片）。
//   - 上新/回归 1 款非 SD（不进静态表/内置 models，已核查无静态表/白名单/回退表残留，靠 transformModels 动态目录自动带出；parseCatalogEntryToSpec 与 transformModels 均优先读取 capabilities.duration.options 与 default）：
//     ① kling-4.5-reference-480p「按条· Kling 4.5 · 480P 全能参考」（2.6.31 曾下架本轮回归）：固定 480p，时长档位 [3,5,10,15,30,45] 默认 5 秒（以 capabilities options 为准；目录 description 写 3–45 连续整数秒默认 45 秒，与 capabilities 不一致，以 capabilities 为准），比例 16:9/9:16/21:9/4:3/3:4/1:1，参考图≤10、不支持参考视频/音频，提示词≤11500，按条 450 积分不乘时长。
//   - 无下架、无其他参数变化；完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2026-12-31（2.6.34，历史，已被 2.6.35 取代；巡检 16:37，相对基线 2026-12-30 22:38；合并 2.6.33 的 kling-4.5-reference-480p 回归）：当时公开目录在架视频 49→54 款，静态 MODEL_SPECS 26→30 款、内置 models 28→32 款（30 款 SD 视频 + 2 款图片）。
//   - 上新 4 款 SD（均已加入静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，参考视频/音频上限按既有惯例不写入能力限制）：
//     ① deneb-seedance-2.6-1080p「按条· Seedance 2.6 · 1080P -慢」：固定 1080p，时长档位 [4,5,10,15,20,30] 默认 5，比例 16:9/9:16/1:1/4:3/3:4/21:9，maxImages 30（目录参考视频≤10、参考音频≤10，音视频合计≤20、三类合计≤50），maxPrompt 20000，pricing fixed 270 积分不乘时长。
//     ② deneb-seedance-2.6-flash-1080p「按条 · Seedance 2.6 Flash · 1080P -慢」：固定 1080p，时长档位 [4,5,10,15,20,30] 默认 5，比例同上，maxImages 10（目录参考视频≤5、参考音频≤5，音视频合计≤10、三类合计≤20），maxPrompt 20000，pricing fixed 270 积分不乘时长。
//     ③ seedance2.6「按条-Seedance2.6-限时1080p」：尚未推送即已于 2.6.35 下架移除。
//     ④ seedance2.6-s2「按条-Seedance2.6-满血满参-1080P」：尚未推送即已于 2.6.35 下架移除。
//   - 上新/回归 2 款非 SD（不进静态表/内置 models，已核查无白名单/回退表残留，靠 transformModels 动态目录带出）：
//     ⑤ kling-4.5-reference-480p「按条· Kling 4.5 · 480P 全能参考」（2.6.33 已记录，保留说明）：固定 480p，时长档位 [3,5,10,15,30,45] 默认 5（capabilities 为准；description 写 3–45 连续整数默认 45，不一致注明），比例 16:9/9:16/21:9/4:3/3:4/1:1，参考图≤10、不支持参考视频/音频，提示词≤11500，按条 450 积分。
//     ⑥ wan-pro「按秒-快乐Wan-稳定」（2.6.30 曾下架本轮回归；注：2.6.35 显示名改为「按秒-快乐wan-满血」）：480p/720p/1080p 默认 480p，4–45 秒整数默认 5，比例 16:9/9:16/1:1/4:3/3:4/21:9，参考图≤50/视频≤10/音频≤10，按秒计费 480p 11、720p 16、1080p 30 积分/秒（参考视频秒价 480p 9、720p 14、1080p 28）。
//   - 下架 1 款非 SD（不在静态表/内置 models，无白名单/回退表残留，靠动态目录自动删除）：cfd-wan-pro「按条-快乐wan- 满血」（2.6.23 曾记录上新，现已被 2.6.34 取代/已下架）。
//   - 无其他参数变化；完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2026-12-31（2.6.35，历史，已被 2.6.36 取代；巡检 22:37，相对上一轮本地 2.6.34；远程 GitHub 基线仍为 2.6.32）：当时公开目录在架视频 54→52 款，静态 MODEL_SPECS 30→27 款，内置 models 32→29 款（27 款 SD 视频 + 2 款图片）。
//   - 上新 2 款 SD（均已加入静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，参考视频/音频上限按既有惯例不写入能力限制，仅在注释/readme 注明）：
//     ① seedance-2.5-40「按条-Seedance 2.5-A」：480p/720p 默认 480p，4–30 秒整数默认 5，比例 16:9/9:16/1:1/4:3/3:4/21:9，maxImages 30（目录参考音频≤10、合计≤40，不支持参考视频），maxPrompt 8000（以 capabilities max_prompt=8000 为准；描述写 10000，不一致注明），pricing per_resolution 480p=260、720p=360 积分不乘时长。
//     ② seedance_v2.5「按秒-2.5（满血）原生」：720p/1080p/4k 默认 720p，4–30 秒整数默认 5，比例同上，maxImages 30（目录参考视频≤10、参考音频≤10），maxPrompt 45000，pricing per_second 720p=153、1080p=376、4k=605 积分/秒（注：与 2.6.31 曾上架/2.6.32 下架的旧同名「按条- 2.5（满血）」规格不同）。
//   - 下架 5 款 SD（均已从静态 MODEL_SPECS 与内置 models 删除，历史注释保留）：seedance-2.6-1080p、seedance2.6、seedance2.6-s2、seedance_v2.5-s2、seedance_v2.5_full（其中 seedance2.6/seedance2.6-s2 为未推送 2.6.34 刚加入本轮即下架）。
//   - 显示名变化 1 款 SD：seedance_v2.6「按条-sd2.6-满血」→「按条-dd 2.6-满血」，静态 label 与内置 models label 同步改（注：seedance_v2.6 已于 2.6.36 下架移除）。
//   - 非 SD 动态变化（不进静态表/内置 models，已核查无白名单/回退表残留，靠 transformModels 动态目录带出）：
//     ① 上新/回归 lz-wan-pro-h「按条-快乐wan」：480P/720P/1080P 默认 480P，4–45 秒整数默认 5，比例 16:9/9:16/1:1/4:3/3:4/21:9，参考图≤50/视频≤10/音频≤10，按条 480P=350/720P=550/1080P=950 积分。
//     ② wan-pro 显示名改为「按秒-快乐wan-满血」（动态带出，无需静态改动）。
//   - 相对远程 2.6.32 净变化（合并未推送 2.6.33/2.6.34 与本轮 2.6.35）：静态/内置 SD 新增 deneb-seedance-2.6-1080p、deneb-seedance-2.6-flash-1080p、seedance-2.5-40、seedance_v2.5（4 款），删除 seedance-2.6-1080p、seedance_v2.5-s2、seedance_v2.5_full（3 款），改名 seedance_v2.6；非 SD 动态回归 kling-4.5-reference-480p、wan-pro（现名「按秒-快乐wan-满血」）、lz-wan-pro-h，下架 cfd-wan-pro。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2027-01-01（2.6.36，历史，已被 2.6.37 取代；巡检 08:48 / 二次复核一致，相对本地 2.6.35；远程 GitHub 仍为 2.6.32）：公开目录在架视频 52→49 款，无上新、无参数变化；静态 MODEL_SPECS 27→24 款，内置 models 29→26 款（24 款 SD 视频 + 2 款图片）。
//   - 下架 3 款 SD（已从静态 MODEL_SPECS 与内置 models 删除，历史注释保留并标注下架版本）：deneb-seedance-2.6-1080p、deneb-seedance-2.6-flash-1080p、seedance_v2.6。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2027-01-01（2.6.37，历史，已被 2.6.38 取代；巡检 17:16 / 二次复核一致，相对本地 2.6.36；远程 GitHub 仍为 2.6.32）：当时公开目录在架视频 49→48 款；静态 MODEL_SPECS 24→23 款，内置 models 26→25 款（23 款 SD 视频 + 2 款图片）。
//   - 上新/回归 1 款 SD（加入静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，目录参考视频/音频上限不写入能力限制）：seedance2.5「按条-Seedance2.5-满血」（固定 720p，4–30 秒整数默认 5，比例 16:9/9:16/4:3/3:4/1:1/21:9，maxImages 30，目录参考视频≤10/音频≤10，maxPrompt 8000，按条固定 398 积分；曾在 2.6.31 下架当时名「按条-Seedance2.5-限时」，现回归且规格以本次为准，与 seedance2.5-s2、seedance_v2.5 为不同模型）。
//   - 下架 2 款 SD（已从静态 MODEL_SPECS 与内置 models 删除，历史注释保留并标注 2.6.37 下架）：seedance-2.6-pro、seedance2.5-s2。
//   - 参数变化 2 款 SD：① sd2.5-4.9-720p 默认时长 4→5 秒（capabilities duration/default 与 duration_by_resolution 同步），按条固定价 500→550 积分；② seedance-2.5-40 显示名「按条-Seedance 2.5-A」→「按条-Seedance 2.5-40参满血」，分辨率 [480p,720p] 默认 480p → 固定 [720p] 默认 720p，定价 per_resolution 480p=260/720p=360 → 按条固定 450 积分（描述所写 480P/720P 算力与 capabilities 不一致，以 capabilities+pricing 为准）。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2027-01-02（2.6.38，历史，已被 2.6.39 取代；巡检 08:52 / 二次复核一致，相对 2027-01-02 00:05 本地 2.6.37；远程 GitHub 仍为 2.6.32）：公开目录在架视频 48→45 款；静态 MODEL_SPECS 23→24 款，内置 models 25→26 款（24 款 SD 视频 + 2 款图片）。
//   - 回归上新 1 款 SD（加入静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，目录参考视频/音频上限仅在注释与 readme 注明，不写入能力限制）：seedance_v2.6「按条-dd 2.6-满血」（720p/1080p/2k/4k 默认 720p，4–30 秒整数默认 5 秒，比例 16:9/9:16/1:1/4:3/3:4/21:9，maxImages 30，目录参考视频≤10/参考音频≤10，maxPrompt 0，按条 per_resolution 720p=450/1080p=650/2k=780/4k=960 积分，capabilities/pricing_by_resolution/pricing_rule.map 三处一致）。
//   - 下架 4 款非 SD（均不在静态表与内置 models，靠 transformModels 动态目录自动删除，勿误删静态项）：kling-4.5-1080、kling-4.5-preview-line-a、lz-kling-4.5-10-480、lz-wan-pro-h（注：lz-wan-pro-h 已于 2.6.39 回归上架）。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
// 2027-01-02（2.6.39，巡检 16:01 / 二次复核一致，相对 2027-01-02 08:52 本地 2.6.38；2.6.38 推送状态未确认，本轮在本地基础上继续修改）：公开目录在架视频 45→52 款，无下架；静态 MODEL_SPECS 24→26 款，内置 models 26→28 款（26 款 SD 视频 + 2 款图片）。
//   - 上新 2 款 SD（加入静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，目录参考视频/音频上限仅在注释与 readme 记录，不写入能力限制）：
//     ① seedance-2.6-40「按条-Seedance 2.6-40参满血」：固定 720p（默认 720p），5–30 秒整数默认 5 秒，比例 16:9/9:16/4:3/3:4/21:9（无 1:1），maxImages 30（目录不支持参考视频、参考音频≤10），maxPrompt 8000，按条固定 350 积分（pricing_by_resolution/pricing_rule fixed 一致）。
//     ② seedance_v2.5_full「按条-sd 2.5 满参（满血）」（回归上架，2.6.35 曾下架移除）：720p/1080p/2k/4k（默认 720p），4–30 秒整数默认 5 秒，6 比例，maxImages 30（目录参考视频≤10/参考音频≤10），maxPrompt 45000，按条 per_resolution 720p=420/1080p=600/2k=700/4k=900 积分（pricing_by_resolution 与 pricing_rule.map 一致；与旧价 398/580/796/1115 不同，以本次为准）。
//   - 上新 5 款非 SD（不进静态表与内置 models，靠 transformModels 动态目录自动出现）：
//     ① hj-wan-pro-480p「按条-快乐wan-480p」：固定 480p、时长档位 [2,5,10,15,30,40] 默认 5、6 比例、参考图≤50 不支持参考视频/音频、按条 350 积分。
//     ② hj-wan-pro-720p「按条-快乐wan-720p」：固定 720p、档位 [2,5,10,15,20] 默认 5、6 比例、参考图≤50 不支持参考视频/音频、按条 398 积分。
//     ③ kling-4.5-a「按条-Kling4.5-29秒」：固定 720p、档位 [4,5,10,15,20,29] 默认 10、比例含 adaptive 共 7 种、参考图≤2 不支持参考视频/音频、按条 320 积分。
//     ④ lz-wan-pro-h「按条-快乐wan」（回归，2.6.38 刚下架）：480P/720P 默认 480P、4–45 秒整数默认 5、6 比例、参考图≤50/视频≤10/音频≤10、按条 480P=350/720P=550 积分。
//     ⑤ wan-pro-tehui「按条-快乐wan-特惠」：固定 720p、档位 [4,5,10,15,30,45] 默认 15、比例含 adaptive 共 7 种、参考图≤50/视频≤10/音频≤10、按条 330 积分。
//   - 参数变化 5 款（均不在静态表，靠动态目录自动生效，勿新增静态项）：
//     ① seedance-2.0-mini-line-c（SD 动态）：分辨率 [480p,720p]→仅 [720p]、默认 480p→720p，4–15 秒档位 [4,5,8,10,12,15] 默认 5 不变，按秒 720p=13 积分/秒（pricing_rule.map 仍列 480p=8/720p=13，capabilities 已无 480p，以 capabilities 为准）。
//     ② seedance-2.6-flash-line-a（SD 动态）：分辨率 [480p,720p]→仅 [720p]、默认 480p→720p，参考图 10→9/参考视频 5→3/参考音频 5→3，4–30 秒整数默认 5 不变，按条 720p=350 积分（pricing_rule.map 仍列 480p=290/720p=350；描述写最多 30 图/10 视频/10 音频与 capabilities 不一致，以 capabilities 为准）。
//     ③ muse-line-a（非 SD）：分辨率 [720p,1080p]→仅 [720p]，时长 5–60 档位 [5,10,15,30,45,60] 默认 10 → 4–15 档位 [4,5,8,10,12,15] 默认 5，比例删 21:9 剩 5 种，参考图 20→0/视频 5→0/音频 5→0（纯文生），按秒 10 积分/秒。
//     ④ veo-3.1-lite-hd-line-a（非 SD）：分辨率 1080p→720p（默认同改），时长固定 8 秒 → 4–15 档位 [4,5,8,10,12,15] 默认 5，比例 [16:9,9:16]→5 种（加 1:1/4:3/3:4），参考图 3→0，按条 50 积分。
//     ⑤ veo-3.1-lite-line-a（非 SD）：固定 720p 不变，时长固定 8 秒 → 4–15 档位 [4,5,8,10,12,15] 默认 5，比例 [16:9,9:16]→5 种（加 1:1/4:3/3:4），参考图 3→0，按条 50 积分。
//   - 完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
const MODEL_SPECS: Record<string, ModelSpec> = {
  "seedance-2.0-mini-s2": {
    label: "按条-Seedance-2.0-mini-480",
    resolutions: ["480p"],
    defaultResolution: "480p",
    durations: intRange(4, 15),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 9,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 30},
  },
  "seedance2.0-mini": {
    label: "按秒-Seedance2.0-mini",
    resolutions: ["480p", "720p"],
    defaultResolution: "480p",
    durations: intRange(4, 15),
    defaultDuration: 4,
    ratios: ["16:9", "9:16", "1:1"],
    maxImages: 9,
    maxPrompt: 8000,
    pricing: {"type": "per_second", "rates": {"480P": 8, "720P": 15}},
  },
  "seedance2.0-933": {
    label: "按秒-Seedance2.0-满血",
    resolutions: ["480p", "720p", "1080p"],
    defaultResolution: "480p",
    durations: intRange(4, 15),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 9,
    maxPrompt: 8000,
    pricing: {"type": "per_second", "rates": {"480p": 9, "720p": 18, "1080p": 32}},
  },
  "seedance-2.0-mini-s3": {
    label: "按条-Seedance-2.0-mini-720",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 15),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 9,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 50},
  },
  "seedance-2.0-fast": {
    label: "按条-Seedance-2.0-fast-480",
    resolutions: ["480p"],
    defaultResolution: "480p",
    durations: intRange(4, 15),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 9,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 50},
  },
  "seedance-2.6-flash": {
    label: "按秒-Seedance 2.6-flash",
    resolutions: ["720p", "1080p"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    maxImages: 30,
    maxPrompt: 8000,
    pricing: {"type": "per_second", "rates": {"720p": 13, "1080p": 35}},
  },
  "seedance_v2.0_fast": {
    label: "按条- 2.0 快速-长期稳定",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 15),
    defaultDuration: 15,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 9,
    maxPrompt: 45000,
    pricing: {"type": "fixed", "credits": 90},
  },
  "seedance2.0-903": {
    label: "按条-Seedance2.0",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 15),
    defaultDuration: 15,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 9,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 150},
  },
  "seedance-2.6-flash-480": {
    label: "按条-Seedance-2.6-flash-特惠",
    resolutions: ["480p"],
    defaultResolution: "480p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    maxImages: 10,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 190},
  },
  "seedance-2.6-1005": {
    label: "按条-Seedance 2.6-flash-限时特惠",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    maxImages: 10,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 285},
  },
  "maia-seedance-2.6-line3": {
    label: "按条-Seedance 2.6 · 720P",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: [4, 5, 10, 15, 20, 30],
    defaultDuration: 5,
    ratios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    maxImages: 10,
    maxPrompt: 15000,
    pricing: {"type": "fixed", "credits": 398},
  },
  // 2026-12-27（2.6.19）：曾回归上架 seedance_v2.5_full（按条- sd2.5 满参（满血））；2026-12-30（2.6.30）曾收窄为 [720p,1080p]；2026-12-30（2.6.31）曾恢复 [720p,1080p,2k,4k]。
  // 2026-12-31（2.6.35）：seedance_v2.5_full 曾下架并从静态 MODEL_SPECS 与内置 models 移除；保留相近 ID capella-seedance-2.5-full 与新上架按秒款 seedance_v2.5。
  // 2027-01-02（2.6.39）：seedance_v2.5_full 回归上架并加回静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，目录参考视频≤10/参考音频≤10 仅在注释与 readme 记录，不写入能力限制；新价 420/600/700/900（与旧价 398/580/796/1115 不同，以本次为准）。
  "seedance_v2.5_full": {
    label: "按条-sd 2.5 满参（满血）",
    resolutions: ["720p", "1080p", "2k", "4k"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 30,
    maxPrompt: 45000,
    pricing: {"type": "per_resolution", "rates": {"720p": 420, "1080p": 600, "2k": 700, "4k": 900}},
  },
  "capella-seedance-2.5-full": {
    label: "2.5 · 满血满参考稳定",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: [5, 8, 10, 15, 20, 30],
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 30,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 650},
  },
  "seedance-2.6-z2-flash-480p": {
    label: "按条- Seedance 2.6 · 480P",
    resolutions: ["480p"],
    defaultResolution: "480p",
    durations: [4, 5, 10, 15, 20, 30],
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 10,
    maxPrompt: 0,
    pricing: {"type": "fixed", "credits": 280},
  },
  "seedance-2.6-z2-flash-720p": {
    label: "按条-Seedance 2.6 -720P",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: [4, 5, 10, 15, 20, 30],
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 10,
    maxPrompt: 0,
    pricing: {"type": "fixed", "credits": 400},
  },
  // 2026-12-27（2.6.19）：曾回归上架 seedance_v2.5-s2（按秒-sd- 2.5（满血）官渠原生）；2026-12-30（2.6.30）曾收窄为 [720p,1080p]；2026-12-30（2.6.31）曾恢复 [720p,1080p,4k]。
  // 2026-12-31（2.6.35）：seedance_v2.5-s2 已下架并从静态 MODEL_SPECS 与内置 models 移除。
  // 2026-12-30（2.6.30 未推送中间状态，2.6.31 曾维持 720p/1080p）：曾收窄为 [720p,1080p]（删 2k 与异常 4k=11），默认时长 30→5。
  // 2026-12-30（2.6.32）：分辨率恢复 [720p,1080p,2k,4k]，时长 4–30 整数默认 5 不变，pricing rates 更新为 720p=500、1080p=700、2k=1092、4k=1706（本轮 capabilities、pricing_by_resolution、pricing_rule.map 三处一致）。
  // 2026-12-31（2.6.35）：显示名「按条-sd2.6-满血」→「按条-dd 2.6-满血」，其余参数不变。
  // 2027-01-01（2.6.36）：seedance_v2.6 曾下架并从静态 MODEL_SPECS 与内置 models 移除。
  // 2027-01-02（2.6.38）：seedance_v2.6 回归上新并加回静态 MODEL_SPECS 与内置 models；开放 API v1 仅接收参考图字段，目录参考视频≤10/参考音频≤10 仅在注释与 readme 注明，不写入能力限制；capabilities/pricing_by_resolution/pricing_rule.map 三处一致。
  "seedance_v2.6": {
    label: "按条-dd 2.6-满血",
    resolutions: ["720p", "1080p", "2k", "4k"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 30,
    maxPrompt: 0,
    pricing: {"type": "per_resolution", "rates": {"720p": 450, "1080p": 650, "2k": 780, "4k": 960}},
  },
  "seedance-2.0-mini": {
    label: "Seedance 2.0 Mini",
    resolutions: ["480p", "720p"],
    defaultResolution: "480p",
    durations: [4, 5, 8, 10, 15],
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 9,
    maxPrompt: 10000,
    pricing: {"type": "per_resolution", "rates": {"480p": 90, "720p": 160}},
  },
  "seedance-2.6-480-flash": {
    label: "按秒-Seedance-2.6-480-flash",
    resolutions: ["480p"],
    defaultResolution: "480p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    maxImages: 10,
    maxPrompt: 8000,
    pricing: {"type": "per_second", "rates": {"480p": 7}},
  },
  "seedance-2.6-720-flash": {
    label: "按秒-Seedance-2.6-720-flash",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 4,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 10,
    maxPrompt: 8000,
    pricing: {"type": "per_second", "rates": {"720p": 13}},
  },
  // 2026-12-27（2.6.19）：新增 5 款 SD 视频模型（开放 API v1 仅支持参考图字段，参考视频/音频未写入能力限制；参数与定价以公开目录 capabilities 与 pricing_rule 为准）。
  // 2026-12-28（2.6.20）：seedance2.5、seedance2.5-flash 当时不在公开目录曾移除；2026-12-28（2.6.23）：seedance2.5-flash 回归上架并加回静态表；2026-12-29（2.6.27）：seedance2.5 回归上架并加回静态表，同时上新 sd2.5-4.9-720p、seedance2.5-s2；2026-12-29（2.6.28）：下架 lz-sd2.6、lz-sd2.6-s2、seedance2.5-flash、seedance2.6-flash-s2；2026-12-30（2.6.29）：下架 seedance2.0-mini-s2；2026-12-30（2.6.31）：下架移除 seedance2.5，回归加回 seedance2.0-mini-s2（无「-油条」后缀），新增 seedance_v2.5（2.6.32 已下架移除）；2026-12-30（2.6.32）：新增 seedance-2.6-pro、seedance-2.6-1080p。
  // 2026-12-29（2.6.27）：上新 SD 模型 sd2.5-4.9-720p（按条-2.5满参-720P，series SD2.5满参真人脸，描述支持真人脸）；分辨率保留目录原样大写 720P；目录参考视频 10/参考音频 10 因开放 API v1 仅接收参考图字段不写入能力限制。
  // 2027-01-01（2.6.37）：默认时长 4→5 秒（capabilities duration/default 与 duration_by_resolution 均已变 5），按条固定价 500→550 积分（pricing_rule/pricing_by_resolution 720P=550），其余不变。
  "sd2.5-4.9-720p": {
    label: "按条-2.5满参-720P",
    resolutions: ["720P"],
    defaultResolution: "720P",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"],
    maxImages: 30,
    maxPrompt: 0,
    pricing: {"type": "fixed", "credits": 550},
  },
  // 2026-12-30（2.6.31）：seedance2.5（按条-Seedance2.5-限时）曾下架并从静态 MODEL_SPECS 与内置 models 移除；回归上架 seedance2.0-mini-s2（2.6.29 下架后回归，显示名已无「-油条」后缀，注意与带连字符 seedance-2.0-mini-s2 不同；目录参考视频≤1、不支持参考音频，开放 API v1 仅收参考图字段不写入能力限制）。
  // 2027-01-01（2.6.37）：seedance2.5 回归上架（现名「按条-Seedance2.5-满血」），固定 720p、4–30 秒整数默认 5、按条固定 398 积分，与 seedance2.5-s2、seedance_v2.5 为不同模型；目录参考视频≤10/参考音频≤10，开放 API v1 仅收参考图字段不写入能力限制。
  "seedance2.5": {
    label: "按条-Seedance2.5-满血",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"],
    maxImages: 30,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 398},
  },
  "seedance2.0-mini-s2": {
    label: "按条-Seedance2.0-mini",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 15),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"],
    maxImages: 10,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 60},
  },
  // 2026-12-30（2.6.32）：seedance_v2.5（按条- 2.5（满血），2.6.31 刚上新）已下架并从静态 MODEL_SPECS 与内置 models 移除；保留相近 ID seedance_v2.5_full、seedance_v2.5-s2、seedance2.5-s2。
  // 2026-12-30（2.6.32）：曾上新 SD 模型 seedance-2.6-pro（按条-Seedance2.6-720/1080P-同价，特惠速刷；720p/1080p，时长档位 [4,5,10,15,20,30] 默认 15，同价 290 积分）。
  // 2027-01-01（2.6.37）：seedance-2.6-pro 已下架并从静态 MODEL_SPECS 与内置 models 移除。
  // 2026-12-30（2.6.32）：曾上新 SD 模型 seedance-2.6-1080p（按条-seedance-2.6-1080P）；2026-12-31（2.6.35）：已下架并从静态 MODEL_SPECS 与内置 models 移除（勿与保留的 deneb-seedance-2.6-1080p 混淆）。
  // 2026-12-29（2.6.27）：曾上新 SD 模型 seedance2.5-s2（按条-Seedance2.5-A线，series Seedance；固定 720p，按条固定 370 积分）。
  // 2027-01-01（2.6.37）：seedance2.5-s2 已下架并从静态 MODEL_SPECS 与内置 models 移除（与本轮回归的 seedance2.5 为不同模型）。
  // 注意：seedance2.6-flash（无连字符，固定 720p 按条）与已有 seedance-2.6-flash（带连字符，720p/1080p 按秒）为不同模型。
  "seedance2.6-flash": {
    label: "按条-Seedance2.6-flash-720P",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 4,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 10,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 290},
  },
  // 2026-12-31（2.6.34）：曾上新 4 款 SD 视频模型（开放 API v1 仅接收参考图字段，目录参考视频/音频上限仅在注释与 readme 注明，不写入能力限制）。
  // ① deneb-seedance-2.6-1080p：2.6.34 曾上新（1080p 离散档位 [4,5,10,15,20,30] 按条 270 积分），已于 2027-01-01（2.6.36）下架并从静态 MODEL_SPECS 与内置 models 移除。
  // ② deneb-seedance-2.6-flash-1080p：2.6.34 曾上新（1080p 离散档位 [4,5,10,15,20,30] 按条 270 积分），已于 2027-01-01（2.6.36）下架并从静态 MODEL_SPECS 与内置 models 移除。
  // ③ seedance2.6：2.6.34 未推送阶段曾上新（720p/1080p 同价按条 260 积分），已于 2026-12-31（2.6.35）下架并从静态 MODEL_SPECS 与内置 models 移除。
  // ④ seedance2.6-s2：2.6.34 未推送阶段曾上新（1080p 按条 398 积分），已于 2026-12-31（2.6.35）下架并从静态 MODEL_SPECS 与内置 models 移除。
  // 2026-12-31（2.6.35）：上新 2 款 SD 视频模型（开放 API v1 仅接收参考图字段，目录参考视频/音频上限仅在注释与 readme 注明，不写入能力限制）。
  // ① seedance-2.5-40：目录参考音频≤10、合计≤40，不支持参考视频；capabilities max_prompt=8000（描述写 10000，以 capabilities 为准）。
  // 2027-01-01（2.6.37）：显示名「按条-Seedance 2.5-A」→「按条-Seedance 2.5-40参满血」；分辨率 [480p,720p] 默认 480p → 固定 [720p] 默认 720p；定价 per_resolution 480p=260/720p=360 → 按条固定 450 积分（pricing_rule/pricing_by_resolution 720p=450；描述所写 480P/720P 算力与 capabilities 不一致，以 capabilities+pricing 为准）。
  "seedance-2.5-40": {
    label: "按条-Seedance 2.5-40参满血",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 30,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 450},
  },
  // ② seedance_v2.5：目录参考视频≤10、参考音频≤10；按秒 per_second 720p=153、1080p=376、4k=605 积分/秒（注：与 2.6.31 曾上架/2.6.32 下架的旧同名「按条- 2.5（满血）」规格不同，现为按秒原生版）。
  "seedance_v2.5": {
    label: "按秒-2.5（满血）原生",
    resolutions: ["720p", "1080p", "4k"],
    defaultResolution: "720p",
    durations: intRange(4, 30),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    maxImages: 30,
    maxPrompt: 45000,
    pricing: {"type": "per_second", "rates": {"720p": 153, "1080p": 376, "4k": 605}},
  },
  // 2027-01-02（2.6.39）：上新 SD 模型 seedance-2.6-40（固定 720p、5–30 秒整数默认 5、无 1:1 比例；目录参考图≤30、不支持参考视频、参考音频≤10，开放 API v1 仅接收参考图字段不写入能力限制；pricing_by_resolution/pricing_rule fixed 350 积分）。
  "seedance-2.6-40": {
    label: "按条-Seedance 2.6-40参满血",
    resolutions: ["720p"],
    defaultResolution: "720p",
    durations: intRange(5, 30),
    defaultDuration: 5,
    ratios: ["16:9", "9:16", "4:3", "3:4", "21:9"],
    maxImages: 30,
    maxPrompt: 8000,
    pricing: {"type": "fixed", "credits": 350},
  },
};

function createTimeoutSignal(timeoutMs: number, parentSignal?: AbortSignal): AbortSignal {
  parentSignal?.throwIfAborted();
  return parentSignal
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), parentSignal])
    : AbortSignal.timeout(timeoutMs);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("操作已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function markTaskFailed(message: string): Error {
  return Object.assign(new Error(message), { code: "MEDIA_TASK_FAILED" });
}

function requireApiKey(config: ProviderConfig): string {
  const apiKey = config?.apiKey?.trim().replace(/^Bearer\s+/i, "");
  if (!apiKey) {
    throw new Error("请先在乘风渡AI供应商设置中填写 API Key");
  }
  return apiKey;
}

function formatHttpError(
  ctx: ProviderContext,
  status: number,
  body: unknown,
  fallbackPrefix: string,
): string {
  const detail = ctx.tool.errorMessage(body)?.trim();
  let statusHint = "";
  if (status === 401) statusHint = "API Key 无效或缺失";
  else if (status === 402) statusHint = "账户可用积分不足";
  else if (status === 403) statusHint = "API Key 已停用或无权访问该资源";
  else if (status === 409) statusHint = "价格版本已变更或任务状态冲突";
  else if (status === 410) statusHint = "成品文件已超过 24 小时保留期并被自动清理";
  else if (status === 429) statusHint = "已达到该 API Key 设定的每日积分上限";
  else if (status === 503) statusHint = "平台对外 API 或当前模型正在维护中";

  const parts = [fallbackPrefix + ` (HTTP ${status})`];
  if (statusHint) parts.push(statusHint);
  if (detail && detail !== String(status) && !parts.some((p) => p.includes(detail))) {
    parts.push(detail);
  }
  return parts.join("：");
}

async function readResponsePayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function lookupRate(rates: Record<string, number>, key: string): number | undefined {
  const exact = rates[key];
  if (typeof exact === "number" && Number.isFinite(exact)) {
    return exact;
  }
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(rates)) {
    if (k.toLowerCase() === lower && typeof v === "number" && Number.isFinite(v)) {
      return v;
    }
  }
  return undefined;
}

function parseCatalogPricing(item: Record<string, unknown>, resolutions: string[]): PricingRule {
  const rule =
    item.pricing_rule && typeof item.pricing_rule === "object"
      ? (item.pricing_rule as Record<string, unknown>)
      : null;
  if (!rule) return { type: "unknown" };

  if (rule.type === "fixed" && typeof rule.credits === "number" && Number.isFinite(rule.credits)) {
    return { type: "fixed", credits: rule.credits };
  }

  const rawMap =
    rule.map && typeof rule.map === "object" ? (rule.map as Record<string, unknown>) : null;
  const rates: Record<string, number> = {};
  if (rawMap) {
    for (const [key, val] of Object.entries(rawMap)) {
      if (typeof val === "number" && Number.isFinite(val)) {
        rates[key] = val;
      }
    }
  }

  if (rule.type === "tier" && Object.keys(rates).length > 0) {
    return { type: "per_resolution", rates };
  }

  if (rule.type === "per_unit" && rule.field === "duration") {
    if (Object.keys(rates).length > 0) {
      return { type: "per_second", rates };
    }
    if (typeof rule.unitCredits === "number" && Number.isFinite(rule.unitCredits)) {
      if (resolutions.length > 0) {
        for (const res of resolutions) {
          rates[res] = rule.unitCredits;
        }
      } else {
        rates.default = rule.unitCredits;
      }
      if (Object.keys(rates).length > 0) {
        return { type: "per_second", rates };
      }
    }
  }

  return { type: "unknown" };
}

function parseCatalogEntryToSpec(item: Record<string, unknown>): ModelSpec | null {
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) return null;
  const label =
    typeof item.display_name === "string" && item.display_name.trim()
      ? item.display_name.trim()
      : id;
  const caps =
    item.capabilities && typeof item.capabilities === "object"
      ? (item.capabilities as Record<string, unknown>)
      : {};

  const resolutions = Array.isArray(caps.resolutions)
    ? caps.resolutions.filter((v): v is string => typeof v === "string" && v.trim() !== "")
    : [];
  const defaultResolution =
    typeof caps.default_resolution === "string" && caps.default_resolution.trim()
      ? caps.default_resolution.trim()
      : resolutions[0] ?? "";

  const ratios = Array.isArray(caps.ratios)
    ? caps.ratios.filter((v): v is string => typeof v === "string" && v.trim() !== "")
    : [];

  const durObj =
    caps.duration && typeof caps.duration === "object"
      ? (caps.duration as Record<string, unknown>)
      : {};
  const minDur = typeof durObj.min === "number" && Number.isInteger(durObj.min) ? durObj.min : 0;
  const maxDur = typeof durObj.max === "number" && Number.isInteger(durObj.max) ? durObj.max : 0;
  const rawOptions = Array.isArray(durObj.options)
    ? durObj.options.filter((v): v is number => typeof v === "number" && Number.isInteger(v))
    : [];

  let durations: number[] = [];
  if (rawOptions.length > 0) {
    durations = rawOptions;
  } else if (minDur > 0 && maxDur >= minDur) {
    durations = intRange(minDur, maxDur);
  }

  const defaultDuration =
    typeof durObj.default === "number" && Number.isInteger(durObj.default)
      ? durObj.default
      : durations[0] ?? 5;

  const maxImages =
    typeof caps.max_images === "number" && Number.isFinite(caps.max_images) && caps.max_images >= 0
      ? Math.floor(caps.max_images)
      : 0;
  const maxPrompt =
    typeof caps.max_prompt === "number" && Number.isFinite(caps.max_prompt) && caps.max_prompt > 0
      ? Math.floor(caps.max_prompt)
      : 0;

  return {
    label,
    resolutions,
    defaultResolution,
    durations,
    defaultDuration,
    ratios,
    maxImages,
    maxPrompt,
    pricing: parseCatalogPricing(item, resolutions),
  };
}

// 2026-12-29（2.6.25）：按模型 ID 从 IMAGE_MODEL_SPECS 选取对应静态规格作为回退，避免多图片模型共用 sunburst 默认值
function parseCatalogEntryToImageSpec(item: Record<string, unknown>, modelId?: string): ImageModelSpec {
  const resolvedId = (modelId ?? (typeof item.id === "string" ? item.id : "")).trim();
  const fallback =
    (isSupportedImageModelId(resolvedId) ? IMAGE_MODEL_SPECS[resolvedId] : undefined) ??
    IMAGE_MODEL_SPECS["gpt-image-2.6-sunburst-s2"];
  const label =
    typeof item.display_name === "string" && item.display_name.trim()
      ? item.display_name.trim()
      : fallback.label;
  const caps =
    item.capabilities && typeof item.capabilities === "object"
      ? (item.capabilities as Record<string, unknown>)
      : {};

  const parsedSizes = Array.isArray(caps.resolutions)
    ? [
        ...new Set(
          caps.resolutions
            .filter((v): v is string => typeof v === "string" && v.trim() !== "")
            .map((v) => v.trim()),
        ),
      ]
    : [];
  const sizes = parsedSizes.length > 0 ? parsedSizes : [...fallback.sizes];

  const rawDefaultRes =
    typeof caps.default_resolution === "string" ? caps.default_resolution.trim() : "";
  const matchedDefaultSize = rawDefaultRes
    ? sizes.find((s) => s.toLowerCase() === rawDefaultRes.toLowerCase())
    : undefined;
  const defaultSize =
    matchedDefaultSize ??
    sizes.find((s) => s.toLowerCase() === fallback.defaultSize.toLowerCase()) ??
    sizes[0];

  const parsedRatios = Array.isArray(caps.ratios)
    ? [
        ...new Set(
          caps.ratios
            .filter((v): v is string => typeof v === "string" && v.trim() !== "")
            .map((v) => v.trim()),
        ),
      ]
    : [];
  const ratios = parsedRatios.length > 0 ? parsedRatios : [...fallback.ratios];
  const defaultRatio = ratios.includes(fallback.defaultRatio) ? fallback.defaultRatio : ratios[0];

  const maxImages =
    typeof caps.max_images === "number" && Number.isFinite(caps.max_images) && caps.max_images >= 0
      ? Math.floor(caps.max_images)
      : fallback.maxImages;
  const maxPrompt =
    typeof caps.max_prompt === "number" && Number.isFinite(caps.max_prompt) && caps.max_prompt > 0
      ? Math.floor(caps.max_prompt)
      : fallback.maxPrompt;

  const parsedPricing = parseCatalogPricing(item, sizes);
  const pricing = parsedPricing.type === "unknown" ? fallback.pricing : parsedPricing;

  return {
    label,
    sizes,
    defaultSize,
    ratios,
    defaultRatio,
    maxImages,
    maxPrompt,
    defaultDuration: fallback.defaultDuration,
    pricing,
  };
}

async function fetchDynamicCatalog(
  ctx: ProviderContext,
  apiKey?: string,
): Promise<DynamicCatalogCache> {
  const apiKeyHash = apiKey ? ctx.tool.hash(apiKey).toString() : "public";
  if (dynamicCatalogCache && dynamicCatalogCache.apiKeyHash === apiKeyHash && Date.now() < dynamicCatalogCache.expiresAt) {
    return dynamicCatalogCache;
  }

  const url = apiKey ? `${BASE_URL}/v1/models` : `${BASE_URL}/public/api-catalog`;
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const response = await ctx.tool.fetch(url, {
    method: "GET",
    headers,
    signal: createTimeoutSignal(QUERY_TIMEOUT_MS, ctx.signal),
  });
  const payload = await readResponsePayload(response);
  if (!response.ok || !payload || typeof payload !== "object") {
    throw new Error(formatHttpError(ctx, response.status, payload, "获取最新模型目录失败"));
  }

  const dataList = Array.isArray((payload as Record<string, unknown>).data)
    ? ((payload as Record<string, unknown>).data as unknown[])
    : [];

  const specs: Record<string, ModelSpec> = {};
  const imageSpecs: Record<string, ImageModelSpec> = {};
  const unsupportedModels: Record<string, { label: string; modality: string }> = {};

  for (const raw of dataList) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    const modality = typeof item.modality === "string" ? item.modality.trim().toLowerCase() : "video";
    const label =
      typeof item.display_name === "string" && item.display_name.trim()
        ? item.display_name.trim()
        : id;
    // 2026-12-29（2.6.25）：放行 IMAGE_MODEL_SPECS 中登记的全部图片模型，按各自模型规格回退解析
    if (modality === "image" && isSupportedImageModelId(id)) {
      imageSpecs[id] = parseCatalogEntryToImageSpec(item, id);
      continue;
    }
    if (modality !== "video") {
      unsupportedModels[id] = { label, modality };
      continue;
    }
    const parsed = parseCatalogEntryToSpec(item);
    if (parsed) {
      specs[id] = parsed;
    }
  }

  dynamicCatalogCache = {
    apiKeyHash,
    expiresAt: Date.now() + DYNAMIC_CATALOG_TTL_MS,
    specs,
    imageSpecs,
    unsupportedModels,
  };
  return dynamicCatalogCache;
}

async function getModelSpec(
  ctx: ProviderContext,
  modelId: string,
  apiKey?: string,
): Promise<ModelSpec> {
  const staticSpec = MODEL_SPECS[modelId];
  if (staticSpec) {
    return staticSpec;
  }

  const staticImageSpec = isSupportedImageModelId(modelId) ? IMAGE_MODEL_SPECS[modelId] : undefined;
  if (staticImageSpec) {
    throw new Error(`模型「${staticImageSpec.label}」是图片模型，请使用图片生成节点调用`);
  }

  const catalog = await fetchDynamicCatalog(ctx, apiKey);
  const dynamicImageSpec = catalog.imageSpecs[modelId];
  if (dynamicImageSpec) {
    throw new Error(`模型「${dynamicImageSpec.label}」是图片模型，请使用图片生成节点调用`);
  }
  const unsupported = catalog.unsupportedModels[modelId];
  if (unsupported) {
    throw new Error(`模型「${unsupported.label}」为 ${unsupported.modality} 类型，当前供应商视频节点不支持该模型`);
  }
  const dynamicSpec = catalog.specs[modelId];
  if (!dynamicSpec) {
    throw new Error(`不支持的模型：${modelId}（请先在供应商设置中点击获取最新模型刷新列表）`);
  }
  return dynamicSpec;
}

async function getImageModelSpec(
  ctx: ProviderContext,
  modelId: string,
  apiKey?: string,
): Promise<ImageModelSpec> {
  const cleanId = modelId?.trim();
  if (!cleanId) {
    throw new Error("请选择图片模型");
  }

  const staticImageSpec = isSupportedImageModelId(cleanId) ? IMAGE_MODEL_SPECS[cleanId] : undefined;
  if (staticImageSpec) {
    return staticImageSpec;
  }

  const staticVideoSpec = MODEL_SPECS[cleanId];
  if (staticVideoSpec) {
    throw new Error(`模型「${staticVideoSpec.label}」是视频模型，请使用视频生成节点调用`);
  }

  try {
    const catalog = await fetchDynamicCatalog(ctx, apiKey);
    const dynamicImageSpec = catalog.imageSpecs[cleanId];
    if (dynamicImageSpec) {
      return dynamicImageSpec;
    }
    const dynamicVideoSpec = catalog.specs[cleanId];
    if (dynamicVideoSpec) {
      throw new Error(`模型「${dynamicVideoSpec.label}」是视频模型，请使用视频生成节点调用`);
    }
    const unsupported = catalog.unsupportedModels[cleanId];
    if (unsupported) {
      if (unsupported.modality === "image") {
        throw new Error(
          `模型「${unsupported.label}」暂未开放接入，当前图片生成仅支持 ${formatSupportedImageModelIds()}`,
        );
      }
      throw new Error(
        `模型「${unsupported.label}」为 ${unsupported.modality} 类型，不支持使用图片生成节点调用`,
      );
    }
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (
      error instanceof Error &&
      /视频模型|暂未开放接入|不支持使用图片生成节点/.test(error.message)
    ) {
      throw error;
    }
  }

  throw new Error(`不支持的图片模型：${cleanId}（当前仅支持 ${formatSupportedImageModelIds()}）`);
}

function estimateImageUnitCredits(spec: ImageModelSpec, size?: string): number {
  if (spec.pricing.type === "fixed") {
    return spec.pricing.credits;
  }
  if (spec.pricing.type === "per_resolution" && size) {
    const value = lookupRate(spec.pricing.rates, size);
    if (value !== undefined) return value;
  }
  return 1;
}

// 2026-12-29（2.6.25）：按模型计费规则生成图片报价说明，区分固定同价与按分辨率分档计价
function formatImagePricingNote(
  spec: ImageModelSpec,
  size: string,
  unitCredits: number,
  count: number,
): string {
  const baseNote =
    spec.pricing.type === "per_resolution"
      ? `按分辨率分档计费（当前 ${size}：${unitCredits} 积分/张）`
      : `1K/2K/4K 同价（${unitCredits} 积分/张），按张计费`;
  return count > 1 ? `${baseNote}，共 ${count} 张将逐张提交生成` : baseNote;
}

function applySpecConstraints(
  spec: ModelSpec,
  reqDuration?: number,
  reqResolution?: string,
  reqRatio?: string,
): { spec: ModelSpec; duration?: number; resolution?: string; ratio?: string } {
  let resolution: string | undefined = spec.defaultResolution || undefined;
  if (reqResolution !== undefined && reqResolution.trim() !== "") {
    if (spec.resolutions.length > 0) {
      const matched = spec.resolutions.find(
        (item) => item.toLowerCase() === reqResolution.trim().toLowerCase(),
      );
      if (!matched) {
        throw new Error(
          `模型「${spec.label}」不支持分辨率 ${reqResolution}，可选值：${spec.resolutions.join("、")}`,
        );
      }
      resolution = matched;
    } else {
      resolution = reqResolution.trim();
    }
  }

  const duration = reqDuration ?? spec.defaultDuration;
  if (
    spec.durations.length > 0 &&
    (!Number.isInteger(duration) || !spec.durations.includes(duration))
  ) {
    throw new Error(`模型「${spec.label}」不支持时长 ${String(reqDuration)} 秒`);
  }

  let ratio: string | undefined = spec.ratios[0];
  if (reqRatio !== undefined && reqRatio.trim() !== "") {
    const cleanRatio = reqRatio.trim();
    if (spec.ratios.length > 0 && !spec.ratios.includes(cleanRatio)) {
      throw new Error(
        `模型「${spec.label}」不支持画面比例 ${cleanRatio}，可选值：${spec.ratios.join("、")}`,
      );
    }
    ratio = cleanRatio;
  }

  return { spec, duration, resolution, ratio };
}

function estimateLocalCredits(
  spec: ModelSpec,
  duration?: number,
  resolution?: string,
): number | null {
  if (spec.pricing.type === "fixed") {
    return spec.pricing.credits;
  }
  if (spec.pricing.type === "per_resolution" && resolution) {
    const value = lookupRate(spec.pricing.rates, resolution);
    return value ?? null;
  }
  if (spec.pricing.type === "per_second" && typeof duration === "number") {
    const perSec =
      (resolution ? lookupRate(spec.pricing.rates, resolution) : undefined) ??
      lookupRate(spec.pricing.rates, "default");
    return perSec !== undefined ? perSec * duration : null;
  }
  return null;
}

function formatPriceTips(parts: string[]): string {
  const unique: string[] = [];
  for (const part of parts) {
    const text = part.trim();
    if (text && !unique.includes(text)) {
      unique.push(text);
    }
  }
  return unique.join("；");
}

function estimateLocalFallback(
  spec: ModelSpec,
  duration?: number,
  resolution?: string,
): { price: string; totalAmount?: number; tierFallback?: boolean } | null {
  const direct = estimateLocalCredits(spec, duration, resolution);
  if (direct !== null) {
    return { price: `${direct} 积分`, totalAmount: direct };
  }
  if (spec.pricing.type === "per_resolution") {
    const entries = Object.entries(spec.pricing.rates).filter(
      ([, v]) => typeof v === "number" && Number.isFinite(v),
    );
    if (entries.length === 1) {
      return { price: `${entries[0][1]} 积分`, totalAmount: entries[0][1] };
    }
    if (entries.length > 1) {
      return {
        price: entries.map(([res, credits]) => `${res} ${credits} 积分`).join(" / "),
        tierFallback: true,
      };
    }
  }
  if (spec.pricing.type === "per_second") {
    const entries = Object.entries(spec.pricing.rates).filter(
      ([, v]) => typeof v === "number" && Number.isFinite(v),
    );
    const effectiveDur = duration ?? (spec.defaultDuration || spec.durations[0]);
    if (typeof effectiveDur === "number" && Number.isFinite(effectiveDur) && effectiveDur > 0) {
      if (entries.length === 1) {
        const total = entries[0][1] * effectiveDur;
        return { price: `${total} 积分`, totalAmount: total };
      }
      if (entries.length > 1) {
        return {
          price: entries.map(([res, rate]) => `${res} ${rate * effectiveDur} 积分`).join(" / "),
          tierFallback: true,
        };
      }
    } else if (entries.length > 0) {
      return {
        price: entries.map(([res, rate]) => `${res} ${rate} 积分/秒`).join(" / "),
        tierFallback: true,
      };
    }
  }
  return null;
}

function isPublicHttpUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31)
    ) {
      return false;
    }
  }
  if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) {
    return false;
  }
  return true;
}

function inferImageExtension(mimeType?: string, fileName?: string): string {
  if (fileName) {
    const dotIndex = fileName.lastIndexOf(".");
    if (dotIndex > 0) {
      const ext = fileName.slice(dotIndex + 1).toLowerCase();
      if (["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"].includes(ext)) {
        return ext;
      }
    }
  }
  const lower = (mimeType ?? "").toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  if (lower.includes("bmp")) return "bmp";
  if (lower.includes("avif")) return "avif";
  return "png";
}

function inferImageMimeFromBytes(
  bytes: Uint8Array,
  contentDisposition?: string | null,
): string {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (brand === "avif" || brand === "avis") {
      return "image/avif";
    }
  }
  if (contentDisposition) {
    const extMatch = /\.([a-zA-Z0-9]+)(?:["';\s]|$)/.exec(contentDisposition);
    const ext = extMatch?.[1]?.toLowerCase();
    if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
    if (ext === "webp") return "image/webp";
    if (ext === "gif") return "image/gif";
    if (ext === "bmp") return "image/bmp";
    if (ext === "avif") return "image/avif";
    if (ext === "png") return "image/png";
  }
  return "image/png";
}

function buildAssetFileName(index: number, mimeType?: string, rawName?: string): string {
  const ext = inferImageExtension(mimeType, rawName);
  const trimmed = rawName?.trim().replace(/[\\/:*?"<>|]/g, "_");
  if (trimmed) {
    return /\.[a-zA-Z0-9]+$/.test(trimmed) ? trimmed : `${trimmed}.${ext}`;
  }
  return `reference_${index + 1}.${ext}`;
}

async function uploadReferenceAsset(
  ctx: ProviderContext,
  apiKey: string,
  input: MediaInput,
  index: number,
): Promise<string> {
  let base64Data = "";
  let fileName = "";

  if (input.type === "binary") {
    if (input.data.byteLength === 0) {
      throw new Error(`第 ${index + 1} 张参考图片内容为空`);
    }
    if (input.data.byteLength > MAX_ASSET_BYTES) {
      throw new Error(`第 ${index + 1} 张参考图片超过 15MB 上限`);
    }
    base64Data = Buffer.from(input.data).toString("base64");
    fileName = buildAssetFileName(index, input.mimeType, input.name);
  } else if (input.type === "base64") {
    let rawBase64 = input.data.trim();
    let detectedMime = input.mimeType;
    const dataUrlMatch = /^data:([^;]+);base64,([\s\S]+)$/i.exec(rawBase64);
    if (dataUrlMatch) {
      detectedMime = detectedMime || dataUrlMatch[1];
      rawBase64 = dataUrlMatch[2].trim();
    }
    const bytes = Buffer.from(rawBase64, "base64");
    if (bytes.byteLength === 0) {
      throw new Error(`第 ${index + 1} 张参考图片 Base64 数据无效`);
    }
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      throw new Error(`第 ${index + 1} 张参考图片超过 15MB 上限`);
    }
    base64Data = bytes.toString("base64");
    fileName = buildAssetFileName(index, detectedMime, input.name);
  } else {
    const fetchResp = await ctx.tool.fetch(input.url, {
      method: "GET",
      signal: createTimeoutSignal(REQUEST_TIMEOUT_MS, ctx.signal),
    });
    if (!fetchResp.ok) {
      throw new Error(`读取第 ${index + 1} 张参考图片失败 (HTTP ${fetchResp.status})`);
    }
    const arrayBuf = await fetchResp.arrayBuffer();
    if (arrayBuf.byteLength === 0) {
      throw new Error(`第 ${index + 1} 张参考图片内容为空`);
    }
    if (arrayBuf.byteLength > MAX_ASSET_BYTES) {
      throw new Error(`第 ${index + 1} 张参考图片超过 15MB 上限`);
    }
    const respMime = fetchResp.headers.get("content-type") ?? input.mimeType;
    base64Data = Buffer.from(arrayBuf).toString("base64");
    fileName = buildAssetFileName(index, respMime, input.name);
  }

  const response = await ctx.tool.fetch(`${BASE_URL}/v1/assets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: fileName,
      base64: base64Data,
    }),
    signal: createTimeoutSignal(REQUEST_TIMEOUT_MS, ctx.signal),
  });

  const payload = await readResponsePayload(response);
  if (!response.ok) {
    throw new Error(formatHttpError(ctx, response.status, payload, "上传参考图片失败"));
  }

  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const assetObj =
    obj && obj.asset && typeof obj.asset === "object"
      ? (obj.asset as Record<string, unknown>)
      : null;
  const assetId =
    (typeof assetObj?.id === "string" && assetObj.id.trim()) ||
    (typeof obj?.id === "string" && obj.id.trim()) ||
    "";
  if (!assetId) {
    throw new Error("上传参考图片成功，但接口未返回有效的素材 ID");
  }
  return assetId;
}

function collectReferenceInputs(request: VideoRequest, spec: ModelSpec): MediaInput[] {
  if (request.lastFrame) {
    throw new Error("乘风渡AI当前开放 API 未提供独立尾帧字段，请使用单图生视频或多图参考模式");
  }
  if (request.videos?.length) {
    throw new Error("乘风渡AI当前开放 API 仅开放参考图片参数，暂不支持传入参考视频");
  }
  if (request.audios?.length) {
    throw new Error("乘风渡AI当前开放 API 仅开放参考图片参数，暂不支持传入参考音频");
  }
  if (
    request.mode === "startEndRequired" ||
    request.mode === "endFrameOptional" ||
    request.mode === "startFrameOptional"
  ) {
    throw new Error("当前供应商仅支持文生视频、单图生视频与多图参考模式");
  }

  if (request.mode === "text") {
    if (request.firstFrame || request.images?.length) {
      throw new Error("文生视频模式不支持传入参考图片，请切换为图生视频或多图参考模式");
    }
    return [];
  }

  if (spec.maxImages === 0) {
    if (
      request.firstFrame ||
      request.images?.length ||
      request.mode === "singleImage" ||
      Array.isArray(request.mode)
    ) {
      throw new Error(`模型「${spec.label}」仅支持文生视频，不支持传入参考图片`);
    }
    return [];
  }

  if (request.mode === "singleImage") {
    if (request.firstFrame && request.images?.length) {
      throw new Error("单图生视频模式仅支持传入 1 张参考图片");
    }
    if (request.images && request.images.length > 1) {
      throw new Error("单图生视频模式仅支持 1 张图片，多张参考图请切换为多图参考模式");
    }
    const single = request.firstFrame ?? request.images?.[0];
    if (!single) {
      throw new Error("单图生视频模式请提供 1 张参考图片");
    }
    return [single];
  }

  const combined: MediaInput[] = [
    ...(request.firstFrame ? [request.firstFrame] : []),
    ...(request.images ?? []),
  ];

  if (Array.isArray(request.mode)) {
    if (combined.length === 0) {
      throw new Error("多图参考模式请至少提供 1 张参考图片");
    }
  }

  if (combined.length > spec.maxImages) {
    throw new Error(`模型「${spec.label}」最多支持 ${spec.maxImages} 张参考图片`);
  }

  return combined;
}

async function prepareReferenceFields(
  ctx: ProviderContext,
  apiKey: string,
  inputs: MediaInput[],
): Promise<{ reference_images?: string[]; reference_asset_ids?: string[] }> {
  if (inputs.length === 0) {
    return {};
  }

  const allPublicUrls = inputs.every(
    (item): item is { type: "url"; url: string; mimeType?: string; name?: string } =>
      item.type === "url" && isPublicHttpUrl(item.url),
  );
  if (allPublicUrls) {
    return {
      reference_images: inputs.map((item) => item.url),
    };
  }

  const assetIds: string[] = [];
  try {
    for (let i = 0; i < inputs.length; i++) assetIds.push(await uploadReferenceAsset(ctx, apiKey, inputs[i], i));
  } catch (error) {
    ctx.signal?.throwIfAborted();
    const detail = error instanceof Error ? error.message : String(error);
    if (/HTTP (401|402|403|429)/.test(detail)) throw error;
    throw new Error("参考图片转存失败，请先在本地上传图片后重试。" + detail);
  }
  return { reference_asset_ids: assetIds };
}

function extractTaskFailureMessage(
  ctx: ProviderContext,
  task: Record<string, unknown>,
  mediaType: "video" | "image" = "video",
): string {
  const mediaLabel = mediaType === "image" ? "图片" : "视频";
  const errField = task.error;
  let detail = "";
  if (typeof errField === "string") {
    detail = errField.trim();
  } else if (errField && typeof errField === "object") {
    detail = ctx.tool.errorMessage(errField)?.trim() ?? "";
  }
  if (!detail && typeof task.failure_reason === "string") {
    detail = task.failure_reason.trim();
  }
  if (!detail && typeof task.message === "string") {
    detail = task.message.trim();
  }

  const billing =
    task.billing && typeof task.billing === "object"
      ? (task.billing as Record<string, unknown>)
      : null;
  const refundedNote = billing?.refunded === true ? "（冻结积分已退还）" : "";
  return (detail ? `${mediaLabel}生成失败：${detail}` : `${mediaLabel}生成任务失败`) + refundedNote;
}

async function downloadCompletedMedia(
  ctx: ProviderContext,
  apiKey: string,
  taskId: string,
  mediaType: "video" | "image",
): Promise<MediaAsset[]> {
  const mediaLabel = mediaType === "image" ? "图片" : "视频";
  const url = `${BASE_URL}/v1/videos/${encodeURIComponent(taskId)}/content?download=1`;
  const response = await ctx.tool.fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    signal: createTimeoutSignal(DOWNLOAD_TIMEOUT_MS, ctx.signal),
  });

  if (!response.ok) {
    const payload = await readResponsePayload(response);
    const message = formatHttpError(ctx, response.status, payload, `下载生成${mediaLabel}失败`);
    if (response.status === 410 || response.status === 404) {
      throw markTaskFailed(message);
    }
    throw new Error(message);
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0) {
    throw new Error(`下载生成${mediaLabel}失败：返回文件为空`);
  }

  const bytes = new Uint8Array(buffer);
  const rawContentType =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";

  if (mediaType === "image") {
    if (!rawContentType.startsWith("image/") && rawContentType !== "application/octet-stream") {
      throw new Error("下载生成图片失败：响应类型 " + rawContentType + " 不是图片文件");
    }
    const mimeType = rawContentType.startsWith("image/")
      ? rawContentType === "image/jpg"
        ? "image/jpeg"
        : rawContentType
      : inferImageMimeFromBytes(bytes, response.headers.get("content-disposition"));
    const ext = inferImageExtension(mimeType);

    ctx.signal?.throwIfAborted();
    return [
      {
        mediaType: "image",
        type: "binary",
        data: bytes,
        mimeType,
        name: `${taskId}.${ext}`,
      },
    ];
  }

  if (!rawContentType.startsWith("video/") && rawContentType !== "application/octet-stream") {
    throw new Error("下载生成视频失败：响应类型 " + rawContentType + " 不是视频文件");
  }
  const mimeType = rawContentType.startsWith("video/") ? rawContentType : "video/mp4";

  ctx.signal?.throwIfAborted();
  return [
    {
      mediaType: "video",
      type: "binary",
      data: bytes,
      mimeType,
      name: `${taskId}.mp4`,
    },
  ];
}

async function pollAndDownloadTask(
  ctx: ProviderContext,
  apiKey: string,
  taskId: string,
  mediaType: "video" | "image",
): Promise<MediaAsset[]> {
  const mediaLabel = mediaType === "image" ? "图片" : "视频";
  const deadline = Date.now() + MAX_WAIT_MS;
  const statusUrl = `${BASE_URL}/v1/videos/${encodeURIComponent(taskId)}`;

  while (true) {
    ctx.signal?.throwIfAborted();
    if (Date.now() >= deadline) {
      throw new Error(`等待${mediaLabel}生成超时（任务 ID：${taskId}），稍后可恢复任务继续查询`);
    }

    let response: Response;
    try {
      response = await ctx.tool.fetch(statusUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        signal: createTimeoutSignal(QUERY_TIMEOUT_MS, ctx.signal),
      });
    } catch {
      ctx.signal?.throwIfAborted();
      await sleep(POLL_INTERVAL_MS, ctx.signal);
      continue;
    }

    let payload: unknown;
    try {
      payload = await readResponsePayload(response);
    } catch {
      ctx.signal?.throwIfAborted();
      await sleep(POLL_INTERVAL_MS, ctx.signal);
      continue;
    }
    if (!response.ok) {
      const message = formatHttpError(ctx, response.status, payload, `查询${mediaLabel}任务状态失败`);
      if (response.status === 404 || response.status === 410) {
        throw markTaskFailed(message);
      }
      if (response.status === 401 || response.status === 403) throw new Error(message);
      if (response.status === 429 || response.status >= 500) {
        await sleep(POLL_INTERVAL_MS, ctx.signal);
        continue;
      }
      throw new Error(message);
    }

    if (!payload || typeof payload !== "object") {
      throw new Error(`查询${mediaLabel}任务状态返回格式异常`);
    }

    const task = payload as Record<string, unknown>;
    const status = typeof task.status === "string" ? task.status.trim() : "";

    if (status === "completed") {
      return await downloadCompletedMedia(ctx, apiKey, taskId, mediaType);
    }

    if (TERMINAL_FAILURE_STATUSES.has(status)) {
      throw markTaskFailed(extractTaskFailureMessage(ctx, task, mediaType));
    }

    if (status !== "queued" && status !== "processing" && status !== "needs_review") {
      throw new Error(`${mediaLabel}任务返回未知状态：${status || "空"}`);
    }

    await sleep(POLL_INTERVAL_MS, ctx.signal);
  }
}

export default {
  id: "chengfengdu",
  label: "乘风渡AI",
  // 2026-12-28 升版 2.6.20（03:57 巡检，对比基线 2026-12-27 10:37）：公开目录在架视频 41→53 款（相对基线无下架、无参数变化）。但相对本地 2.6.19（16:37 巡检），seedance2.5、seedance2.5-flash 已不在公开目录（今晚下架），已从静态 MODEL_SPECS 与内置 models 移除；保留其余 5 款 SD（seedance2.0-mini-s2、seedance2.6-flash、seedance2.6-flash-s2、seedance_v2.5_full、seedance_v2.5-s2）及 capella-seedance-2.5-full、seedance-2.6-flash。7 款非 SD 上新靠 transformModels 动态带出（acrux-kling-4.5-frames、kling-45、magi2、minimax-h3-15s、minimax-h3-30s、wan-pro-720p、wan-pro-s4），未进静态表。内置款数 27→25（24 款 SD 视频 + 1 款图片），完整保留 gpt-image-2.6-sunburst-s2 与 generateImage。
  // 2026-12-28 升版 2.6.21（10:37 巡检、10:38 复核，对比基线 2026-12-28 08:14）：公开目录在架视频 53→50 款。下架 3 款（kling-4.0-line-d、kling-4.5-preview-line-a、wan-pro-4.5-prime）与参数变化 3 款（lz-wan-pro-h 仅剩 480P、wan-pro-720p 改名「按条-快乐wan-720p-特惠」、wan-pro-s4 改名「快乐wan-特价45S-限时特惠」且 max_audios 10→0）均为非 SD，不在静态 MODEL_SPECS / 内置 models，核对 transformModels 无写死白名单或回退表残留，均靠动态目录自动生效。内置款数仍 25（24 款 SD 视频 + 1 款图片），完整保留 gpt-image-2.6-sunburst-s2、generateImage、capella-seedance-2.5-full 与 seedance-2.6-flash。
  // 2026-12-28 升版 2.6.22（未推送中间状态，16:37 巡检，已被 2.6.23 取代）：当时 52 款及相关回归/扩档状态已翻转，详见下方 2.6.23 净变化说明。
  // 2026-12-28 升版 2.6.23（未推送中间状态，22:37 巡检，已被 2.6.24 取代）：当时公开目录 50 款（seedance2.5-flash 回归加回静态表、cfd-wan-pro 上新（注：已于 2.6.34 下架）、lz-wan-pro-h / maia-kling-4.5-1080p 下架、lz-wan-pro-480p 与 wan-pro-s3 改上限）；当时记为参数变化的 procyon-wan-pro 已于 2.6.24 下架。
  // 2026-12-29 升版 2.6.24（历史，已被 2.6.26 取代；04:37 巡检、04:38 复核，叠加于未推送 2.6.23 之上，相对远程 2.6.21 基线净状态）：当时公开目录在架视频 50→47 款、下架 3 款非 SD、参数变化 1 款非 SD，内置款数当时为 26（25 款 SD 视频 + 1 款图片）。
  // 2026-12-29 升版 2.6.25（历史，已被 2.6.26 取代）：新增图片模型 Seedream 5.5（achernar-seedream-5.5），将图片模型判断改为基于 IMAGE_MODEL_SPECS 的通用集合逻辑；内置款数当时为 26→27（25 款 SD 视频 + 2 款图片）。
  // 2026-12-29 升版 2.6.26（历史，已被 2.6.27 取代；10:37 巡检、10:38 复核，基线 04:38）：当时公开目录在架视频 47→51 款，上新 1 款 SD（lz-sd2.6-s2）、上新 3 款非 SD（wan-3-480p、wan-pro-480p 及本轮已下架的 wan-pro-b）、参数变化 1 款非 SD（wan-pro），内置当时为 27→28（26 款 SD 视频 + 2 款图片）。
  // 2026-12-29 升版 2.6.27（历史，已被 2.6.28 取代；16:37 巡检、16:38 复核，基线 10:38）：当时公开目录在架视频 51→50 款，上新 3 款 SD（sd2.5-4.9-720p、seedance2.5 回归、seedance2.5-s2）、下架 4 款非 SD、参数变化 1 款非 SD，内置款数当时为 28→31（29 款 SD 视频 + 2 款图片）。
  // 2026-12-29 升版 2.6.28（历史，已被 2.6.29 取代；23:15 巡检、23:15 二次复核，基线 16:38）：当时公开目录在架视频 50→49 款，下架 4 款 SD，上新 3 款非 SD（其中 wan3 已于 2.6.29 下架）、参数变化 2 款非 SD，内置款数当时 31→27。
  // 2026-12-30 升版 2.6.29（历史，已被 2.6.30 取代；04:37 巡检、04:38 二次复核，基线 2026-12-29 23:15）：当时公开目录在架视频 49→47 款，静态 MODEL_SPECS 25→24 款、内置 27→26 款（24 款 SD 视频 + 2 款图片）。下架 1 款 SD（seedance2.0-mini-s2）与 1 款非 SD（wan3）；参数变化 1 款非 SD（wan-pro-s3 时长上限 22→45 秒）。
  // 2026-12-30 升版 2.6.30（未推送中间状态，已被 2.6.31 取代；10:37 巡检、二次复核一致，基线 2026-12-30 04:38）：当时公开目录在架视频 47→48 款，静态 MODEL_SPECS 24 款、内置 26 款（deneb-wan-pro-720p/deneb-magi-2.5-1080p 动态上新、wan-pro 动态下架（已于 2.6.34 回归上架）、wan-pro-s3 改名、3 款 SD 收窄 720p/1080p）。
  // 2026-12-30 升版 2.6.31（历史，已被 2.6.32 取代；16:37 巡检、16:38 二次复核一致，相对已推送基线 2026-12-30 04:38；合并未推送 2.6.30 与本轮变化）：公开目录在架视频 47→48 款，静态 MODEL_SPECS 24→25 款、内置 models 26→27 款（25 款 SD 视频 + 2 款图片）。
  // 2026-12-30 升版 2.6.32（历史，已被 2.6.33 取代；22:37 巡检、22:38 二次复核一致，相对基线 2026-12-30 16:38）：公开目录在架视频 48→49 款，静态 MODEL_SPECS 25→26 款、内置 models 27→28 款（26 款 SD 视频 + 2 款图片）。上新 2 款 SD（seedance-2.6-pro、seedance-2.6-1080p）；下架移除 1 款 SD（seedance_v2.5，保留 seedance_v2.5_full/seedance_v2.5-s2/seedance2.5-s2）；seedance_v2.6 分辨率恢复 [720p,1080p,2k,4k] 且 pricing rates 更新为 500/700/1092/1706（本轮三处一致）；非 SD 动态变化 3 款（muse-line-a 时长档位 [5,10,15,20,30,45,60] 默认 10 且新增 21:9；veo-3.1-lite-line-a 与 veo-3.1-lite-hd-line-a 比例收窄 [16:9,9:16]、参考图 9→3、参考视频/音频 3→0）。完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
  // 2026-12-31 升版 2.6.33（历史，已被 2.6.34 取代；10:37 巡检、10:39 二次复核一致，相对基线 2026-12-30 22:38）：公开目录在架视频 49→50 款，静态 MODEL_SPECS 保持 26 款、内置 models 保持 28 款（26 款 SD 视频 + 2 款图片）。上新/回归 1 款非 SD（kling-4.5-reference-480p，不进静态表/内置 models，靠 transformModels 动态目录自动出现，以 capabilities options 时长 [3,5,10,15,30,45] 默认 5 秒为准）；无下架、无其他参数变化。完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
  // 2026-12-31 升版 2.6.34（历史，已被 2.6.35 取代；16:37 巡检，相对基线 2026-12-30 22:38；合并 2.6.33 的 kling-4.5-reference-480p 回归）：当时公开目录在架视频 49→54 款，静态 MODEL_SPECS 26→30 款、内置 models 28→32 款（30 款 SD 视频 + 2 款图片）。其中 seedance2.6/seedance2.6-s2 尚未推送即已于 2.6.35 下架。
  // 2026-12-31 升版 2.6.35（历史，已被 2.6.36 取代；22:37 巡检，相对本地 2.6.34；远程 GitHub 仍为 2.6.32）：当时公开目录在架视频 54→52 款，静态 MODEL_SPECS 30→27 款、内置 models 32→29 款（27 款 SD 视频 + 2 款图片）。
  // 2027-01-01 升版 2.6.36（历史，已被 2.6.37 取代；08:48 巡检 / 二次复核一致，相对本地 2.6.35；远程 GitHub 仍为 2.6.32）：公开目录在架视频 52→49 款，无上新、无参数变化；静态 MODEL_SPECS 27→24 款、内置 models 29→26 款（24 款 SD 视频 + 2 款图片）。下架移除 3 款 SD（deneb-seedance-2.6-1080p、deneb-seedance-2.6-flash-1080p、seedance_v2.6）。完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
  // 2027-01-01 升版 2.6.37（历史，已被 2.6.38 取代；17:16 巡检 / 二次复核一致，相对本地 2.6.36；远程 GitHub 仍为 2.6.32）：当时公开目录在架视频 49→48 款；静态 MODEL_SPECS 24→23 款、内置 models 26→25 款（23 款 SD 视频 + 2 款图片）。上新/回归 1 款 SD（seedance2.5「按条-Seedance2.5-满血」，固定 720p、4–30 秒默认 5、固定 398 积分）；下架 2 款 SD（seedance-2.6-pro、seedance2.5-s2）；参数变化 2 款 SD（sd2.5-4.9-720p 默认时长 4→5 秒且固定价 500→550 积分；seedance-2.5-40 改名「按条-Seedance 2.5-40参满血」、固定 720p、固定价 450 积分）。完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
  // 2027-01-02 升版 2.6.38（历史，已被 2.6.39 取代；08:52 巡检 / 二次复核一致，相对 2027-01-02 00:05 本地 2.6.37；推送状态未确认）：公开目录在架视频 48→45 款；静态 MODEL_SPECS 23→24 款、内置 models 25→26 款（24 款 SD 视频 + 2 款图片）。回归上新 1 款 SD（seedance_v2.6「按条-dd 2.6-满血」，720p/1080p/2k/4k 默认 720p、4–30 秒整数默认 5 秒、per_resolution 450/650/780/960 积分，三处一致）；下架 4 款非 SD（kling-4.5-1080、kling-4.5-preview-line-a、lz-kling-4.5-10-480、lz-wan-pro-h，靠动态目录自动删除）。完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
  // 2027-01-02 升版 2.6.39（16:01 巡检 / 二次复核一致，相对 2027-01-02 08:52 本地 2.6.38）：公开目录在架视频 45→52 款，无下架；静态 MODEL_SPECS 24→26 款、内置 models 26→28 款（26 款 SD 视频 + 2 款图片）。上新 2 款 SD 进静态（seedance-2.6-40、回归 seedance_v2.5_full 新价 420/600/700/900）；上新 5 款非 SD 动态带出（hj-wan-pro-480p、hj-wan-pro-720p、kling-4.5-a、回归 lz-wan-pro-h、wan-pro-tehui）；参数变化 5 款动态生效（seedance-2.0-mini-line-c、seedance-2.6-flash-line-a、muse-line-a、veo-3.1-lite-hd-line-a、veo-3.1-lite-line-a）。完整保留两款图片模型 gpt-image-2.6-sunburst-s2、achernar-seedream-5.5 与 generateImage。
  version: "2.6.39",
  apiUrl: "https://chengfengdu.icu",
  modelsUrl: "https://chengfengdu.icu/public/api-catalog",
  transformModels(this: ProviderContext, payload: unknown) {
    const data = (payload as { data?: unknown })?.data;
    if (!Array.isArray(data)) return payload;
    const cleanStrings = (value: unknown): string[] => [...new Set(
      (Array.isArray(value) ? value : [])
        .filter((item): item is string => typeof item === "string" && !!item.trim())
        .map(item => item.trim()),
    )];
    const models: Record<string, unknown>[] = [];
    const seenIds = new Set<string>();
    for (const raw of data) {
      const item = raw as Record<string, unknown>;
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      // 2026-12-29（2.6.25）：动态目录同时放行 IMAGE_MODEL_SPECS 中的全部图片模型，其余图片模型仍过滤；
      // onlySd 开启时全部图片模型都会被过滤，fallback 按模型 ID 选取对应规格。
      const isTargetImage = item.modality === "image" && isSupportedImageModelId(id);
      if (item.modality !== "video" && !isTargetImage) continue;
      if (isTargetImage) {
        if (this.config.onlySd === true) continue;
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        const fallback = IMAGE_MODEL_SPECS[id];
        const capabilities = (item.capabilities ?? {}) as Record<string, unknown>;
        const imageSizes = cleanStrings(capabilities.resolutions);
        const imageRatios = cleanStrings(capabilities.ratios);
        const rawModes = cleanStrings(capabilities.modes).map((m) => m.toLowerCase());
        const rawMaxImages =
          typeof capabilities.max_images === "number" &&
          Number.isFinite(capabilities.max_images) &&
          capabilities.max_images >= 0
            ? Math.floor(capabilities.max_images)
            : fallback.maxImages;
        let imageMode: ImageMode[];
        if (rawModes.length > 0) {
          imageMode = [];
          if (rawModes.includes("text2img")) imageMode.push("text");
          if (rawModes.includes("img2img") && rawMaxImages !== 0) {
            imageMode.push(rawMaxImages === 1 ? "singleImage" : "multiReference");
          }
          if (imageMode.length === 0) {
            imageMode = ["text", "multiReference"];
          }
        } else {
          imageMode =
            rawMaxImages === 0
              ? ["text"]
              : rawMaxImages === 1
                ? ["text", "singleImage"]
                : ["text", "multiReference"];
        }
        models.push({
          id,
          label: (typeof item.display_name === "string" && item.display_name.trim()) || fallback.label,
          type: "image",
          modelInfo: {
            mode: imageMode,
            imageSizes: imageSizes.length > 0 ? imageSizes : [...fallback.sizes],
            imageRatios: imageRatios.length > 0 ? imageRatios : [...fallback.ratios],
          },
        });
        continue;
      }
      // 2026-12-26（2.6.16）：修正 onlySd 正则，支持 sd 后紧跟数字或下划线（如 lz-sd2.6 / SD2.6），同时避免误放 sdxl、sdk、usd 等非 SD 模型。
      if (this.config.onlySd === true && ![item.series, item.id, item.display_name]
        .some(value => typeof value === "string" && /seedance|seedence|\bsd(?:\b|[\d_])/i.test(value))) continue;
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const capabilities = (item.capabilities ?? {}) as Record<string, unknown>;
      const maxImages = Math.max(0, Math.floor(Number(capabilities.max_images) || 0));
      const mode = maxImages === 0 ? ["text"]
        : maxImages === 1 ? ["text", "singleImage"]
        : ["text", "singleImage", [`imageReference:${maxImages}`]];
      const duration = (capabilities.duration ?? {}) as Record<string, unknown>;
      let baseDuration = [...new Set(
        (Array.isArray(duration.options) ? duration.options : [])
          .filter((value): value is number => Number.isInteger(value) && value > 0),
      )].sort((a, b) => a - b);
      if (!baseDuration.length && Number.isInteger(duration.min) && Number.isInteger(duration.max)
        && (duration.min as number) > 0 && (duration.max as number) >= (duration.min as number)) {
        baseDuration = Array.from(
          { length: (duration.max as number) - (duration.min as number) + 1 },
          (_, index) => (duration.min as number) + index,
        );
      }
      const ratios = cleanStrings(capabilities.ratios);
      const rangeByResolution = new Map(
        Object.entries((capabilities.duration_by_resolution ?? {}) as Record<string, { min?: unknown; max?: unknown }>)
          .filter(([, range]) => Number.isInteger(range?.min) && Number.isInteger(range?.max))
          .map(([key, range]) => [key.trim().toLowerCase(), range as { min: number; max: number }]),
      );
      const groups = new Map<string, { duration: number[]; resolution: string[] }>();
      for (const resolution of cleanStrings(capabilities.resolutions)) {
        const range = rangeByResolution.get(resolution.toLowerCase());
        const filtered = range ? baseDuration.filter(value => value >= range.min && value <= range.max) : baseDuration;
        const durations = filtered.length ? filtered
          : range ? Array.from({ length: range.max - range.min + 1 }, (_, index) => range.min + index)
          : baseDuration;
        const key = durations.join(",");
        if (!groups.has(key)) groups.set(key, { duration: durations, resolution: [] });
        groups.get(key)!.resolution.push(resolution);
      }
      if (!groups.size && baseDuration.length) {
        groups.set(baseDuration.join(","), { duration: baseDuration, resolution: [] });
      }
      models.push({
        id,
        label: (typeof item.display_name === "string" && item.display_name.trim()) || id,
        type: "video",
        modelInfo: {
          mode,
          durationResolutionMap: [...groups.values()]
            .filter(row => row.duration.length)
            .map(row => ({ ...row, ...(ratios.length ? { ratio: ratios } : {}) })),
        },
      });
    }
    const labelCounts = new Map<string, number>();
    for (const model of models) {
      const label = model.label as string;
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    for (const model of models) {
      if ((labelCounts.get(model.label as string) ?? 0) > 1) model.label = `${model.label} (${model.id})`;
    }
    return { data: models };
  },
  // 2026-12-28（2.6.20）：更新日期改为 2026-12-28，内置款数 27→25（24 款 SD 视频 + 1 款图片）；移除今晚下架的 seedance2.5、seedance2.5-flash，保留其余 5 款 SD、capella-seedance-2.5-full、seedance-2.6-flash、gpt-image-2.6-sunburst-s2 与 generateImage 不变。
  // 2026-12-28（2.6.21）：同步巡检说明（公开目录在架视频 50 款，更新日期 2026-12-28），下架 3 款与参数变化 3 款均靠 transformModels 动态目录生效；内置款数保持 25（24 款 SD 视频 + 1 款图片）不变。
  // 2026-12-28（2.6.22，未推送中间状态，已被 2.6.23 取代）：曾记录 52 款，现已按 22:37 净变化修正。
  // 2026-12-28（2.6.23，未推送中间状态，已被 2.6.24 取代）：曾记录公开目录在架视频 50 款，其中 procyon-wan-pro 现已下架。
  // 2026-12-29（2.6.24，已被 2.6.26 取代）：当时公开目录在架视频 47 款、内置 26 款。
  // 2026-12-29（2.6.25，已被 2.6.26 取代）：当时内置 27 款（25 款 SD 视频 + 2 款图片），补写新增 Seedream 5.5（achernar-seedream-5.5）参数与分档计价说明。
  // 2026-12-29（2.6.26，历史，已被 2.6.27 取代）：当时公开目录在架视频 51 款（10:37 巡检）、内置 28 款（26 款 SD 视频 + 2 款图片）。
  // 2026-12-29（2.6.27，历史，已被 2.6.28 取代）：当时公开目录在架视频 50 款（16:37 巡检）、内置 31 款（29 款 SD 视频 + 2 款图片）。
  // 2026-12-29（2.6.28，历史，已被 2.6.29 取代）：当时公开目录在架视频 49 款（23:15 巡检）、内置 27 款（25 款 SD 视频 + 2 款图片），含当时上新的 wan3（2.6.29 已下架）。
  // 2026-12-30（2.6.29，历史，已被 2.6.30 取代）：当时公开目录在架视频改为 47 款、内置 26 款。
  // 2026-12-30（2.6.30，未推送中间状态，已被 2.6.31 取代）：当时公开目录 48 款、内置 26 款（24 款 SD 视频 + 2 款图片）。
  // 2026-12-30（2.6.31，历史，已被 2.6.32 取代）：当时公开目录 48 款、内置 27 款（25 款 SD 视频 + 2 款图片）。
  // 2026-12-30（2.6.32，历史，已被 2.6.33 取代）：当时更新日期为 2026-12-30、巡检口径 22:37、公开目录 49 款、内置 28 款（26 款 SD 视频 + 2 款图片）。
  // 2026-12-31（2.6.33，历史，已被 2.6.34 取代）：当时巡检口径 10:37、公开目录 50 款、内置 28 款（26 款 SD 视频 + 2 款图片）。
  // 2026-12-31（2.6.34，历史，已被 2.6.35 取代）：当时巡检口径 16:37、公开目录 54 款、内置 32 款（30 款 SD 视频 + 2 款图片）。
  // 2026-12-31（2.6.35，历史，已被 2.6.36 取代）：当时巡检口径 22:37、公开目录 52 款、内置 29 款（27 款 SD 视频 + 2 款图片）。
  // 2027-01-01（2.6.36，历史，已被 2.6.37 取代）：当时巡检口径 08:48、公开目录 49 款、内置 26 款（24 款 SD 视频 + 2 款图片）。
  // 2027-01-01（2.6.37，历史，已被 2.6.38 取代）：当时巡检口径 17:16、公开目录 48 款、内置 25 款（23 款 SD 视频 + 2 款图片）。
  // 2027-01-02（2.6.38，历史，已被 2.6.39 取代）：当时 readme 更新日期 2027-01-02、巡检口径 08:52、公开目录 45 款、内置 26 款（24 款 SD 视频 + 2 款图片）；简述回归上新 1 款 SD（seedance_v2.6）、下架 4 款非 SD（kling-4.5-1080、kling-4.5-preview-line-a、lz-kling-4.5-10-480、lz-wan-pro-h）。
  // 2027-01-02（2.6.39）：readme 更新巡检 2027-01-02 16:01、公开目录 52 款、内置 28 款（26 款 SD 视频 + 2 款图片）；简述上新 7（2 SD 进静态、5 非 SD 动态）与参数变化 5（动态）。
  readme:
    "乘风渡AI 开放 API v1 视频与图片生成供应商（更新日期：2027-01-02，巡检 16:01，公开目录在架视频 52 款）。\n\n- 获取密钥：登录 https://chengfengdu.icu/developers 在控制台自助创建 `cfd_live_...` 格式的 API Key。\n- 模型列表：内置 28 款模型作初始列表，包含 26 款 Seedance (SD) 系列视频模型（2.6.39 上新 2 款 SD 进静态、无下架：① `seedance-2.6-40`「按条-Seedance 2.6-40参满血」固定 `720p`、5–30 秒整数默认 5 秒、比例 16:9/9:16/4:3/3:4/21:9（无 1:1）、参考图≤30（目录不支持参考视频、参考音频≤10）、提示词≤8000、按条固定 350 积分；② 回归上架 `seedance_v2.5_full`「按条-sd 2.5 满参（满血）」720p/1080p/2k/4k 默认 `720p`、4–30 秒整数默认 5 秒、6 比例、参考图≤30（目录参考视频≤10、参考音频≤10）、提示词≤45000、按条 720p=420/1080p=600/2k=700/4k=900 积分（2.6.35 曾下架，本次新价与旧价 398/580/796/1115 不同，以本次为准）；2.6.38 回归上新 1 款 SD、下架 4 款非 SD：回归上架 `seedance_v2.6`「按条-dd 2.6-满血」720p/1080p/2k/4k 默认 `720p`、4–30 秒整数默认 5 秒、6 比例、参考图≤30（目录参考视频≤10、参考音频≤10）、按条 720p=450/1080p=650/2k=780/4k=960 积分，三处一致（2.6.36 曾下架，现回归）；2.6.37 回归上架 `seedance2.5`「按条-Seedance2.5-满血」固定 `720p`、4–30 秒整数默认 5 秒、6 比例、参考图≤30（目录参考视频≤10、参考音频≤10）、提示词≤8000、按条固定 398 积分（曾在 2.6.31 下架当时名「按条-Seedance2.5-限时」，现回归且规格以本次为准，与 `seedance_v2.5` 为不同模型）；2.6.37 已下架移除 `seedance-2.6-pro`、`seedance2.5-s2`，并调整 `sd2.5-4.9-720p`（默认时长 4→5 秒、按条固定价 500→550 积分，固定 `720P`、4–30 秒、支持真人脸）与 `seedance-2.5-40`（更名为「按条-Seedance 2.5-40参满血」、分辨率收窄为固定 `720p` 默认 `720p`、定价改为按条固定 450 积分，描述所写 480P/720P 算力与 capabilities 不一致以 capabilities+pricing 为准，其余不变：4–30 秒整数默认 5 秒、6 比例、参考图≤30、目录参考音频≤10 合计≤40 不支持参考视频、提示词上限 capabilities max_prompt=8000）。2.6.36 已下架移除 `deneb-seedance-2.6-1080p`、`deneb-seedance-2.6-flash-1080p`；2.6.35 上新 `seedance_v2.5`「按秒-2.5（满血）原生」720p/1080p/4k 默认 `720p`、4–30 秒整数默认 5 秒、6 比例、参考图≤30（目录参考视频≤10、参考音频≤10）、提示词≤45000、按秒 720p=153/1080p=376/4k=605 积分/秒；注：开放 API v1 仅接收参考图字段，目录参考视频/音频上限不写入能力限制。另含 2.6.31 回归上架 `seedance2.0-mini-s2` 即「按条-Seedance2.0-mini」固定 `720p`、4–15 秒默认 5 秒、按条 60 积分；2.6.35 曾下架移除 5 款 SD：`seedance-2.6-1080p`、`seedance2.6`、`seedance2.6-s2`、`seedance_v2.5-s2`、`seedance_v2.5_full`（其中 `seedance_v2.5_full` 已于 2.6.39 回归，`seedance2.6`、`seedance2.6-s2` 为未推送 2.6.34 刚加入后即下架；另 2.6.28 已下架移除 `lz-sd2.6`、`lz-sd2.6-s2`、`seedance2.5-flash`、`seedance2.6-flash-s2`））与 2 款图片生成模型（`gpt-image-2.6-sunburst-s2` 即「gpt-image-2.6-sunburst · 高清生图」，以及 `achernar-seedream-5.5` 即「Seedream 5.5」），已补齐时长、分辨率、比例与参考图模式；通过「获取模型」按钮可拉取平台当前在架视频模型（截至 2027-01-02 16:01 巡检共 52 款；2.6.39 动态上新 5 款非 SD：`hj-wan-pro-480p`、`hj-wan-pro-720p`、`kling-4.5-a`、`lz-wan-pro-h`（2.6.38 刚下架本轮回归）、`wan-pro-tehui`；2.6.39 动态参数变化 5 款：`seedance-2.0-mini-line-c`、`seedance-2.6-flash-line-a`（两款 SD 动态均收窄仅 720p，flash-line-a 参考上限缩至 9/3/3，以 capabilities 为准）、`muse-line-a`（仅 720p、4–15 档位默认 5、删 21:9、纯文生）、`veo-3.1-lite-hd-line-a`（720p、4–15 档位默认 5、5 比例、纯文生）、`veo-3.1-lite-line-a`（720p、4–15 档位默认 5、5 比例、纯文生），均不进静态表靠动态目录自动生效；2.6.38 动态下架 4 款非 SD：`kling-4.5-1080`、`kling-4.5-preview-line-a`、`lz-kling-4.5-10-480`、`lz-wan-pro-h`（后者 2.6.39 已回归）；2.6.35 曾记录非 SD `wan-pro` 改名「按秒-快乐wan-满血」；2.6.34 曾动态上新/回归非 SD `kling-4.5-reference-480p`「按条· Kling 4.5 · 480P 全能参考」（不进静态表，靠动态目录自动出现，固定 `480p`、时长档位 [3,5,10,15,30,45] 默认 5 秒以 capabilities options 为准、参考图≤10、提示词≤11500、按条 450 积分）并下架非 SD `cfd-wan-pro`；2.6.32 曾记录非 SD 动态变化 3 款：`muse-line-a`、`veo-3.1-lite-line-a`、`veo-3.1-lite-hd-line-a`；2026-12-30 16:37 曾记录动态上新 `deneb-wan-pro-720p`、`deneb-magi-2.5-1080p`，非 SD `wan-pro-s3` 改名「按条-快乐Wan-特惠-赶紧冲」；2.6.29 非 SD 动态下架 `wan3`；2.6.28 曾动态上新/回归的 `kling-4.5-preview-line-a`、`lz-kling-4.5-10-480` 已于 2.6.38 下架）与上述 2 款图片模型并整体替换列表，下架模型自动删除（开启「只保留 SD 模型」时，这两款图片模型及其他非 SD 模型会被过滤）；对新拉取的视频模型会自动读取平台实时能力规格进行校验与调用。\n- 支持能力：视频支持文生视频、单图生视频与多图参考生视频；图片支持两款模型：① `gpt-image-2.6-sunburst · 高清生图`（支持文生图与多图参考生图，1K/2K/4K 三档分辨率、7 种画幅比例，全档统一 1 积分/张按张计费，最多 16 张参考图、提示词上限 12000 字符）；② `Seedream 5.5`（`achernar-seedream-5.5`，支持文生图与参考图生图，1K/2K/4K 三档分辨率默认 1K、9 种画幅比例 1:1/16:9/9:16/3:2/2:3/5:4/4:5/21:9/9:21，按分辨率分档计价：1K=4 积分/张、2K=8 积分/张、4K=12 积分/张，最多 4 张参考图以目录 capabilities 为准、提示词上限 20000 字符）；同时支持积分余额查询、实时报价（未填提示词或未添加参考图时亦可预估，quote 接口不可用时自动回退本地估价）、异步任务恢复与鉴权成品下载。\n- 注意事项：图片生成当前开放 `gpt-image-2.6-sunburst-s2` 与 `achernar-seedream-5.5` 两款模型，平台其他图片模型与音频生成暂未接入；视频暂不支持参考视频、参考音频与独立尾帧字段；平台生成的成品默认保留 24 小时，任务完成后会自动下载回本地保存。",
  rules: [
    {
      type: "input",
      field: "apiKey",
      title: "API Key",
      value: "",
      props: {
        type: "password",
        showPassword: true,
        autocomplete: "off",
        placeholder: "请输入乘风渡AI API Key (cfd_live_...)",
      },
      validate: [
        {
          required: true,
          message: "请填写 API Key",
          trigger: "blur",
        },
      ],
    },
    {
      type: "switch",
      field: "onlySd",
      title: "只保留 SD 模型（开启后点「获取模型」，非 SD 模型会被一键删除）",
      value: false,
    },
  ],
  // 2026-12-25（2.6.13）：已移除下架的 lz-sd2.6flash；2026-12-26（2.6.16）：新增 SD 视频 lz-sd2.6（720P，默认4s，参考图30）；2026-12-27（2.6.18）：已移除下架的 seedance_v2.5_full、seedance_v2.5-s2（保留 capella-seedance-2.5-full）；2026-12-27（2.6.19）：新增 7 款 SD 视频（含回归上架的 seedance_v2.5_full、seedance_v2.5-s2 及 seedance2.0-mini-s2、seedance2.5、seedance2.5-flash、seedance2.6-flash、seedance2.6-flash-s2）；2026-12-28（2.6.20）：移除今晚下架的 seedance2.5、seedance2.5-flash，保留其余 5 款 SD、seedance-2.6-flash 与 capella-seedance-2.5-full，当时共 25 款（24 款 SD 视频 + 1 款图片）；2026-12-28（2.6.21）：当时内置款数仍 25（24 款 SD 视频 + 1 款图片）；2026-12-28（2.6.22，未推送中间状态，已被 2.6.23 取代）：当时内置款数仍 25；2026-12-28（2.6.23，未推送中间状态，已被 2.6.24 取代）：seedance2.5-flash 回归上架并加回本内置数组（数组内须保持纯 JSON 勿加注释），当时内置款数 25→26（25 款 SD 视频 + 1 款图片）；2026-12-29（2.6.24，已被 2.6.26 取代）：当时内置款数仍 26；2026-12-29（2.6.25，已被 2.6.26 取代）：新增图片模型 achernar-seedream-5.5（Seedream 5.5），当时内置款数 26→27；2026-12-29（2.6.26，已被 2.6.27 取代）：新增 SD 视频 lz-sd2.6-s2（按条-SD2.6特价），当时内置款数 27→28（26 款 SD 视频 + 2 款图片）；2026-12-29（2.6.27，历史，已被 2.6.28 取代）：当时新增/回归 3 款 SD 视频 sd2.5-4.9-720p、seedance2.5、seedance2.5-s2，当时内置款数 28→31（29 款 SD 视频 + 2 款图片）；2026-12-29（2.6.28，历史，已被 2.6.29 取代）：当时移除下架 4 款 SD 视频 lz-sd2.6、lz-sd2.6-s2、seedance2.5-flash、seedance2.6-flash-s2，内置款数 31→27（25 款 SD 视频 + 2 款图片）；2026-12-30（2.6.29，历史，已被 2.6.30 取代）：移除下架 SD 视频 seedance2.0-mini-s2，内置款数 27→26（24 款 SD 视频 + 2 款图片）；2026-12-30（2.6.30，未推送中间状态，已被 2.6.31 取代）：当时同步收窄 seedance_v2.5_full、seedance_v2.5-s2、seedance_v2.6 为 720p/1080p，内置仍 26；2026-12-30（2.6.31，历史，已被 2.6.32 取代）：移除下架 seedance2.5，回归加回 seedance2.0-mini-s2，新增 seedance_v2.5，恢复 seedance_v2.5_full 与 seedance_v2.5-s2，内置 26→27；2026-12-30（2.6.32，历史，已被 2.6.33 取代）：移除下架 seedance_v2.5，新增 seedance-2.6-pro 与 seedance-2.6-1080p，恢复 seedance_v2.6 为 720p/1080p/2k/4k，内置款数 27→28（26 款 SD 视频 + 2 款图片；数组内保持纯 JSON 勿加注释），muse-line-a、veo-3.1-lite-line-a、veo-3.1-lite-hd-line-a 均非 SD 不进本数组；2026-12-31（2.6.33，历史，已被 2.6.34 取代）：内置款数仍 28（26 款 SD 视频 + 2 款图片），kling-4.5-reference-480p 为非 SD 动态模型不进本数组；2026-12-31（2.6.34，历史，已被 2.6.35 取代）：当时新增 4 款 SD 视频，内置款数 28→32；2026-12-31（2.6.35，历史，已被 2.6.36 取代）：新增 2 款 SD 视频 seedance-2.5-40、seedance_v2.5，移除下架 5 款 SD 视频，内置款数 32→29；2027-01-01（2.6.36，历史，已被 2.6.37 取代）：移除下架 3 款 SD 视频 deneb-seedance-2.6-1080p、deneb-seedance-2.6-flash-1080p、seedance_v2.6，内置款数 29→26；2027-01-01（2.6.37，历史，已被 2.6.38 取代）：回归加回 seedance2.5「按条-Seedance2.5-满血」，移除下架 seedance-2.6-pro、seedance2.5-s2，同步更新 seedance-2.5-40 label 与 resolution 为固定 720p，内置款数 26→25；2027-01-02（2.6.38，历史，已被 2.6.39 取代）：回归加回 seedance_v2.6「按条-dd 2.6-满血」（720p/1080p/2k/4k，4–30 秒，maxImages 30），内置款数 25→26（24 款 SD 视频 + 2 款图片；数组内保持纯 JSON 勿加注释）；2027-01-02（2.6.39）：新增 seedance-2.6-40（固定 720p，5–30 秒，无 1:1，maxImages 30）、回归加回 seedance_v2.5_full（720p/1080p/2k/4k，4–30 秒，6 比例，maxImages 30），内置款数 26→28（26 款 SD 视频 + 2 款图片；数组内保持纯 JSON 勿加注释）。
  models: [
    {
      "id": "seedance-2.0-mini-s2",
      "label": "按条-Seedance-2.0-mini-480",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:9"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], "resolution": ["480p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance2.0-mini",
      "label": "按秒-Seedance2.0-mini",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:9"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], "resolution": ["480p", "720p"], "ratio": ["16:9", "9:16", "1:1"] }
      ]
    },
    {
      "id": "seedance2.0-933",
      "label": "按秒-Seedance2.0-满血",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:9"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], "resolution": ["480p", "720p", "1080p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.0-mini-s3",
      "label": "按条-Seedance-2.0-mini-720",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:9"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], "resolution": ["720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.0-fast",
      "label": "按条-Seedance-2.0-fast-480",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:9"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], "resolution": ["480p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.6-flash",
      "label": "按秒-Seedance 2.6-flash",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p", "1080p"], "ratio": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] }
      ]
    },
    {
      "id": "seedance_v2.0_fast",
      "label": "按条- 2.0 快速-长期稳定",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:9"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], "resolution": ["720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance2.0-903",
      "label": "按条-Seedance2.0",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:9"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], "resolution": ["720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.6-flash-480",
      "label": "按条-Seedance-2.6-flash-特惠",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["480p"], "ratio": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] }
      ]
    },
    {
      "id": "seedance-2.6-1005",
      "label": "按条-Seedance 2.6-flash-限时特惠",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p"], "ratio": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] }
      ]
    },
    {
      "id": "maia-seedance-2.6-line3",
      "label": "按条-Seedance 2.6 · 720P",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 10, 15, 20, 30], "resolution": ["720p"], "ratio": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] }
      ]
    },
    {
      "id": "seedance_v2.5_full",
      "label": "按条-sd 2.5 满参（满血）",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p", "1080p", "2k", "4k"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "capella-seedance-2.5-full",
      "label": "2.5 · 满血满参考稳定",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [5, 8, 10, 15, 20, 30], "resolution": ["720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.6-z2-flash-480p",
      "label": "按条- Seedance 2.6 · 480P",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 10, 15, 20, 30], "resolution": ["480p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.6-z2-flash-720p",
      "label": "按条-Seedance 2.6 -720P",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 10, 15, 20, 30], "resolution": ["720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance_v2.6",
      "label": "按条-dd 2.6-满血",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p", "1080p", "2k", "4k"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.0-mini",
      "label": "Seedance 2.0 Mini",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:9"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 8, 10, 15], "resolution": ["480p", "720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.6-480-flash",
      "label": "按秒-Seedance-2.6-480-flash",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["480p"], "ratio": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] }
      ]
    },
    {
      "id": "seedance-2.6-720-flash",
      "label": "按秒-Seedance-2.6-720-flash",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "sd2.5-4.9-720p",
      "label": "按条-2.5满参-720P",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720P"], "ratio": ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"] }
      ]
    },
    {
      "id": "seedance2.5",
      "label": "按条-Seedance2.5-满血",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p"], "ratio": ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"] }
      ]
    },
    {
      "id": "seedance2.0-mini-s2",
      "label": "按条-Seedance2.0-mini",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], "resolution": ["720p"], "ratio": ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"] }
      ]
    },
    {
      "id": "seedance2.6-flash",
      "label": "按条-Seedance2.6-flash-720P",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:10"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.5-40",
      "label": "按条-Seedance 2.5-40参满血",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance_v2.5",
      "label": "按秒-2.5（满血）原生",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p", "1080p", "4k"], "ratio": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "seedance-2.6-40",
      "label": "按条-Seedance 2.6-40参满血",
      "type": "video",
      "mode": ["text", "singleImage", ["imageReference:30"]],
      "durationResolutionMap": [
        { "duration": [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], "resolution": ["720p"], "ratio": ["16:9", "9:16", "4:3", "3:4", "21:9"] }
      ]
    },
    {
      "id": "gpt-image-2.6-sunburst-s2",
      "label": "gpt-image-2.6-sunburst · 高清生图",
      "type": "image",
      "mode": ["text", "multiReference"],
      "imageSizes": ["1K", "2K", "4K"],
      "imageRatios": ["1:1", "3:2", "2:3", "16:9", "9:16", "4:3", "3:4"]
    },
    {
      "id": "achernar-seedream-5.5",
      "label": "Seedream 5.5",
      "type": "image",
      "mode": ["text", "multiReference"],
      "imageSizes": ["1K", "2K", "4K"],
      "imageRatios": ["1:1", "16:9", "9:16", "3:2", "2:3", "5:4", "4:5", "21:9", "9:21"]
    }
  ],

  async getBalance(this: ProviderContext): Promise<ProviderBalance> {
    this.signal?.throwIfAborted();
    const apiKey = requireApiKey(this.config);
    const response = await this.tool.fetch(`${BASE_URL}/v1/balance`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: createTimeoutSignal(QUERY_TIMEOUT_MS, this.signal),
    });

    const payload = await readResponsePayload(response);
    if (!response.ok) {
      throw new Error(formatHttpError(this, response.status, payload, "查询积分余额失败"));
    }

    if (!payload || typeof payload !== "object") {
      throw new Error("查询积分余额返回格式异常");
    }

    const data = payload as Record<string, unknown>;
    const balanceCredits =
      typeof data.balance_credits === "number"
        ? data.balance_credits
        : typeof data.balance === "number"
          ? data.balance
          : NaN;
    if (!Number.isFinite(balanceCredits)) {
      throw new Error("积分余额接口未返回有效的 balance_credits 数值");
    }

    let keyBalance: number | null | undefined = undefined;
    if (data.daily_credit_limit === null) {
      keyBalance = null;
    } else if (typeof data.daily_credit_limit === "number") {
      const used = typeof data.today_used_credits === "number" ? data.today_used_credits : 0;
      keyBalance = Math.max(0, data.daily_credit_limit - used);
    }

    return {
      balance: balanceCredits,
      unit: "积分",
      ...(keyBalance !== undefined ? { keyBalance } : {}),
    };
  },

  async getPrice(
    this: ProviderContext,
    request: ProviderPriceRequest,
  ): Promise<ProviderPrice | null> {
    this.signal?.throwIfAborted();
    if (request.type === "image") {
      const modelId = request.model?.trim();
      if (!modelId) {
        return null;
      }
      const spec = isSupportedImageModelId(modelId) ? IMAGE_MODEL_SPECS[modelId] : undefined;
      if (!spec) {
        return null;
      }

      const apiKey = this.config?.apiKey?.trim().replace(/^Bearer\s+/i, "");
      const tipParts: string[] = [];

      let size = spec.defaultSize;
      const rawSize = request.size?.trim();
      if (rawSize) {
        const matched = spec.sizes.find((item) => item.toLowerCase() === rawSize.toLowerCase());
        if (matched) {
          size = matched;
        } else {
          tipParts.push(
            `模型不支持尺寸 ${rawSize}（可选 ${spec.sizes.join("/")}），已按默认 ${spec.defaultSize} 估算`,
          );
        }
      }

      let ratio = spec.defaultRatio;
      const rawRatio = request.ratio?.trim();
      if (rawRatio) {
        if (spec.ratios.includes(rawRatio)) {
          ratio = rawRatio;
        } else {
          tipParts.push(
            `模型不支持比例 ${rawRatio}（可选 ${spec.ratios.join("/")}），已按默认 ${spec.defaultRatio} 估算`,
          );
        }
      }

      let count = 1;
      if (request.n !== undefined) {
        if (
          typeof request.n === "number" &&
          Number.isInteger(request.n) &&
          request.n >= 1 &&
          request.n <= MAX_IMAGE_BATCH_N
        ) {
          count = request.n;
        } else if (
          typeof request.n === "number" &&
          Number.isInteger(request.n) &&
          request.n > MAX_IMAGE_BATCH_N
        ) {
          count = MAX_IMAGE_BATCH_N;
          tipParts.push(
            `生成数量超过单次上限（最多 ${MAX_IMAGE_BATCH_N} 张），已按 ${MAX_IMAGE_BATCH_N} 张估算`,
          );
        } else {
          tipParts.push(`生成数量 ${String(request.n)} 无效，已按默认 1 张估算`);
        }
      }

      const promptText = typeof request.prompt === "string" ? request.prompt.trim() : "";
      if (spec.maxPrompt > 0 && promptText.length > spec.maxPrompt) {
        tipParts.push(`提示词超过上限（最多 ${spec.maxPrompt} 字符），生成前请精简`);
      }

      const refCount = request.images?.length ?? 0;
      if (refCount > spec.maxImages) {
        tipParts.push(`参考图超过上限（最多 ${spec.maxImages} 张），以下先按当前参数估算`);
      }

      if (request.mask) {
        tipParts.push("当前平台不支持蒙版参数（mask），生成前请移除");
      }
      if (
        request.quality !== undefined &&
        request.quality !== null &&
        String(request.quality).trim() !== ""
      ) {
        tipParts.push("当前平台不支持画质参数（quality），生成前请留空");
      }
      if (
        request.outputFormat !== undefined &&
        request.outputFormat !== null &&
        String(request.outputFormat).trim() !== ""
      ) {
        tipParts.push("当前平台不支持自定义输出格式（outputFormat），生成前请留空");
      }
      if (request.other && Object.keys(request.other).some((k) => request.other?.[k] !== undefined)) {
        tipParts.push("额外参数未计入估价，生成时不支持传入额外参数");
      }

      if (apiKey) {
        try {
          const quoteBody: Record<string, unknown> = {
            model: modelId,
            duration: spec.defaultDuration,
            resolution: size,
            ratio,
          };
          const response = await this.tool.fetch(`${BASE_URL}/v1/videos/quote`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(quoteBody),
            signal: createTimeoutSignal(QUERY_TIMEOUT_MS, this.signal),
          });
          const payload = await readResponsePayload(response);
          if (response.ok && payload && typeof payload === "object") {
            const quote = payload as Record<string, unknown>;
            const unitCredits =
              typeof quote.credits === "number"
                ? quote.credits
                : typeof quote.price_units === "number"
                  ? quote.price_units
                  : NaN;
            if (Number.isFinite(unitCredits)) {
              const totalCredits = unitCredits * count;
              const pricingNote = formatImagePricingNote(spec, size, unitCredits, count);
              const quoteTips = [pricingNote, ...tipParts];
              if (
                typeof quote.balance_credits === "number" &&
                (quote.sufficient === false || quote.balance_credits < totalCredits)
              ) {
                quoteTips.unshift(`当前可用积分不足（可用 ${quote.balance_credits} 积分）`);
              }
              return {
                price: `${totalCredits} 积分`,
                tips: formatPriceTips(quoteTips),
                totalAmount: totalCredits,
              };
            }
          }
        } catch {
          this.signal?.throwIfAborted();
        }
      }

      const unitCredits = estimateImageUnitCredits(spec, size);
      const totalCredits = unitCredits * count;
      const pricingNote = formatImagePricingNote(spec, size, unitCredits, count);
      const fallbackTips = [pricingNote, ...tipParts];
      if (!apiKey) {
        fallbackTips.push("配置 API Key 后可实时校验最新锁价与余额");
      } else {
        fallbackTips.push("实时报价暂不可用，以下为本地估算，以实际账单为准");
      }
      return {
        price: `${totalCredits} 积分`,
        tips: formatPriceTips(fallbackTips),
        totalAmount: totalCredits,
      };
    }

    if (request.type !== "video") {
      return null;
    }
    const modelId = request.model?.trim();
    if (!modelId) {
      return null;
    }

    const apiKey = this.config?.apiKey?.trim().replace(/^Bearer\s+/i, "");
    let spec: ModelSpec;
    try {
      spec = await getModelSpec(this, modelId, apiKey);
    } catch {
      this.signal?.throwIfAborted();
      return null;
    }

    const tipParts: string[] = [];

    // 分辨率：缺省或不匹配时回退默认分辨率，不阻断报价
    let resolution: string | undefined = spec.defaultResolution || spec.resolutions[0] || undefined;
    const rawResolution = request.resolution?.trim();
    let resolutionDefaulted = false;
    if (rawResolution) {
      if (spec.resolutions.length > 0) {
        const matched = spec.resolutions.find(
          (item) => item.toLowerCase() === rawResolution.toLowerCase(),
        );
        if (matched) {
          resolution = matched;
        } else {
          tipParts.push(
            `模型不支持分辨率 ${rawResolution}（可选 ${spec.resolutions.join("/")}），已按${resolution ? `默认 ${resolution}` : "可选档位"}估算`,
          );
        }
      } else {
        resolution = rawResolution;
      }
    } else if (resolution && spec.resolutions.length > 1 && spec.pricing.type !== "fixed") {
      resolutionDefaulted = true;
    }

    // 时长：缺省或不匹配时回退默认时长，不阻断报价
    const fallbackDuration =
      spec.defaultDuration || (spec.durations.length > 0 ? spec.durations[0] : undefined);
    let duration: number | undefined = fallbackDuration;
    let durationDefaulted = false;
    if (request.duration !== undefined) {
      if (
        Number.isInteger(request.duration) &&
        (spec.durations.length === 0 || spec.durations.includes(request.duration))
      ) {
        duration = request.duration;
      } else {
        tipParts.push(
          `模型不支持时长 ${String(request.duration)} 秒${duration !== undefined ? `，已按默认 ${duration} 秒估算` : ""}`,
        );
      }
    } else if (
      duration !== undefined &&
      (spec.pricing.type === "per_second" ||
        (spec.pricing.type === "unknown" && spec.durations.length > 1))
    ) {
      durationDefaulted = true;
    }

    // 比例：缺省或不匹配时回退默认比例，不阻断报价
    let ratio: string | undefined = spec.ratios[0];
    const rawRatio = request.ratio?.trim();
    if (rawRatio) {
      if (spec.ratios.length === 0 || spec.ratios.includes(rawRatio)) {
        ratio = rawRatio;
      } else {
        tipParts.push(`模型不支持比例 ${rawRatio}（可选 ${spec.ratios.join("/")}），已按默认比例估算`);
      }
    }

    // 提示词、模式、参考素材和附加参数均仅在 tips 中说明，不阻断估价
    const promptText = typeof request.prompt === "string" ? request.prompt.trim() : "";
    if (spec.maxPrompt > 0 && promptText.length > spec.maxPrompt) {
      tipParts.push(`提示词超过上限（最多 ${spec.maxPrompt} 字符），生成前请精简`);
    }
    if (request.lastFrame) {
      tipParts.push("当前平台不支持独立尾帧，未计入估价");
    }
    if (request.videos?.length) {
      tipParts.push("当前平台不支持参考视频，未计入估价");
    }
    if (request.audios?.length) {
      tipParts.push("当前平台不支持参考音频，未计入估价");
    }
    if (request.generateAudio === true) {
      tipParts.push("音频生成开关未单独计入，以实际账单为准");
    }
    if (request.watermark === true) {
      tipParts.push("平台无水印直出，不支持开启水印参数");
    }
    if (request.other && Object.keys(request.other).some((k) => request.other?.[k] !== undefined)) {
      tipParts.push("额外参数未计入估价，以实际账单为准");
    }

    const refCount = (request.firstFrame ? 1 : 0) + (request.images?.length ?? 0);
    if (
      request.mode &&
      request.mode !== "text" &&
      request.mode !== "singleImage" &&
      !Array.isArray(request.mode)
    ) {
      tipParts.push("当前平台暂不支持首尾帧模式，已按基础生成估算");
    } else if (request.mode === "text" && refCount > 0) {
      tipParts.push("文生视频模式生成时不支持参考图");
    } else if (request.mode === "singleImage" && refCount > 1) {
      tipParts.push(`单图模式生成时仅支持 1 张参考图（当前 ${refCount} 张）`);
    }
    if (refCount > spec.maxImages) {
      tipParts.push(
        spec.maxImages === 0
          ? "该模型仅支持文生视频，生成时不支持参考图"
          : `参考图超过上限（最多 ${spec.maxImages} 张），以下先按当前参数估算`,
      );
    }

    if (durationDefaulted && duration !== undefined) {
      tipParts.push(`未选时长，按默认 ${duration} 秒估算`);
    }
    if (resolutionDefaulted && resolution) {
      tipParts.push(`未选分辨率，按默认 ${resolution} 估算`);
    }

    const wantsImg2Video =
      spec.maxImages > 0 &&
      (refCount > 0 || request.mode === "singleImage" || Array.isArray(request.mode));
    const apiMode = wantsImg2Video ? "img2video" : "text2video";

    if (apiKey) {
      try {
        const quoteBody: Record<string, unknown> = {
          model: modelId,
          mode: apiMode,
          ...(duration !== undefined ? { duration } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
          ...(ratio !== undefined ? { ratio } : {}),
        };
        const response = await this.tool.fetch(`${BASE_URL}/v1/videos/quote`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(quoteBody),
          signal: createTimeoutSignal(QUERY_TIMEOUT_MS, this.signal),
        });
        const payload = await readResponsePayload(response);
        if (response.ok && payload && typeof payload === "object") {
          const quote = payload as Record<string, unknown>;
          const credits =
            typeof quote.credits === "number"
              ? quote.credits
              : typeof quote.price_units === "number"
                ? quote.price_units
                : NaN;
          if (Number.isFinite(credits)) {
            const quoteTips = [...tipParts];
            if (quote.sufficient === false && typeof quote.balance_credits === "number") {
              quoteTips.unshift(`当前可用积分不足（可用 ${quote.balance_credits} 积分）`);
            }
            return {
              price: `${credits} 积分`,
              tips: formatPriceTips(quoteTips),
              totalAmount: credits,
            };
          }
        }
      } catch {
        this.signal?.throwIfAborted();
      }
    }

    const local = estimateLocalFallback(spec, duration, resolution);
    if (!local) {
      return null;
    }
    const fallbackTips = [...tipParts];
    if (!apiKey) {
      fallbackTips.unshift("配置 API Key 后可实时校验最新锁价与余额");
    } else {
      fallbackTips.unshift("实时报价暂不可用，以下为本地估算，以实际账单为准");
    }
    if (local.tierFallback) {
      fallbackTips.push("请选择分辨率查看单档总价");
    }
    return {
      price: local.price,
      tips: formatPriceTips(fallbackTips),
      ...(local.totalAmount !== undefined ? { totalAmount: local.totalAmount } : {}),
    };
  },

  async generateImage(this: ProviderContext, request: ImageRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    const apiKey = requireApiKey(this.config);

    const modelId = request.model?.trim() ?? "";
    const spec = await getImageModelSpec(this, modelId, apiKey);

    const prompt = request.prompt?.trim();
    if (!prompt) {
      throw new Error("请输入图片提示词");
    }
    if (spec.maxPrompt > 0 && prompt.length > spec.maxPrompt) {
      throw new Error(`模型「${spec.label}」提示词长度不能超过 ${spec.maxPrompt} 个字符`);
    }

    if (request.mask !== undefined && request.mask !== null) {
      throw new Error("乘风渡AI图片生成暂不支持蒙版（mask）参数");
    }
    if (
      request.quality !== undefined &&
      request.quality !== null &&
      String(request.quality).trim() !== ""
    ) {
      throw new Error("乘风渡AI图片生成不支持自定义画质（quality）参数，请通过 1K/2K/4K 尺寸档位控制清晰度");
    }
    if (
      request.outputFormat !== undefined &&
      request.outputFormat !== null &&
      String(request.outputFormat).trim() !== ""
    ) {
      throw new Error("乘风渡AI图片生成暂不支持指定输出格式（outputFormat）参数");
    }
    if (
      request.other &&
      Object.keys(request.other).some((k) => request.other?.[k] !== undefined)
    ) {
      throw new Error("存在当前供应商不支持的额外参数");
    }

    let size = spec.defaultSize;
    if (request.size !== undefined && request.size.trim() !== "") {
      const matched = spec.sizes.find(
        (item) => item.toLowerCase() === request.size!.trim().toLowerCase(),
      );
      if (!matched) {
        throw new Error(
          `模型「${spec.label}」不支持尺寸 ${request.size}，可选值：${spec.sizes.join("、")}`,
        );
      }
      size = matched;
    }

    let ratio = spec.defaultRatio;
    if (request.ratio !== undefined && request.ratio.trim() !== "") {
      const cleanRatio = request.ratio.trim();
      if (!spec.ratios.includes(cleanRatio)) {
        throw new Error(
          `模型「${spec.label}」不支持画面比例 ${cleanRatio}，可选值：${spec.ratios.join("、")}`,
        );
      }
      ratio = cleanRatio;
    }

    let count = 1;
    if (request.n !== undefined) {
      if (typeof request.n !== "number" || !Number.isInteger(request.n) || request.n < 1) {
        throw new Error(`生成数量 n 必须为 1 到 ${MAX_IMAGE_BATCH_N} 之间的整数`);
      }
      if (request.n > MAX_IMAGE_BATCH_N) {
        throw new Error(`单次最多生成 ${MAX_IMAGE_BATCH_N} 张图片，当前请求为 ${request.n} 张`);
      }
      count = request.n;
    }

    const referenceInputs = request.images ?? [];
    if (referenceInputs.length > spec.maxImages) {
      throw new Error(`模型「${spec.label}」最多支持 ${spec.maxImages} 张参考图片`);
    }

    const referenceFields = await prepareReferenceFields(this, apiKey, referenceInputs);
    const results: MediaAsset[] = [];
    const submittedTaskIds: string[] = [];

    for (let i = 0; i < count; i++) {
      this.signal?.throwIfAborted();
      const clientRef =
        count === 1
          ? `tf-img-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
          : `tf-img-${Date.now()}-${i + 1}-${Math.random().toString(36).slice(2, 10)}`;

      const body: Record<string, unknown> = {
        model: modelId,
        prompt,
        duration: spec.defaultDuration,
        resolution: size,
        ratio,
        client_reference: clientRef,
        ...referenceFields,
      };

      const createResp = await this.tool.fetch(`${BASE_URL}/v1/videos/generations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Idempotency-Key": clientRef,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: createTimeoutSignal(REQUEST_TIMEOUT_MS, this.signal),
      });

      const createPayload = await readResponsePayload(createResp);
      if (!createResp.ok) {
        throw new Error(
          formatHttpError(this, createResp.status, createPayload, "创建图片生成任务失败"),
        );
      }

      if (!createPayload || typeof createPayload !== "object") {
        throw new Error("创建图片生成任务返回格式异常");
      }

      const taskObj = createPayload as Record<string, unknown>;
      const taskId = typeof taskObj.id === "string" ? taskObj.id.trim() : "";
      if (!taskId) {
        throw new Error("创建图片生成任务成功，但未返回有效的任务 ID");
      }

      submittedTaskIds.push(taskId);
      await this.saveTaskData?.({
        taskId,
        model: modelId,
        clientReference: clientRef,
        mediaType: "image",
        ...(submittedTaskIds.length > 1 ? { taskIds: [...submittedTaskIds] } : {}),
      });

      const status = typeof taskObj.status === "string" ? taskObj.status.trim() : "";
      if (TERMINAL_FAILURE_STATUSES.has(status)) {
        throw markTaskFailed(extractTaskFailureMessage(this, taskObj, "image"));
      }

      const assets =
        status === "completed"
          ? await downloadCompletedMedia(this, apiKey, taskId, "image")
          : await pollAndDownloadTask(this, apiKey, taskId, "image");
      results.push(...assets);
    }

    return results;
  },

  async generateVideo(this: ProviderContext, request: VideoRequest): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    const apiKey = requireApiKey(this.config);

    const prompt = request.prompt?.trim();
    if (!prompt) {
      throw new Error("请输入视频提示词");
    }

    if (request.watermark === true) {
      throw new Error("乘风渡AI全站无水印直出，不支持开启水印参数");
    }

    if (
      request.other &&
      Object.keys(request.other).some((k) => request.other?.[k] !== undefined)
    ) {
      throw new Error("存在当前供应商不支持的额外参数");
    }

    const modelSpec = await getModelSpec(this, request.model, apiKey);
    const { spec, duration, resolution, ratio } = applySpecConstraints(
      modelSpec,
      request.duration,
      request.resolution,
      request.ratio,
    );

    if (spec.maxPrompt > 0 && prompt.length > spec.maxPrompt) {
      throw new Error(`模型「${spec.label}」提示词长度不能超过 ${spec.maxPrompt} 个字符`);
    }

    const referenceInputs = collectReferenceInputs(request, spec);
    const referenceFields = await prepareReferenceFields(this, apiKey, referenceInputs);
    const apiMode = referenceInputs.length > 0 ? "img2video" : "text2video";

    const clientRef = `tf-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const body: Record<string, unknown> = {
      model: request.model,
      prompt,
      mode: apiMode,
      ...(duration !== undefined ? { duration } : {}),
      ...(resolution !== undefined ? { resolution } : {}),
      ...(ratio !== undefined ? { ratio } : {}),
      client_reference: clientRef,
      ...referenceFields,
    };

    const createResp = await this.tool.fetch(`${BASE_URL}/v1/videos/generations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Idempotency-Key": clientRef,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: createTimeoutSignal(REQUEST_TIMEOUT_MS, this.signal),
    });

    const createPayload = await readResponsePayload(createResp);
    if (!createResp.ok) {
      throw new Error(
        formatHttpError(this, createResp.status, createPayload, "创建视频生成任务失败"),
      );
    }

    if (!createPayload || typeof createPayload !== "object") {
      throw new Error("创建视频生成任务返回格式异常");
    }

    const taskObj = createPayload as Record<string, unknown>;
    const taskId = typeof taskObj.id === "string" ? taskObj.id.trim() : "";
    if (!taskId) {
      throw new Error("创建视频生成任务成功，但未返回有效的任务 ID");
    }

    await this.saveTaskData?.({
      taskId,
      model: request.model,
      clientReference: clientRef,
      mediaType: "video",
    });

    const status = typeof taskObj.status === "string" ? taskObj.status.trim() : "";
    if (TERMINAL_FAILURE_STATUSES.has(status)) {
      throw markTaskFailed(extractTaskFailureMessage(this, taskObj, "video"));
    }

    if (status === "completed") {
      return await downloadCompletedMedia(this, apiKey, taskId, "video");
    }

    return await pollAndDownloadTask(this, apiKey, taskId, "video");
  },

  async resumeTask(this: ProviderContext, data: ProviderTaskData): Promise<MediaAsset[]> {
    this.signal?.throwIfAborted();
    if (!data || typeof data !== "object") {
      throw new Error("任务恢复数据无效");
    }
    const rawMediaType = data.mediaType;
    let mediaType: "video" | "image";
    if (rawMediaType === undefined || rawMediaType === "video") {
      mediaType = "video";
    } else if (rawMediaType === "image") {
      mediaType = "image";
    } else {
      throw new Error(`任务恢复数据中的 mediaType 无效：${String(rawMediaType)}`);
    }

    const taskId = typeof data.taskId === "string" ? data.taskId.trim() : "";
    if (!taskId) {
      throw new Error("任务恢复数据缺少有效的 taskId");
    }
    const apiKey = requireApiKey(this.config);

    if (mediaType === "image" && Array.isArray(data.taskIds) && data.taskIds.length > 0) {
      const taskIds: string[] = [];
      for (const item of data.taskIds) {
        if (typeof item !== "string" || !item.trim()) {
          throw new Error("任务恢复数据中的 taskIds 无效");
        }
        taskIds.push(item.trim());
      }
      if (!taskIds.includes(taskId)) {
        taskIds.push(taskId);
      }
      const results: MediaAsset[] = [];
      for (const id of taskIds) {
        const assets = await pollAndDownloadTask(this, apiKey, id, "image");
        results.push(...assets);
      }
      return results;
    }

    return await pollAndDownloadTask(this, apiKey, taskId, mediaType);
  },
};
