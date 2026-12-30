// 仅本地桌面注册。跨插件只接收白名单名称、数值和标志，绝不保存业务对象和长任务归因。
const labels = {
  serialize: "序列化", saveWait: "等队", write: "写请求", save: "保存", history: "历史",
  pollFetch: "轮询", pollRead: "读包解析", pollApply: "状态应用", pollSave: "状态保存",
  mountSort: "挂载排序", mountBatch: "挂载", thumbReady: "图片就绪", thumbDownload: "图片下载", measure: "节点测量",
  posterRetry: "封面重试", posterPending: "封面排队", posterFull: "队列满", posterStop: "永久停止",
  videoTick: "视频计时", sizeQuery: "尺寸查询", dragFirst: "拖动首帧", dragCompose: "拖动合成", dragEnd: "收尾",
  snapshotPrepare: "建图", snapshotNode: "节点回退", snapshotMedia: "媒体回退", snapshotPixels: "像素回退",
  snapshotTime: "超时回退", snapshotEdge: "连线回退", snapshotDraw: "绘制回退", snapshotExit: "中途回退",
  automations: "自动化", survey: "匿名统计", balance: "余额刷新", longtask: "长任务",
  check: "窗口复核", adjust: "调边界", refresh: "刷边框", move: "移动", resize: "缩放窗口",
};
type Kind = keyof typeof labels;
type Span = { name: Kind; start: number; duration: number };
type Gap = { start: number; duration: number; hits: Map<Kind, number> };
type Finish = (count?: number, ok?: boolean, responseStart?: number, responseEnd?: number) => void;
export type WindowEvent = ["check" | "adjust" | "refresh" | "move" | "resize", number, number];
const key = Symbol.for("toonflow.performanceTiming");
const host = globalThis as typeof globalThis & { [key]?: (name: Kind) => Finish | undefined };
let summarize: ((events: WindowEvent[]) => string) | undefined;

// 复用已有交互采样。只有真正移动位图的帧才会进入快照分桶，回退后不会持续计入。
let snapshotFrame = false;
let sampleMove: typeof markSnapshotFrame | undefined;
export function markSnapshotFrame(time: number, first: boolean, edges: number, duration: number): void {
  snapshotFrame = true;
  sampleMove?.(time, first, edges, duration);
}

export function startTiming(name: Kind) {
  return host[key]?.(name);
}

export function performanceSummary(events: WindowEvent[] = []) {
  // 可选诊断出错不能阻断原日志导出。
  try { return summarize?.(events) ?? ""; }
  catch { return ""; }
}

export function registerPerformanceDiagnostics() {
  if (summarize) return () => {};
  const since = performance.now();
  let visibleSince = document.hidden ? Infinity : since;
  const totals = new Map<Kind, { calls: number; failed: number; max: number; peakCount: number }>();
  const slow: Span[] = [];
  const recent: Span[] = [];
  const frames: Gap[] = [];
  let slowCursor = 0, recentCursor = 0, slowFrames = 0;
  function associate(gap: Gap, item: Span) {
    if (item.start <= gap.start + gap.duration + 100 && item.start + item.duration >= gap.start - 100) {
      gap.hits.set(item.name, (gap.hits.get(item.name) ?? 0) + 1);
    }
  }
  // 同步段和异步往返均用毫秒。后者含排队、网络和其他任务，重叠只提供排查线索。
  function record(name: Kind, start: number, duration: number, count = 1, ok = true) {
    if (start < visibleSince || !Number.isFinite(duration) || duration < 0) return;
    let stat = totals.get(name);
    if (!stat) totals.set(name, stat = { calls: 0, failed: 0, max: 0, peakCount: 0 });
    stat.calls++;
    if (ok === false) stat.failed++;
    stat.max = Math.max(stat.max, duration);
    if (Number.isSafeInteger(count)) stat.peakCount = Math.max(stat.peakCount, count);
    // 快速拖动只更新计数。短事件用于关联密集回调，另留 120 个慢事件，避免被短事件挤掉。
    if (duration < 8 && name === "dragCompose") return;
    const span = { name, start, duration };
    // 补记帧结束后才兑现的异步事件和长任务。按时间倒序，越过关联范围立即停止。
    for (let i = slowFrames - 1; i >= slowFrames - frames.length; i--) {
      const gap = frames[i % 120]!;
      if (start > gap.start + gap.duration + 100) break;
      associate(gap, span);
    }
    if (duration >= 8) slow[slowCursor++ % 120] = span;
    else recent[recentCursor++ % 256] = span;
  }
  host[key] = name => {
    if (visibleSince === Infinity || typeof name !== "string" || !Object.hasOwn(labels, name)) return;
    const start = performance.now();
    return (count, ok, first, last) => {
      const end = performance.now();
      record(name, start, end - start, count, ok);
      // 只接受本次加载范围内的响应时序，下载属于就绪耗时的一部分，不能相加。
      if (name === "thumbReady" && typeof first === "number" && typeof last === "number" && first >= start && last > first && last <= end) {
        record("thumbDownload", first, last - first);
      }
    };
  };

  let observer: PerformanceObserver | undefined;
  try {
    if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
      observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) record("longtask", entry.startTime, entry.duration);
      });
      observer.observe({ type: "longtask" });
    }
  } catch {
    observer?.disconnect();
    observer = undefined;
  }

  // 按毫秒分桶，末桶为 ≥1000ms，最大值单独保留。定期取最近 61 个间隔的中位数，避免逐帧排序。
  const bins = new Float64Array(1001);
  const snapshotBins = new Float64Array(1001);
  let snapshotSamples = 0, snapshotSlow = 0;
  const intervals: number[] = [];
  let period = 1000 / 60, samples = 0, sampledMs = 0, worst = 0, over50 = 0, over100 = 0;
  let previous: number | undefined, frame: number | undefined, activeUntil = 0;
  // 保留旧分桶供同机对比。另计同一次拖动中连续两帧都在移动的间隔，排除建图、松手和停顿。
  // tick 与拖动回调在同一帧的顺序不固定，用 rAF 时间戳核对上一帧，不能把两次输入的间隔当帧耗时。
  const moveBins = new Float64Array(1001);
  let priorTick: number | undefined, latestTick: number | undefined, lastMove: number | undefined;
  let moveSamples = 0, maxMove = 0, maxEdges = 0;
  sampleMove = (time, first, edges, duration) => {
    maxEdges = Math.max(maxEdges, edges);
    if (first) { lastMove = undefined; return; }
    maxMove = Math.max(maxMove, duration);
    const before = latestTick === time ? priorTick : previous;
    if (lastMove !== undefined && lastMove === before && time > lastMove && time - lastMove < 10000) {
      moveBins[Math.min(1000, Math.round(time - lastMove))]++;
      moveSamples++;
    }
    lastMove = time;
  };
  function tick(now: number) {
    frame = undefined;
    if (visibleSince === Infinity || document.hidden) return;
    // 空闲、切后台及长时间休眠断开采样窗口，恢复首帧仅提供起点。
    if (previous !== undefined && now > previous && now - previous < 10000) {
      const gap = now - previous;
      const bin = Math.min(1000, Math.round(gap));
      bins[bin]++;
      if (snapshotFrame) {
        snapshotBins[bin]++;
        snapshotSamples++;
        if (gap > Math.max(2 * period, 32)) snapshotSlow++;
      }
      sampledMs += gap;
      worst = Math.max(worst, gap);
      if (gap >= 50) over50++;
      if (gap >= 100) over100++;
      if (gap > Math.max(2 * period, 32)) {
        // 只在慢帧发生时回看定长缓冲，保留关联计数，避免后续短事件覆盖现场。
        const entry: Gap = { start: previous, duration: gap, hits: new Map() };
        for (const item of recent) associate(entry, item);
        for (const item of slow) associate(entry, item);
        frames[slowFrames++ % 120] = entry;
      }
      intervals[samples++ % 61] = gap;
      if (samples % 20 === 0) period = [...intervals].sort((a, b) => a - b)[Math.floor(intervals.length / 2)]!;
    }
    snapshotFrame = false;
    // 超过一秒的慢帧可能正好结束采样窗口，同帧稍后执行的移动回调仍要拿到它的起点。
    priorTick = previous;
    latestTick = now;
    if (now >= activeUntil) { previous = undefined; return; }
    previous = now;
    frame = requestAnimationFrame(tick);
  }
  function activate() {
    if (visibleSince === Infinity || document.hidden || typeof requestAnimationFrame !== "function") return;
    activeUntil = performance.now() + 1000;
    frame ??= requestAnimationFrame(tick);
  }
  function pause() {
    snapshotFrame = false;
    lastMove = priorTick = latestTick = undefined;
    visibleSince = Infinity;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = previous = undefined;
  }
  function visibility() {
    pause();
    if (!document.hidden) visibleSince = performance.now();
  }
  const inputs = ["pointerdown", "pointermove", "pointerup", "wheel", "keydown", "input", "scroll"];
  for (const event of inputs) window.addEventListener(event, activate, { capture: true, passive: true });
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", visibility);

  function percentile(p: number, counts = bins, total = samples) {
    if (!total) return "-";
    let remaining = Math.ceil(total * p);
    for (let i = 0; i < counts.length; i++) if ((remaining -= counts[i]!) <= 0) return i === 1000 ? "≥1000" : i;
  }
  summarize = events => {
    const round = Math.round;
    const now = performance.now();
    const spans: Span[] = [];
    // 桌面与 WebView 各有时间原点，仅在手动导出时把窗口事件投影到当前页面的时间轴。
    for (const [name, epoch, duration] of events) {
      if (typeof name === "string" && Object.hasOwn(labels, name) && Number.isFinite(epoch) && Number.isFinite(duration)) {
        spans.push({ name, start: epoch - performance.timeOrigin, duration });
      }
    }
    const save = totals.get("save");
    const peak = (name: Kind) => totals.get(name)?.peakCount ?? 0;
    const lines = [
      `前台诊断 窗口${round(now - since)}ms 交互${round(sampledMs)}ms/${samples}帧 周期≈${period.toFixed(1)}ms 长任务${observer ? totals.get("longtask")?.calls ?? 0 : "不可用"}`,
      `帧ms p50/p95/p99/max=${percentile(.5)}/${percentile(.95)}/${percentile(.99)}/${samples ? round(worst) : "-"} 慢${slowFrames}(${sampledMs ? (slowFrames * 60000 / sampledMs).toFixed(1) : "-"}/分) ≥50/100=${over50}/${over100}`,
      `拖动最多${Math.max(peak("dragFirst"), peak("dragCompose"), peak("dragEnd"))}节点 封面重试${totals.get("posterRetry")?.calls ?? 0} 保存成功/完成=${save ? save.calls - save.failed : 0}/${save?.calls ?? 0}`,
    ];
    // 单列接管与中途退出，不能把回退到真实节点的样本计为快照完成。只记录枚举和计数。
    const snapshot = totals.get("snapshotPrepare");
    if (snapshot) {
      const count = (name: Kind) => totals.get(name)?.calls ?? 0;
      lines.push(`快照接管/尝试=${snapshot.calls - snapshot.failed}/${snapshot.calls} 建图最长${round(snapshot.max)}ms 回退 节点${count("snapshotNode")} 媒体${count("snapshotMedia")} 像素${count("snapshotPixels")} 超时${count("snapshotTime")} 边${count("snapshotEdge")} 绘制${count("snapshotDraw")} 中途${count("snapshotExit")}`);
      const quantile = (p: number) => percentile(p, snapshotBins, snapshotSamples);
      const max = (name: Kind) => round(totals.get(name)?.max ?? 0);
      lines.push(`快照帧${snapshotSamples} p95/p99=${quantile(.95)}/${quantile(.99)}ms 慢${snapshotSlow} 拖动首帧/收尾最长${max("dragFirst")}/${max("dragEnd")}ms`);
      lines.push(`连续移动${moveSamples}帧 p95/p99=${percentile(.95, moveBins, moveSamples)}/${percentile(.99, moveBins, moveSamples)}ms 同步最长${round(maxMove)}ms 动态边最多${maxEdges}条 历史/序列化最长${max("history")}/${max("serialize")}ms`);
    }
    // 对最近 120 个慢帧中最慢的 3 个补充窗口关联，重复导出不改动原计数。
    const ordered = [...frames].sort((a, b) => b.duration - a.duration);
    for (const original of ordered.slice(0, 3)) {
      const gap = { ...original, hits: new Map(original.hits) };
      for (const item of spans) associate(gap, item);
      const near = [...gap.hits].map(([name, n]) => labels[name] + (n > 1 ? "×" + n : "")).join(",");
      lines.push(`慢帧-${round(now - gap.start)}ms/${round(gap.duration)}ms ±100ms ${near || "无记录"}`);
    }
    const top = [...slow].sort((a, b) => b.duration - a.duration).slice(0, 3);
    if (top.length) lines.push("慢事件(距今/耗时ms) " + top.map(s => `${labels[s.name]} ${round(now - s.start)}/${round(s.duration)}`).join(" "));
    if (totals.size) lines.push("次数/最大ms（异步含等待，重叠不代表阻塞）");
    const stats = [...totals].filter(([name]) => !name.startsWith("snapshot")).map(([name, s]) => `${labels[name]}${s.calls}/${round(s.max)}`);
    for (let i = 0; i < stats.length; i += 4) lines.push(stats.slice(i, i + 4).join(" "));
    const text = lines.join("\n");
    return text.length <= 800 ? text : text.slice(0, 790) + "…摘要已截断";
  };
  return () => {
    pause();
    observer?.disconnect();
    for (const event of inputs) window.removeEventListener(event, activate, true);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", pause);
    window.removeEventListener("pageshow", visibility);
    delete host[key];
    sampleMove = undefined;
    summarize = undefined;
  };
}
