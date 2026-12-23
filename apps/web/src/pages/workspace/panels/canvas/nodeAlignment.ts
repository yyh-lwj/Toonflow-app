import { shallowRef } from "vue";
import type { GraphNode, useVueFlow } from "@vue-flow/core";
import { getSelectionTree } from "./selectionNodes";

type Rect = { left: number; right: number; top: number; bottom: number; midX: number; midY: number };
type Axis = 0 | 1; // 0 = x, 1 = y
type Neighbors = {
  prev: Rect | undefined;
  prevPrev: Rect | undefined;
  next: Rect | undefined;
  nextNext: Rect | undefined;
};
// anchor: 0 起边、1 中线、2 止边、-1 间距吸附。
type SnapResult = { found: boolean; offset: number; anchor: number };

// 吸附距离与间距标记端点长度按屏幕像素计。
const snapDistance = 6;
const tickSize = 4;
const tolerance = 0.5;

function axisStart(rect: Rect, axis: Axis) { return axis === 0 ? rect.left : rect.top; }
function axisEnd(rect: Rect, axis: Axis) { return axis === 0 ? rect.right : rect.bottom; }
function axisMid(rect: Rect, axis: Axis) { return axis === 0 ? rect.midX : rect.midY; }
function crossStartOf(rect: Rect, axis: Axis) { return axis === 0 ? rect.top : rect.left; }
function crossEndOf(rect: Rect, axis: Axis) { return axis === 0 ? rect.bottom : rect.right; }

// 同一行（列）与选区交叠的节点里，就地写入选区前后最近的节点及其外侧相邻节点，避免每帧分配数组或对象。
function fillNeighbors(
  axis: Axis,
  boxStart: number,
  boxEnd: number,
  crossStart: number,
  crossEnd: number,
  targets: Rect[],
  distance: number,
  out: Neighbors,
) {
  let prev: Rect | undefined;
  let prevEnd = -Infinity;
  let next: Rect | undefined;
  let nextStart = Infinity;
  const prevLimit = boxStart + distance;
  const nextLimit = boxEnd - distance;
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!;
    if (crossStartOf(target, axis) >= crossEnd || crossEndOf(target, axis) <= crossStart) continue;
    const end = axisEnd(target, axis);
    const start = axisStart(target, axis);
    if (end <= prevLimit && (!prev || end > prevEnd)) { prev = target; prevEnd = end; }
    if (start >= nextLimit && (!next || start < nextStart)) { next = target; nextStart = start; }
  }
  let prevPrev: Rect | undefined;
  let prevPrevEnd = -Infinity;
  let nextNext: Rect | undefined;
  let nextNextStart = Infinity;
  const prevStart = prev ? axisStart(prev, axis) : -Infinity;
  const nextEnd = next ? axisEnd(next, axis) : Infinity;
  if (prev || next) {
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      if (crossStartOf(target, axis) >= crossEnd || crossEndOf(target, axis) <= crossStart) continue;
      if (prev) {
        const end = axisEnd(target, axis);
        if (end <= prevStart && (!prevPrev || end > prevPrevEnd)) { prevPrev = target; prevPrevEnd = end; }
      }
      if (next) {
        const start = axisStart(target, axis);
        if (start >= nextEnd && (!nextNext || start < nextNextStart)) { nextNext = target; nextNextStart = start; }
      }
    }
  }
  out.prev = prev;
  out.prevPrev = prevPrev;
  out.next = next;
  out.nextNext = nextNext;
}

// 边与中线任意两两对齐，或让前后间距相等、延续相邻两节点的间距，取最近的一处。
// 距离相同时先对齐后间距，对齐里先边后中线，同尺寸节点并排时只取边线。全程零分配。
function findAxisSnap(
  axis: Axis,
  boxStart: number,
  boxMid: number,
  boxEnd: number,
  crossStart: number,
  crossEnd: number,
  targets: Rect[],
  distance: number,
  neighbors: Neighbors,
  out: SnapResult,
) {
  let nearest = Infinity;
  let abs0 = Infinity, offset0 = 0, anchor0 = 0;
  let abs1 = Infinity, offset1 = 0;
  let abs2 = Infinity, offset2 = 0;

  function consider(offset: number, anchor: number) {
    const abs = Math.abs(offset);
    if (abs > distance) return;
    if (abs < nearest) nearest = abs;
    if (anchor === -1) {
      if (abs < abs2) { abs2 = abs; offset2 = offset; }
    } else if (anchor === 1) {
      if (abs < abs1) { abs1 = abs; offset1 = offset; }
    } else if (abs < abs0) {
      abs0 = abs; offset0 = offset; anchor0 = anchor;
    }
  }

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!;
    const toStart = axisStart(target, axis);
    const toMid = axisMid(target, axis);
    const toEnd = axisEnd(target, axis);
    consider(toStart - boxStart, 0);
    consider(toStart - boxMid, 1);
    consider(toStart - boxEnd, 2);
    consider(toMid - boxStart, 0);
    consider(toMid - boxMid, 1);
    consider(toMid - boxEnd, 2);
    consider(toEnd - boxStart, 0);
    consider(toEnd - boxMid, 1);
    consider(toEnd - boxEnd, 2);
  }

  fillNeighbors(axis, boxStart, boxEnd, crossStart, crossEnd, targets, distance, neighbors);
  const { prev, prevPrev, next, nextNext } = neighbors;
  const size = boxEnd - boxStart;
  if (prev && next) {
    const prevEnd = axisEnd(prev, axis);
    const nextStart = axisStart(next, axis);
    if (nextStart - prevEnd > size) consider((prevEnd + nextStart - size) / 2 - boxStart, -1);
  }
  if (prev && prevPrev) {
    const prevStart = axisStart(prev, axis);
    const prevPrevEnd = axisEnd(prevPrev, axis);
    if (prevStart > prevPrevEnd) consider(axisEnd(prev, axis) + prevStart - prevPrevEnd - boxStart, -1);
  }
  if (next && nextNext) {
    const nextEnd = axisEnd(next, axis);
    const nextNextStart = axisStart(nextNext, axis);
    if (nextNextStart > nextEnd) consider(axisStart(next, axis) - (nextNextStart - nextEnd) - size - boxStart, -1);
  }

  if (nearest === Infinity) {
    out.found = false;
    out.offset = 0;
    out.anchor = -1;
    return;
  }
  out.found = true;
  // 不同锚点算出的偏移有浮点误差，相差 0.01 以内视为同一距离。
  if (abs0 - nearest < 0.01) { out.offset = offset0; out.anchor = anchor0; return; }
  if (abs1 - nearest < 0.01) { out.offset = offset1; out.anchor = 1; return; }
  out.offset = offset2;
  out.anchor = -1;
}

function appendLine(axis: Axis, along1: number, along2: number, across1: number, across2: number, zoom: number, viewX: number, viewY: number, spacing: boolean) {
  const x1 = (axis === 0 ? along1 : across1) * zoom + viewX;
  const x2 = (axis === 0 ? along2 : across2) * zoom + viewX;
  const y1 = (axis === 0 ? across1 : along1) * zoom + viewY;
  const y2 = (axis === 0 ? across2 : along2) * zoom + viewY;
  let path = `M${x1} ${y1}L${x2} ${y2}`;
  if (!spacing) return path;
  if (axis === 0) {
    path += `M${x1} ${y1 - tickSize}L${x1} ${y1 + tickSize}M${x2} ${y2 - tickSize}L${x2} ${y2 + tickSize}`;
  } else {
    path += `M${x1 - tickSize} ${y1}L${x1 + tickSize} ${y1}M${x2 - tickSize} ${y2}L${x2 + tickSize} ${y2}`;
  }
  return path;
}

export function useNodeAlignment(flow: ReturnType<typeof useVueFlow>) {
  const paths = shallowRef<{ alignment: string; spacing: string }>({ alignment: "", spacing: "" });
  const deltaOut = { dx: 0, dy: 0 };
  const neighbors: Neighbors = { prev: undefined, prevPrev: undefined, next: undefined, nextNext: undefined };
  const snapX: SnapResult = { found: false, offset: 0, anchor: -1 };
  const snapY: SnapResult = { found: false, offset: 0, anchor: -1 };
  const boxRect: Rect = { left: 0, right: 0, top: 0, bottom: 0, midX: 0, midY: 0 };
  const originBox: Rect = { left: 0, right: 0, top: 0, bottom: 0, midX: 0, midY: 0 };
  const origins: Rect[] = [];
  const targets: Rect[] = [];
  const visible: Rect[] = [];
  // 最多 4 段间距标记，用固定槽位去重，避免每帧分配 Map。
  const gapFrom: (Rect | undefined)[] = [undefined, undefined, undefined, undefined];
  const gapTo: (Rect | undefined)[] = [undefined, undefined, undefined, undefined];

  // 拖动中的节点 computedPosition 要到渲染后才更新，按 position 与父节点位置换算。
  function fillRect(node: GraphNode, out: Rect) {
    const parent = node.parentNode ? flow.findNode(node.parentNode) : undefined;
    const left = node.position.x + (parent?.computedPosition.x ?? 0);
    const top = node.position.y + (parent?.computedPosition.y ?? 0);
    const right = left + node.dimensions.width;
    const bottom = top + node.dimensions.height;
    out.left = left;
    out.right = right;
    out.top = top;
    out.bottom = bottom;
    out.midX = (left + right) / 2;
    out.midY = (top + bottom) / 2;
  }

  function createRect(node: GraphNode): Rect {
    const rect: Rect = { left: 0, right: 0, top: 0, bottom: 0, midX: 0, midY: 0 };
    fillRect(node, rect);
    return rect;
  }

  function buildAxisGuides(
    axis: Axis,
    boxStart: number,
    boxMid: number,
    boxEnd: number,
    crossStart: number,
    crossEnd: number,
    snap: SnapResult,
    zoom: number,
    viewX: number,
    viewY: number,
    out: { alignment: string; spacing: string },
  ) {
    if (!snap.found) return;
    if (snap.anchor !== -1) {
      const value = snap.anchor === 0 ? boxStart : snap.anchor === 1 ? boxMid : boxEnd;
      let minCross = crossStart;
      let maxCross = crossEnd;
      for (let i = 0; i < visible.length; i++) {
        const target = visible[i]!;
        if (Math.abs(axisStart(target, axis) - value) <= tolerance
          || Math.abs(axisMid(target, axis) - value) <= tolerance
          || Math.abs(axisEnd(target, axis) - value) <= tolerance) {
          const cs = crossStartOf(target, axis);
          const ce = crossEndOf(target, axis);
          if (cs < minCross) minCross = cs;
          if (ce > maxCross) maxCross = ce;
        }
      }
      out.alignment += appendLine(axis, value, value, minCross, maxCross, zoom, viewX, viewY, false);
      return;
    }
    fillNeighbors(axis, boxStart, boxEnd, crossStart, crossEnd, visible, tolerance, neighbors);
    const { prev, prevPrev, next, nextNext } = neighbors;
    const gapBefore = prev ? boxStart - axisEnd(prev, axis) : 0;
    const gapAfter = next ? axisStart(next, axis) - boxEnd : 0;
    boxRect.left = axis === 0 ? boxStart : crossStart;
    boxRect.right = axis === 0 ? boxEnd : crossEnd;
    boxRect.top = axis === 0 ? crossStart : boxStart;
    boxRect.bottom = axis === 0 ? crossEnd : boxEnd;
    boxRect.midX = (boxRect.left + boxRect.right) / 2;
    boxRect.midY = (boxRect.top + boxRect.bottom) / 2;
    let gapCount = 0;
    function pushGap(from: Rect, to: Rect) {
      for (let i = 0; i < gapCount; i++) {
        if (gapFrom[i] === from) { gapTo[i] = to; return; }
      }
      gapFrom[gapCount] = from;
      gapTo[gapCount] = to;
      gapCount++;
    }
    if (prev && next && gapBefore > tolerance && Math.abs(gapBefore - gapAfter) <= tolerance) {
      pushGap(prev, boxRect);
      pushGap(boxRect, next);
    }
    if (prev && prevPrev && gapBefore > tolerance && Math.abs(gapBefore - (axisStart(prev, axis) - axisEnd(prevPrev, axis))) <= tolerance) {
      pushGap(prevPrev, prev);
      pushGap(prev, boxRect);
    }
    if (next && nextNext && gapAfter > tolerance && Math.abs(gapAfter - (axisStart(nextNext, axis) - axisEnd(next, axis))) <= tolerance) {
      pushGap(boxRect, next);
      pushGap(next, nextNext);
    }
    for (let i = 0; i < gapCount; i++) {
      const from = gapFrom[i]!;
      const to = gapTo[i]!;
      const cs = Math.max(crossStartOf(from, axis), crossStartOf(to, axis));
      const ce = Math.min(crossEndOf(from, axis), crossEndOf(to, axis));
      const cross = (cs + ce) / 2;
      out.spacing += appendLine(axis, axisEnd(from, axis), axisStart(to, axis), cross, cross, zoom, viewX, viewY, true);
      gapFrom[i] = undefined;
      gapTo[i] = undefined;
    }
  }

  const guideAcc = { alignment: "", spacing: "" };

  function computeSnap(left: number, right: number, top: number, bottom: number, copying: boolean) {
    const { x, y, zoom } = flow.viewport.value;
    const { width, height } = flow.dimensions.value;
    const viewLeft = -x / zoom;
    const viewTop = -y / zoom;
    const viewRight = (width - x) / zoom;
    const viewBottom = (height - y) / zoom;
    // ACT: 每次移动线性扫描缓存的矩形，复用 visible 缓冲避免每帧分配；节点上千时再按坐标建索引。
    visible.length = 0;
    for (let i = 0; i < targets.length; i++) {
      const rect = targets[i]!;
      if (rect.right > viewLeft && rect.left < viewRight && rect.bottom > viewTop && rect.top < viewBottom) visible.push(rect);
    }
    if (copying) {
      for (let i = 0; i < origins.length; i++) {
        const rect = origins[i]!;
        if (rect.right > viewLeft && rect.left < viewRight && rect.bottom > viewTop && rect.top < viewBottom) visible.push(rect);
      }
    }
    const distance = snapDistance / zoom;
    findAxisSnap(0, left, (left + right) / 2, right, top, bottom, visible, distance, neighbors, snapX);
    findAxisSnap(1, top, (top + bottom) / 2, bottom, left, right, visible, distance, neighbors, snapY);
    const dx = snapX.found ? snapX.offset : 0;
    const dy = snapY.found ? snapY.offset : 0;
    deltaOut.dx = dx;
    deltaOut.dy = dy;
    const movedLeft = left + dx;
    const movedRight = right + dx;
    const movedTop = top + dy;
    const movedBottom = bottom + dy;
    guideAcc.alignment = "";
    guideAcc.spacing = "";
    buildAxisGuides(0, movedLeft, (movedLeft + movedRight) / 2, movedRight, movedTop, movedBottom, snapX, zoom, x, y, guideAcc);
    buildAxisGuides(1, movedTop, (movedTop + movedBottom) / 2, movedBottom, movedLeft, movedRight, snapY, zoom, x, y, guideAcc);
    if (guideAcc.alignment !== paths.value.alignment || guideAcc.spacing !== paths.value.spacing) {
      paths.value = { alignment: guideAcc.alignment, spacing: guideAcc.spacing };
    }
    return deltaOut;
  }

  // ACT: 拖动期间其余节点不动，开始时取一次目标矩形与选区起点包围盒，每帧只按视口筛选并零分配计算吸附。
  function start(dragged: GraphNode[]) {
    const nodes = flow.getNodes.value;
    // 拖动的节点连同子节点一起排除；拖动复制的副本在此之后才加入，不会成为目标。
    const moving = new Set(getSelectionTree([...dragged, ...nodes.filter(node => node.dragging)], nodes));
    targets.length = 0;
    origins.length = 0;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (!moving.has(node) && !node.hidden && node.dimensions.width && node.dimensions.height) targets.push(createRect(node));
    }
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let i = 0; i < dragged.length; i++) {
      const rect = createRect(dragged[i]!);
      origins.push(rect);
      if (rect.left < left) left = rect.left;
      if (rect.right > right) right = rect.right;
      if (rect.top < top) top = rect.top;
      if (rect.bottom > bottom) bottom = rect.bottom;
    }
    originBox.left = left;
    originBox.right = right;
    originBox.top = top;
    originBox.bottom = bottom;
    originBox.midX = (left + right) / 2;
    originBox.midY = (top + bottom) / 2;
    if (paths.value.alignment || paths.value.spacing) paths.value = { alignment: "", spacing: "" };
  }

  // 旁路拖拽路径：直接按起点包围盒 + 位移量计算吸附偏移，不读取或修改响应式 node.position。
  function snapDelta(deltaX: number, deltaY: number, copying: boolean) {
    if (!origins.length) {
      deltaOut.dx = 0;
      deltaOut.dy = 0;
      return deltaOut;
    }
    return computeSnap(originBox.left + deltaX, originBox.right + deltaX, originBox.top + deltaY, originBox.bottom + deltaY, copying);
  }

  // 同步回退路径（拖动复制 / expandParent）：就地计算包围盒并写入吸附后的 node.position。
  function snap(dragged: GraphNode[], copying: boolean) {
    if (!dragged.length) return;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let i = 0; i < dragged.length; i++) {
      fillRect(dragged[i]!, boxRect);
      if (boxRect.left < left) left = boxRect.left;
      if (boxRect.right > right) right = boxRect.right;
      if (boxRect.top < top) top = boxRect.top;
      if (boxRect.bottom > bottom) bottom = boxRect.bottom;
    }
    const offset = computeSnap(left, right, top, bottom, copying);
    if (offset.dx || offset.dy) {
      for (let i = 0; i < dragged.length; i++) {
        const node = dragged[i]!;
        node.position = { x: node.position.x + offset.dx, y: node.position.y + offset.dy };
      }
    }
  }

  function stop() {
    origins.length = 0;
    targets.length = 0;
    visible.length = 0;
    if (paths.value.alignment || paths.value.spacing) paths.value = { alignment: "", spacing: "" };
  }

  return { paths, start, snapDelta, snap, stop };
}
