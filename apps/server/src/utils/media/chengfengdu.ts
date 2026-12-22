// 乘风渡AI 模型目录转换：把 capabilities 结构转成宿主期望的 modelInfo 结构。

// ACT: 乘风渡AI 目录把能力放在 capabilities 下，与宿主期望的 modelInfo 结构不同；
// 供应商未声明 transformModels（或转换后仍是目录结构）时由宿主按同一套规则兜底转换。
export function isChengfengduCatalog(payload: unknown): payload is { data: Record<string, unknown>[] } {
  if (!payload || typeof payload !== "object") return false;
  const data = (payload as { data?: unknown }).data;
  return Array.isArray(data) && data.some(item => !!item && typeof item === "object"
    && typeof (item as Record<string, unknown>).modality === "string"
    && !!(item as Record<string, unknown>).capabilities
    && typeof (item as Record<string, unknown>).capabilities === "object");
}

export function convertChengfengduCatalog(payload: { data: Record<string, unknown>[] }, onlySd: boolean) {
  const cleanStrings = (value: unknown) => [...new Set((Array.isArray(value) ? value : [])
    .filter((item): item is string => typeof item === "string" && !!item.trim()).map(item => item.trim()))];
  const models: { id: string; label: string; type: "video"; modelInfo: { mode: unknown[]; durationResolutionMap: unknown[] } }[] = [];
  const seenIds = new Set<string>();
  for (const item of payload.data) {
    if (item.modality !== "video") continue;
    if (onlySd && ![item.series, item.id, item.display_name]
      .some(value => typeof value === "string" && /seedance|sd/i.test(value))) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const capabilities = (item.capabilities ?? {}) as Record<string, unknown>;
    const maxImages = Math.max(0, Math.floor(Number(capabilities.max_images) || 0));
    const mode = maxImages === 0 ? ["text"] : maxImages === 1 ? ["text", "singleImage"]
      : ["text", "singleImage", [`imageReference:${maxImages}`]];
    const duration = (capabilities.duration ?? {}) as Record<string, unknown>;
    let baseDuration = [...new Set((Array.isArray(duration.options) ? duration.options : [])
      .filter((value): value is number => Number.isInteger(value) && value > 0))].sort((a, b) => a - b);
    if (!baseDuration.length && Number.isInteger(duration.min) && Number.isInteger(duration.max)
      && (duration.min as number) > 0 && (duration.max as number) >= (duration.min as number)) {
      baseDuration = Array.from({ length: (duration.max as number) - (duration.min as number) + 1 },
        (_, index) => (duration.min as number) + index);
    }
    const ratios = cleanStrings(capabilities.ratios);
    const rangeByResolution = new Map(Object.entries(
      (capabilities.duration_by_resolution ?? {}) as Record<string, { min?: unknown; max?: unknown }>)
      .filter(([, range]) => Number.isInteger(range?.min) && Number.isInteger(range?.max))
      .map(([key, range]) => [key.trim().toLowerCase(), range as { min: number; max: number }]));
    const groups = new Map<string, { duration: number[]; resolution: string[] }>();
    for (const resolution of cleanStrings(capabilities.resolutions)) {
      const range = rangeByResolution.get(resolution.toLowerCase());
      const filtered = range ? baseDuration.filter(value => value >= range.min && value <= range.max) : baseDuration;
      const durations = filtered.length ? filtered
        : range ? Array.from({ length: range.max - range.min + 1 }, (_, index) => range.min + index) : baseDuration;
      const key = durations.join(",");
      if (!groups.has(key)) groups.set(key, { duration: durations, resolution: [] });
      groups.get(key)!.resolution.push(resolution);
    }
    if (!groups.size && baseDuration.length) groups.set(baseDuration.join(","), { duration: baseDuration, resolution: [] });
    models.push({
      id,
      label: (typeof item.display_name === "string" && item.display_name.trim()) || id,
      type: "video",
      modelInfo: {
        mode,
        durationResolutionMap: [...groups.values()].filter(row => row.duration.length)
          .map(row => ({ ...row, ...(ratios.length ? { ratio: ratios } : {}) })),
      },
    });
  }
  const labelCounts = new Map<string, number>();
  for (const model of models) labelCounts.set(model.label, (labelCounts.get(model.label) ?? 0) + 1);
  for (const model of models) if ((labelCounts.get(model.label) ?? 0) > 1) model.label = `${model.label} (${model.id})`;
  return { data: models };
}

// pricing_rule.map 的键大小写可能与分辨率不一致（如 480p 与 480P），查价时先精确匹配、再忽略大小写匹配。
export function lookupPricingRule<T = unknown>(pricingMap: Record<string, T> | undefined | null, key: string): T | undefined {
  if (!pricingMap || typeof pricingMap !== "object") return undefined;
  if (Object.hasOwn(pricingMap, key)) return pricingMap[key];
  const target = key.trim().toLowerCase();
  if (!target) return undefined;
  for (const [entryKey, value] of Object.entries(pricingMap)) {
    if (entryKey.trim().toLowerCase() === target) return value;
  }
  return undefined;
}
