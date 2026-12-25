export const mediaChrome = 18;
export const defaultMediaBaseSide = 280;
export const defaultMediaMaxEdge = 440;
export const minMediaNodeWidth = 160;
export const titleBarHeight = 28;
export const defaultImageRatio = "16:9";
export const defaultVideoRatio = "9:16";

const aspectRatioText = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/;

/** 解析 "W:H" 比例字符串为宽高比；非法值、空值、"auto" 或结果溢出/下溢时返回 0。 */
export function parseAspectRatio(ratio?: string | null): number {
  if (typeof ratio !== "string") return 0;
  const match = ratio.trim().match(aspectRatioText);
  if (!match) return 0;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0;
  const result = width / height;
  // 同时校验正倒数有限，避免极大/极小数值组合导致后续宽高计算溢出为 Infinity。
  return Number.isFinite(result) && result > 0 && Number.isFinite(1 / result) ? result : 0;
}

/** 计算媒体节点在指定比例和最小卡片高度下的最小外宽；约束优先级：最小宽高 > 严格比例 > 默认长边上限。 */
export function calcMinMediaWidth(aspect: number, minCardHeight = 100): number {
  if (!Number.isFinite(aspect) || aspect <= 0 || !Number.isFinite(1 / aspect)) return minMediaNodeWidth;
  const minHeight = Number.isFinite(minCardHeight) && minCardHeight > mediaChrome ? minCardHeight : 100;
  const fromHeight = (minHeight - mediaChrome) * aspect + mediaChrome;
  return Number.isFinite(fromHeight) && fromHeight > minMediaNodeWidth ? fromHeight : minMediaNodeWidth;
}

/** 按等视觉面积公式计算媒体节点默认外宽（基准方图 280×280，先受长边上限 440 约束，再按最小宽高钳制）。 */
export function calcDefaultMediaWidth(aspect: number, minCardHeight = 100): number {
  if (!Number.isFinite(aspect) || aspect <= 0 || !Number.isFinite(1 / aspect)) return minMediaNodeWidth;
  const baseArea = defaultMediaBaseSide * defaultMediaBaseSide;
  let contentWidth = Math.sqrt(baseArea * aspect);
  if (contentWidth > defaultMediaMaxEdge) contentWidth = defaultMediaMaxEdge;
  else if (contentWidth / aspect > defaultMediaMaxEdge) contentWidth = defaultMediaMaxEdge * aspect;
  const minWidth = calcMinMediaWidth(aspect, minCardHeight);
  const rounded = Math.round(contentWidth + mediaChrome);
  return Number.isFinite(rounded) ? Math.max(minWidth, rounded) : minWidth;
}

export type RatioOverride = { url: string; ratio: string; followActual?: boolean; aspect?: number };

/** 判断节点持久化的比例覆盖标记是否对当前 URL 与所选比例生效（followActual 表示跟随实际尺寸，不算覆盖）。 */
export function isRatioOverrideActive(override: unknown, url?: string, selectedRatio?: string | null): boolean {
  if (!url || !override || typeof override !== "object") return false;
  const item = override as { url?: unknown; ratio?: unknown; followActual?: unknown };
  if (item.followActual === true) return false;
  return item.url === url && typeof item.ratio === "string" && item.ratio === selectedRatio && parseAspectRatio(item.ratio) > 0;
}

/** 判断节点是否因用户主动替换素材而需要对当前 URL 与所选比例跟随实际尺寸。 */
export function isRatioFollowActual(override: unknown, url?: string, selectedRatio?: string | null): boolean {
  if (!url || !override || typeof override !== "object") return false;
  const item = override as { url?: unknown; ratio?: unknown; followActual?: unknown };
  return item.followActual === true && item.url === url && typeof item.ratio === "string" && item.ratio === (selectedRatio ?? "");
}

/** 读取对当前 URL 与所选比例生效的锁定宽高比（用于局部重画生成后保留非标准引导图外框比例）。 */
export function getRatioOverrideAspect(override: unknown, url?: string, selectedRatio?: string | null): number {
  if (!url || !override || typeof override !== "object") return 0;
  const item = override as { url?: unknown; ratio?: unknown; followActual?: unknown; aspect?: unknown };
  if (item.followActual === true || item.url !== url || item.ratio !== (selectedRatio ?? "")) return 0;
  return typeof item.aspect === "number" && Number.isFinite(item.aspect) && item.aspect > 0 && Number.isFinite(1 / item.aspect) ? item.aspect : 0;
}

/** 模型初始化或能力归一化同步调整 data.ratio 时，保持已有 followActual/aspect 比例锁的 ratio 一致，避免锁失效。 */
export function syncRatioOverride(override: unknown, previousRatio: unknown, nextRatio: unknown): RatioOverride | undefined {
  if (!override || typeof override !== "object" || typeof nextRatio !== "string") return;
  const item = override as { url?: unknown; ratio?: unknown; followActual?: unknown; aspect?: unknown };
  if (typeof item.url !== "string" || !item.url || item.ratio !== (typeof previousRatio === "string" ? previousRatio : "")) return;
  const hasAspect = typeof item.aspect === "number" && Number.isFinite(item.aspect) && item.aspect > 0 && Number.isFinite(1 / item.aspect);
  if (item.followActual !== true && !hasAspect) return;
  return {
    url: item.url,
    ratio: nextRatio,
    ...(item.followActual === true ? { followActual: true } : {}),
    ...(hasAspect ? { aspect: item.aspect as number } : {}),
  };
}

/** 生成结果写入新输出时：若当前外框正跟随替换素材/引导图实际比例，或已锁定非标准比例，则把该比例以 aspect 锁到新输出 URL（不改 data.ratio）；否则返回 undefined。 */
export function nextGenerationRatioOverride(options: {
  data: { ratio?: unknown; ratioOverride?: unknown };
  currentUrl?: string;
  currentAspect?: number;
  nextUrl: string;
}): RatioOverride | undefined {
  const { data, currentUrl, currentAspect, nextUrl } = options;
  const ratio = typeof data.ratio === "string" ? data.ratio : "";
  if (!currentUrl || !nextUrl) return;
  const followCurrent = isRatioFollowActual(data.ratioOverride, currentUrl, ratio);
  const locked = getRatioOverrideAspect(data.ratioOverride, currentUrl, ratio);
  const validCurrent = currentAspect && Number.isFinite(currentAspect) && currentAspect > 0 && Number.isFinite(1 / currentAspect) ? currentAspect : 0;
  const preserved = locked || (followCurrent ? validCurrent : 0);
  const selectedAspect = parseAspectRatio(ratio);
  if (!(preserved > 0)) return;
  // 与所选标准比例几乎一致时无需写覆盖，保持节点数据干净。
  if (selectedAspect > 0 && Math.abs(preserved - selectedAspect) / selectedAspect <= 0.001) return;
  return { url: nextUrl, ratio, aspect: preserved };
}

/** 手工缩放过的媒体节点在主动切换比例时，按实际渲染宽度做内容面积守恒换算并更新节点 style 宽高。 */
export function resizeMediaNodeForAspect(
  node: { style?: unknown; resizing?: boolean },
  previousAspect: number,
  nextAspect: number,
  minCardHeight = 100,
  titleHeight = titleBarHeight
): boolean {
  if (
    node.resizing ||
    !Number.isFinite(previousAspect) ||
    !Number.isFinite(nextAspect) ||
    previousAspect <= 0 ||
    nextAspect <= 0 ||
    !Number.isFinite(1 / previousAspect) ||
    !Number.isFinite(1 / nextAspect) ||
    Math.abs(nextAspect - previousAspect) / previousAspect <= 0.001 ||
    typeof node.style === "function"
  ) return false;
  const style = node.style && typeof node.style === "object" ? node.style as Record<string, unknown> : undefined;
  const currentWidth = Number.parseFloat(String(style?.width));
  if (!Number.isFinite(currentWidth) || currentWidth <= mediaChrome) return false;
  // 按骨架相同的最小宽度钳制旧宽度，避免极端比例下用未渲染的小宽度算面积造成大幅缩水。
  const renderedWidth = Math.max(calcMinMediaWidth(previousAspect, minCardHeight), currentWidth);
  const previousContentWidth = renderedWidth - mediaChrome;
  const area = previousContentWidth * previousContentWidth / previousAspect;
  const minWidth = calcMinMediaWidth(nextAspect, minCardHeight);
  const nextWidth = Math.max(minWidth, Math.round(Math.sqrt(area * nextAspect) + mediaChrome));
  const nextHeight = (nextWidth - mediaChrome) / nextAspect + mediaChrome + titleHeight;
  if (!Number.isFinite(nextWidth) || !Number.isFinite(nextHeight)) return false;
  const currentHeight = Number.parseFloat(String(style?.height));
  // 同时比较目标宽高，避免宽度相同但高度随比例变化时被提前跳过。
  if (nextWidth === Math.round(currentWidth) && Number.isFinite(currentHeight) && Math.abs(nextHeight - currentHeight) < 0.5) return false;
  node.style = {
    ...style,
    width: `${nextWidth}px`,
    height: `${nextHeight}px`,
  };
  return true;
}

/** 计算生成节点最终生效的宽高比：主动替换素材或重绘引导图（preferActual）时优先实际比例；其次优先已锁定的非标准引导图比例（lockedAspect）；否则优先所选比例，所选为 auto/空值/非法值时固定回退默认比例，避免生成完成后被实际媒体尺寸撑大或缩小。 */
export function resolveGenerationAspect(options: {
  selectedRatio?: string | null;
  actualAspect?: number;
  fallbackAspect?: number;
  preferSelected?: boolean;
  preferActual?: boolean;
  lockedAspect?: number;
}): number {
  const selectedAspect = parseAspectRatio(options.selectedRatio);
  const actual = options.actualAspect && Number.isFinite(options.actualAspect) && options.actualAspect > 0 && Number.isFinite(1 / options.actualAspect) ? options.actualAspect : 0;
  const fallback = options.fallbackAspect && Number.isFinite(options.fallbackAspect) && options.fallbackAspect > 0 && Number.isFinite(1 / options.fallbackAspect) ? options.fallbackAspect : 0;
  const locked = options.lockedAspect && Number.isFinite(options.lockedAspect) && options.lockedAspect > 0 && Number.isFinite(1 / options.lockedAspect) ? options.lockedAspect : 0;
  if (options.preferActual && actual > 0) return actual;
  if (locked > 0) return locked;
  if (options.preferSelected && selectedAspect > 0) return selectedAspect;
  // 生成节点未显式选择有效比例（如 "auto" 或空值）时固定回退默认比例，生成完成后不随实际媒体比例跳变。
  return selectedAspect || fallback || actual;
}
