import { getBezierPath, Position, type GraphEdge, type GraphNode } from "@vue-flow/core";
import { startTiming } from "@/lib/performanceDiagnostics";

// ACT: 只拼一次静态预览。8ms 和跨界边数量是起始预算，留给 Mac 真机按首帧和慢帧校准。
const prepareMs = 8;
const maxCrossingEdges = 64;
const maxPixels = 8_000_000;
const maxSide = 4096;
type Member = { node: GraphNode; el?: HTMLElement; startComputedX: number; startComputedY: number };
type Box = { x: number; y: number; width: number; height: number };
type Failure = "snapshotNode" | "snapshotMedia" | "snapshotPixels" | "snapshotTime" | "snapshotEdge" | "snapshotDraw";
type Context = CanvasRenderingContext2D;
type Viewport = { x: number; y: number; zoom: number };

function fail(reason: Failure): never {
  throw reason;
}

function readCard(item: Member, zoom: number, images: ReadonlyMap<string, () => HTMLImageElement | undefined>) {
  const { node, el, startComputedX: x, startComputedY: y } = item;
  const group = node.type === "canvasGroup";
  const text = node.type === "remote-textNode";
  const video = node.type === "remote-videoNode" || node.type === "remote-videoGenerationNode";
  const photo = node.type === "remote-imageNode" || node.type === "remote-imageGenerationNode";
  if (!el?.isConnected || (!group && !text && !video && !photo) || node.data?.retake || node.resizing || node.expandParent
    || el.querySelector(".loadingContent, .previewUnavailable, .previewStatus, .editing, .playerActive, .editingFrame, .retakeEditor, .labelInput, .groupLabelInput, .exportLoading, .el-alert")) fail("snapshotNode");
  const card = el.querySelector<HTMLElement>(group ? ".groupNode" : ".cardContainer > .contentCard");
  const label = el.querySelector<HTMLElement>(group ? ".groupLabel" : ".titleBar .labelText");
  if (!card || !label) fail("snapshotNode");

  // 只在建图时读布局。内容区相对节点外壳的屏幕差量除以 zoom，回到起点世界坐标。
  const origin = el.getBoundingClientRect();
  function box(element: Element): Box {
    const r = element.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) fail("snapshotNode");
    return { x: x + (r.left - origin.left) / zoom, y: y + (r.top - origin.top) / zoom, width: r.width / zoom, height: r.height / zoom };
  }
  // 视频生成卡的外壳透明，选中环和底色都在内部媒体区。
  const frame = node.type === "remote-videoGenerationNode" ? card.querySelector(".videoContent") : card;
  if (!frame) fail("snapshotNode");
  const bounds = box(frame);
  const title = box(label);
  const style = getComputedStyle(frame);
  const labelStyle = getComputedStyle(label);
  const status = card.getAttribute("aria-busy") === "true" ? card.getAttribute("aria-label") || "处理中" : "";
  const ports = [];
  for (const icon of el.querySelectorAll(".nodeHandle .handleIcon")) {
    const css = getComputedStyle(icon);
    if (css.visibility === "hidden" || css.opacity === "0") continue;
    ports.push({ ...box(icon), color: css.color, connected: !!icon.closest(".connected") });
  }
  let summary = "";
  let media;
  if (text) {
    const preview = card.querySelector(".textPreview");
    if (!preview && !card.querySelector(".textContent.empty")) fail("snapshotNode");
    summary = preview ? preview.textContent?.slice(0, 240).trim() || "" : card.querySelector(".editButton")?.textContent?.trim() || "编辑";
    if (!summary) fail("snapshotNode");
  } else if (!group) {
    const surface = card.querySelector<HTMLElement>(".imageEditor .thumbnail, .imageEditor img:not(.thumbnailSource), .posterImage, .inpaintGuide img");
    if (surface) {
      const image = surface instanceof HTMLImageElement ? surface : images.get(node.id)?.();
      if (!image?.complete || !image.naturalWidth || !image.naturalHeight) fail("snapshotMedia");
      const url = new URL(image.currentSrc || image.src, document.baseURI);
      if (url.origin === "null" || (url.origin !== location.origin && !image.crossOrigin)) fail("snapshotMedia");
      const css = getComputedStyle(surface);
      // 两种插件的背景封面均为居中 contain。未知裁剪位置不能凭猜测画到另一处。
      const fit = surface instanceof HTMLImageElement ? css.objectFit : css.backgroundSize;
      const position = surface instanceof HTMLImageElement ? css.objectPosition : css.backgroundPosition;
      if (position !== "50% 50%" || !["contain", "cover", "fill"].includes(fit)) fail("snapshotMedia");
      media = { ...box(surface), image, fit, radius: parseFloat(css.borderTopLeftRadius) || 0 };
    } else {
      const empty = card.querySelector(".imageEmpty, .videoEmpty, .emptyActions");
      if (!empty || node.data?.outputs?.[video ? "video" : "image"]?.value?.url || node.data?.inpaint?.guide) fail("snapshotMedia");
      summary = empty.getAttribute("aria-label") || empty.textContent?.trim() || "";
      if (!summary) fail("snapshotMedia");
    }
  }
  return {
    bounds, title, label: label.textContent ?? "", color: labelStyle.color, font: labelStyle.fontSize + " " + labelStyle.fontFamily,
    background: style.backgroundColor, border: frame === card ? style.borderTopColor : "transparent", radius: parseFloat(style.borderTopLeftRadius) || 0,
    focus: frame === card ? style.borderTopColor : style.getPropertyValue("--uiFocus").trim(), selected: node.selected,
    z: Number(getComputedStyle(el).zIndex) || 0, group, media, summary, ports, status, video,
  };
}

function rounded(ctx: Context, box: Box, radius: number) {
  ctx.beginPath();
  ctx.roundRect(box.x, box.y, box.width, box.height, radius);
}

function drawCard(ctx: Context, card: ReturnType<typeof readCard>) {
  const { bounds, title, media, summary } = card;
  const { x, y, width, height } = bounds;
  ctx.save();
  rounded(ctx, bounds, card.radius);
  ctx.fillStyle = card.background;
  ctx.fill();
  ctx.clip();
  if (media) {
    const { image, fit } = media;
    const sx = media.width / image.naturalWidth, sy = media.height / image.naturalHeight;
    const scale = fit === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
    const w = fit === "fill" ? media.width : image.naturalWidth * scale;
    const h = fit === "fill" ? media.height : image.naturalHeight * scale;
    ctx.save();
    rounded(ctx, media, media.radius);
    ctx.clip();
    ctx.drawImage(image, media.x + (media.width - w) / 2, media.y + (media.height - h) / 2, w, h);
    if (card.video) {
      const cx = media.x + media.width / 2, cy = media.y + media.height / 2;
      ctx.fillStyle = "rgba(0,0,0,.5)";
      ctx.beginPath();
      ctx.arc(cx, cy, 16, 0, 2 * Math.PI);
      ctx.fill();
      ctx.fillStyle = "white";
      ctx.beginPath();
      ctx.moveTo(cx - 4, cy - 7);
      ctx.lineTo(cx + 7, cy);
      ctx.lineTo(cx - 4, cy + 7);
      ctx.fill();
    }
    ctx.restore();
  }
  ctx.fillStyle = card.color;
  ctx.font = card.font;
  if (summary) {
    // 摘要逐行裁剪，长文只取首屏，不触发布局或完整排版。
    const columns = Math.max(1, Math.floor((width - 20) / 14));
    let lineY = y + 24;
    for (const line of summary.split("\n")) {
      for (let i = 0; i < line.length && lineY < y + height; i += columns, lineY += 20) {
        ctx.fillText(line.slice(i, i + columns), x + 10, lineY);
      }
    }
  }
  if (card.status) {
    ctx.fillStyle = card.background;
    ctx.fillRect(x, y + height / 2 - 14, width, 28);
    ctx.fillStyle = card.color;
    ctx.fillText(card.status, x + 10, y + height / 2 + 5);
  }
  ctx.restore();
  ctx.save();
  rounded(ctx, bounds, card.radius);
  ctx.strokeStyle = card.selected ? card.focus : card.border;
  ctx.lineWidth = card.selected ? 2 : 1;
  ctx.stroke();
  for (const port of card.ports) {
    ctx.strokeStyle = port.color;
    ctx.setLineDash(port.connected ? [] : [3, 2]);
    ctx.beginPath();
    ctx.arc(port.x + port.width / 2, port.y + port.height / 2, port.width * .4, 0, 2 * Math.PI);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.rect(title.x, title.y, title.width, title.height);
  ctx.clip();
  ctx.font = card.font;
  ctx.fillStyle = card.color;
  ctx.textBaseline = "middle";
  ctx.fillText(card.label, title.x, title.y + title.height / 2);
  ctx.restore();
}

// 复用 Vue Flow 已绘制的世界端点，包含端口边缘偏移。只读一次，不写回边数据。
function crossingPath(edge: GraphEdge, original: SVGPathElement, fromMoving: boolean) {
  const d = original.getAttribute("d")?.trim() || "";
  const straight = edge.type === "straight";
  const numbers = (value: string) => value.split(/[MLC,\s]+/).filter(Boolean).map(Number);
  const values = numbers(d);
  if (!d.startsWith("M") || !d.includes(straight ? "L" : "C")
    || values.length !== (straight ? 4 : 8) || !values.every(Number.isFinite)) fail("snapshotEdge");
  const [sx, sy] = values, [tx, ty] = values.slice(-2);
  const sourcePosition = edge.sourceNode.handleBounds.source?.find(h => !edge.sourceHandle || h.id === edge.sourceHandle)?.position ?? Position.Bottom;
  const targetPosition = edge.targetNode.handleBounds.target?.find(h => !edge.targetHandle || h.id === edge.targetHandle)?.position ?? Position.Top;
  const horizontal = (position: Position) => position === Position.Left || position === Position.Right;
  const fromHorizontal = horizontal(sourcePosition), toHorizontal = horizontal(targetPosition);
  // 未保存类型的边沿用画布的 simplebezier 默认值，仍须与实际路径逐点吻合。
  const simple = !edge.type || edge.type === "simplebezier";
  const path = (dx: number, dy: number) => {
    const sourceX = sx + (fromMoving ? dx : 0), sourceY = sy + (fromMoving ? dy : 0);
    const targetX = tx + (fromMoving ? 0 : dx), targetY = ty + (fromMoving ? 0 : dy);
    if (straight) return `M${sourceX},${sourceY} L${targetX},${targetY}`;
    if (!simple) return getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition })[0];
    // 简单贝塞尔的控制点沿各自端口方向取中点，越过固定端时仍沿用原曲线类型。
    const mx = (sourceX + targetX) / 2, my = (sourceY + targetY) / 2;
    const a = fromHorizontal ? `${mx},${sourceY}` : `${sourceX},${my}`;
    const b = toHorizontal ? `${mx},${targetY}` : `${targetX},${my}`;
    return `M${sourceX},${sourceY} C${a} ${b} ${targetX},${targetY}`;
  };
  // 忽略逗号、空格和浮点格式差异。自定义曲率或端口方向对不上时整组回退。
  const initial = numbers(path(0, 0));
  if (initial.length !== values.length || !initial.every((v, i) => Math.abs(v - values[i]) < 1e-5)) fail("snapshotEdge");
  return path;
}

// Vue Flow 每条边各有一个铺满画布的 SVG。只在接管和释放时切换原边显隐，移动中不改原树的路径。
function prepareEdges(nodes: HTMLElement, edges: GraphEdge[], moving: ReadonlyMap<string, Member>, checkTime: () => void) {
  const pane = nodes.parentElement;
  if (!pane) fail("snapshotNode");
  const ns = "http://www.w3.org/2000/svg";
  function createLayer(zIndex: string) {
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("aria-hidden", "true");
    // 按原边层级合并，裁剪到视口。长连线移出屏幕时不扩大合成层，也不裁掉负世界坐标。
    Object.assign(svg.style, {
      position: "absolute", inset: "0", width: "100%", height: "100%", overflow: "hidden", contain: "strict",
      pointerEvents: "none", transformOrigin: "0 0", willChange: "transform", zIndex,
    });
    const world = document.createElementNS(ns, "g");
    const internal = document.createElementNS(ns, "g");
    world.append(internal);
    svg.append(world);
    return { svg, world, internal };
  }
  const layers = new Map<string, ReturnType<typeof createLayer>>();
  const originals: SVGGElement[] = [];
  const crossing: { copy: SVGPathElement; path: ReturnType<typeof crossingPath> }[] = [];
  // 没有相关边的拖动不扫描整棵画布 DOM，也不创建空图层。
  const elements = new Map<string, SVGGElement>();
  for (const edge of edges) {
    checkTime();
    const from = moving.has(edge.source), to = moving.has(edge.target);
    if ((!from && !to) || edge.hidden || edge.sourceNode.hidden || edge.targetNode.hidden) continue;
    if (!elements.size) {
      for (const el of pane.querySelectorAll<SVGGElement>(".vue-flow__edges .vue-flow__edge")) {
        checkTime();
        const id = el.dataset.id || el.querySelector(".vue-flow__edge-path")?.id || el.id;
        if (id) elements.set(id, el);
      }
    }
    const el = elements.get(edge.id);
    if (!el || !el.ownerSVGElement) fail("snapshotEdge");
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const original = el.querySelector<SVGPathElement>(".vue-flow__edge-path");
    if (!original || el.hasAttribute("transform") || !["simplebezier", "default", "straight"].includes(edge.type || "default")) fail("snapshotEdge");
    if (from !== to && (crossing.length >= maxCrossingEdges || edge.label)) fail("snapshotEdge");
    const z = el.ownerSVGElement.style.zIndex;
    let layer = layers.get(z);
    if (!layer) layers.set(z, layer = createLayer(z));
    // 复制显示内容，沿用线色、选中态、箭头及组内标签。去掉命中路径和身份，避免与真实边重复。
    const group = el.cloneNode(true) as SVGGElement;
    group.removeAttribute("id");
    group.removeAttribute("data-id");
    group.removeAttribute("tabindex");
    group.querySelector(".vue-flow__edge-interaction")?.remove();
    for (const child of group.querySelectorAll("[id]")) child.removeAttribute("id");
    originals.push(el);
    if (from && to) {
      layer.internal.append(group);
    } else {
      const copy = group.querySelector<SVGPathElement>(".vue-flow__edge-path")!;
      crossing.push({ copy, path: crossingPath(edge, original, from) });
      layer.world.append(group);
    }
  }
  return {
    count: originals.length,
    attach() {
      for (const { svg } of layers.values()) nodes.before(svg);
      for (const el of originals) el.setAttribute("data-snapshot-original", "");
    },
    // 外层抵消画布变换，使裁剪框固定在屏幕上。内层还原世界坐标，只在起拖和视口平移时更新。
    setViewport({ x, y, zoom }: Viewport) {
      for (const { svg, world } of layers.values()) {
        svg.style.transform = `scale(${1 / zoom}) translate(${-x}px, ${-y}px)`;
        world.setAttribute("transform", `translate(${x} ${y}) scale(${zoom})`);
      }
    },
    move(dx: number, dy: number) {
      for (const el of originals) if (!el.isConnected) fail("snapshotEdge");
      for (const { svg, internal } of layers.values()) {
        if (!svg.isConnected) fail("snapshotEdge");
        if (internal.firstChild) internal.setAttribute("transform", `translate(${dx} ${dy})`);
      }
      for (const { copy, path } of crossing) copy.setAttribute("d", path(dx, dy));
    },
    release() {
      for (const el of originals) el.removeAttribute("data-snapshot-original");
      for (const { svg } of layers.values()) svg.remove();
    },
  };
}

export function createDragSnapshot(root: HTMLElement, moving: ReadonlyMap<string, Member>, edges: GraphEdge[], viewport: Viewport,
  images: ReadonlyMap<string, () => HTMLImageElement | undefined>, invalidate: () => void) {
  const { zoom } = viewport;
  const finish = startTiming("snapshotPrepare");
  const deadline = performance.now() + prepareMs;
  const checkTime = () => { if (performance.now() > deadline) fail("snapshotTime"); };
  const dpr = window.devicePixelRatio;
  let bitmap: HTMLCanvasElement | undefined;
  let lines: ReturnType<typeof prepareEdges> | undefined;
  let resolution: MediaQueryList | undefined;
  function release() {
    resolution?.removeEventListener?.("change", invalidate);
    lines?.release();
    lines = undefined;
    if (bitmap) {
      bitmap.removeEventListener("contextlost", invalidate);
      bitmap.remove();
      bitmap.width = bitmap.height = 0;
      bitmap = undefined;
    }
  }
  try {
    const layer = root.querySelector<HTMLElement>(".vue-flow__nodes");
    if (!layer || !moving.size) fail("snapshotNode");
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const { node, el, startComputedX: x, startComputedY: y } of moving.values()) {
      checkTime();
      if (node.hidden) continue;
      if (!el || !layer.contains(el) || !Number.isFinite(x) || !Number.isFinite(y)) fail("snapshotNode");
      const { width, height } = node.dimensions;
      if (!(width > 0 && height > 0)) fail("snapshotNode");
      left = Math.min(left, x - 24);
      right = Math.max(right, x + width + 24);
      top = Math.min(top, y - (node.type === "canvasGroup" ? 40 : 8));
      bottom = Math.max(bottom, y + height + 8);
    }
    // CSS 尺寸是世界单位。先排除稀疏选区和低清位图，再按取整后的实际像素复核，最多约 32MB 原始 RGBA。
    const w = right - left, h = bottom - top;
    const target = zoom * dpr;
    const scale = Math.min(target, maxSide / Math.max(w, h), Math.sqrt(maxPixels / (w * h)));
    const width = Math.ceil(w * scale), height = Math.ceil(h * scale);
    if (!(w > 0 && h > 0 && target > 0 && scale >= target / 2 && width > 0 && height > 0)
      || width > maxSide || height > maxSide || width * height > maxPixels) fail("snapshotPixels");

    const cards = [];
    for (const item of moving.values()) {
      checkTime();
      if (!item.node.hidden) cards.push(readCard(item, zoom, images));
    }
    cards.sort((a, b) => a.z - b.z || Number(b.group) - Number(a.group));
    lines = prepareEdges(layer, edges, moving, checkTime);
    lines.setViewport(viewport);
    checkTime();
    const canvas = bitmap = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, {
      position: "absolute", left: left + "px", top: top + "px", width: w + "px", height: h + "px",
      pointerEvents: "none", willChange: "transform", zIndex: String(cards[cards.length - 1]!.z),
    });
    const ctx = canvas.getContext("2d");
    if (!ctx) fail("snapshotDraw");
    ctx.scale(width / w, height / h);
    ctx.translate(-left, -top);
    for (const card of cards) {
      checkTime();
      drawCard(ctx, card);
    }
    if (ctx.isContextLost?.()) fail("snapshotDraw");
    checkTime();
    resolution = window.matchMedia(`(resolution: ${dpr}dppx)`);
    resolution.addEventListener("change", invalidate);
    canvas.addEventListener("contextlost", invalidate);
    lines.attach();
    // 与节点容器同级，沿用画布变换和原层级，移动时不改动节点容器内的 DOM。
    layer.after(canvas);
    checkTime();
    finish?.(cards.length);
    let lastX: number | undefined, lastY: number | undefined;
    return {
      edgeCount: lines.count,
      setViewport: lines.setViewport,
      move(dx: number, dy: number, currentZoom: number) {
        if (!canvas.isConnected || currentZoom !== zoom || window.devicePixelRatio !== dpr || ctx.isContextLost?.()) return false;
        // 网格或吸附可能让连续输入落在同一位置，跳过重复的位移和曲线写入。
        if (lastX === dx && lastY === dy) return true;
        lastX = dx;
        lastY = dy;
        // 父层已处理缩放与平移，只写同一世界差量，不再叠加视口原点。
        canvas.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        lines?.move(dx, dy);
        return true;
      },
      release,
    };
  } catch (error) {
    release();
    finish?.(moving.size, false);
    const reason = error === "snapshotTime" || error === "snapshotPixels" || error === "snapshotMedia" || error === "snapshotNode" || error === "snapshotEdge" ? error : "snapshotDraw";
    startTiming(reason)?.();
    return undefined;
  }
}
