// 独立构建的节点只通过可选回调上报固定事件名和数值，不依赖宿主，也不传入任务或文件对象。
type NodeTiming = "pollFetch" | "pollRead" | "pollApply" | "pollSave" | "thumbReady" | "measure" |
  "posterRetry" | "posterPending" | "posterFull" | "posterStop" | "videoTick" | "sizeQuery";
const key = Symbol.for("toonflow.performanceTiming");
type Finish = (count?: number, ok?: boolean, responseStart?: number, responseEnd?: number) => void;
const host = globalThis as typeof globalThis & { [key]?: (name: NodeTiming) => Finish | undefined };

export function startNodeTiming(name: NodeTiming) {
  return host[key]?.(name);
}
