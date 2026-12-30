import { startTiming } from "@/lib/performanceDiagnostics";
import { computed, nextTick, onScopeDispose, ref, shallowRef, toRaw, watch } from "vue";
import { debounce, isEqual } from "lodash-es";
import { useVueFlow, type Node, type Edge } from "@vue-flow/core";
import { defaultImageRatio, defaultVideoRatio } from "@toonflow/nodes-scaffold/runtime";
import { savedMediaSize } from "@toonflow/node-shared/mediaThumbnail";
import { useNodeEvent } from "@toonflow/nodes-scaffold/nodeEvent";

type CanvasSnapshot = { nodes: Node[]; edges: Edge[]; key: string };

export function useCanvasHistory(flow: ReturnType<typeof useVueFlow>, isPersistent: (element: Node | Edge) => boolean, binding: () => string) {
  const snapshots = shallowRef<CanvasSnapshot[]>([]);
  const cursor = ref(-1);
  const applying = ref(false);
  const grouping = ref(0);
  const nodeReferences = new Map<string, Node>();
  const edgeReferences = new Map<string, Edge>();
  // 仅在内存记录 followActual 覆盖所对应媒体的真实比例，避免污染快照键；跨 URL 撤销时据此锁住原外框比例。
  const overrideAspects = new Map<string, number>();
  const nodeRuntimeFields = new Set(["data", "computedPosition", "handleBounds", "selected", "dimensions", "isParent", "resizing", "dragging", "events", "initialized"]);
  const edgeRuntimeFields = new Set(["data", "selected", "sourceNode", "targetNode", "sourceX", "sourceY", "targetX", "targetY", "events", "initialized"]);
  let revision = 0;
  let dragging = false;
  let dirty = true;
  const remoteNodes = new Map<string, Node | null>();
  const remoteEdges = new Map<string, Edge | null>();
  const canUndo = computed(() => !!binding() && !applying.value && !grouping.value && cursor.value > 0);
  const canRedo = computed(() => !!binding() && !applying.value && !grouping.value && cursor.value < snapshots.value.length - 1);
  // 读原始对象再序列化，逐字段经响应式代理复制在拖动开始、结束时要多花数毫秒；结果只用于生成快照，不需要建立依赖。
  // 逐个键复制，不为每个节点先建一份键值对数组：几千个节点时每次提交能省一半。
  const fields = (element: object, runtimeFields: Set<string>) => {
    const source = toRaw(element) as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key in source) if (!runtimeFields.has(key)) result[key] = source[key];
    return result;
  };
  // ACT: 复制结构以及参与历史恢复的字段（名称、模型联动参数、自定义配置 other、视频模式 mode、比例与比例覆盖标记）；删除后恢复其余内容由节点、连线引用保留。
  const historyDataKeys = ["label", "model", "size", "duration", "resolution", "ratio", "ratioOverride", "generateAudio", "mode", "other"] as const;
  const defaultRatios: Record<string, string> = {
    "remote-imageGenerationNode": defaultImageRatio,
    "remote-videoGenerationNode": defaultVideoRatio,
  };
  const currentMediaUrl = (data: Record<string, unknown> | undefined) => {
    const outputs = data?.outputs as { image?: { dataType?: string; value?: { url?: unknown } }; video?: { dataType?: string; value?: { url?: unknown } } } | undefined;
    if (outputs?.image?.dataType === "IMAGE" && typeof outputs.image.value?.url === "string") return outputs.image.value.url;
    if (outputs?.video?.dataType === "VIDEO" && typeof outputs.video.value?.url === "string") return outputs.video.value.url;
    const guide = (data?.inpaint as { guide?: unknown } | undefined)?.guide;
    return typeof guide === "string" ? guide : undefined;
  };
  const nodeDataEntry = (data: Node["data"]) => {
    const source = data ? toRaw(data) as Record<string, unknown> : undefined;
    const entry: Record<string, unknown> = { label: source?.label };
    for (const key of historyDataKeys) {
      if (key === "label") continue;
      if (source && Object.hasOwn(source, key)) entry[key] = source[key];
    }
    const override = entry.ratioOverride as { url?: unknown; followActual?: unknown } | undefined;
    if (override && typeof override === "object" && override.followActual === true && typeof override.url === "string") {
      const saved = savedMediaSize(source, override.url);
      if (saved) overrideAspects.set(override.url, saved.width / saved.height);
    }
    return entry;
  };
  const applyNodeData = (target: Record<string, unknown>, savedData: Record<string, unknown> | undefined, nodeType?: string) => {
    for (const key of historyDataKeys) {
      if (key === "ratio") {
        if (savedData && Object.hasOwn(savedData, key) && savedData[key] !== undefined && savedData[key] !== null) {
          const value = savedData[key];
          if (JSON.stringify(toRaw(target[key])) !== JSON.stringify(value)) target[key] = value;
        } else if (nodeType && Object.hasOwn(defaultRatios, nodeType)) {
          const fallback = defaultRatios[nodeType]!;
          if (target[key] !== fallback) target[key] = fallback;
        } else if (Object.hasOwn(target, key)) {
          delete target[key];
        }
        continue;
      }
      if (key === "ratioOverride") {
        const savedOverride = savedData && Object.hasOwn(savedData, key) ? savedData[key] : undefined;
        if (!savedOverride || typeof savedOverride !== "object") {
          if (Object.hasOwn(target, key)) delete target[key];
          continue;
        }
        const item = savedOverride as { url?: unknown; ratio?: unknown; followActual?: unknown; aspect?: unknown };
        const liveUrl = currentMediaUrl(target);
        const savedRatio = typeof item.ratio === "string" ? item.ratio : "";
        if (!liveUrl || typeof item.url !== "string") {
          if (Object.hasOwn(target, key)) delete target[key];
          continue;
        }
        if (item.url === liveUrl) {
          if (JSON.stringify(toRaw(target[key])) !== JSON.stringify(savedOverride)) target[key] = savedOverride;
          continue;
        }
        // 历史快照不保存 outputs，跨媒体 URL 恢复时按当前输出重绑，不把旧 followActual 误挂到新生成结果上。
        const locked = typeof item.aspect === "number" && Number.isFinite(item.aspect) && item.aspect > 0 && Number.isFinite(1 / item.aspect) ? item.aspect : 0;
        const cached = !locked && item.followActual === true ? (overrideAspects.get(item.url) ?? 0) : 0;
        const preserved = locked || cached;
        if (preserved > 0) {
          const rebound = { url: liveUrl, ratio: savedRatio, aspect: preserved };
          if (JSON.stringify(toRaw(target[key])) !== JSON.stringify(rebound)) target[key] = rebound;
        } else if (item.followActual === true) {
          if (Object.hasOwn(target, key)) delete target[key];
        } else {
          const rebound = { url: liveUrl, ratio: savedRatio };
          if (JSON.stringify(toRaw(target[key])) !== JSON.stringify(rebound)) target[key] = rebound;
        }
        continue;
      }
      if (key === "other") {
        if (savedData && Object.hasOwn(savedData, key)) {
          const value = savedData[key];
          if (JSON.stringify(toRaw(target[key])) !== JSON.stringify(value)) target[key] = value;
        } else if (Object.hasOwn(target, key) && nodeType && Object.hasOwn(defaultRatios, nodeType)) {
          target[key] = {};
        }
        continue;
      }
      if (savedData && Object.hasOwn(savedData, key)) {
        const value = savedData[key];
        if (JSON.stringify(toRaw(target[key])) !== JSON.stringify(value)) target[key] = value;
      } else if ((key === "label" || key === "duration" || key === "mode") && Object.hasOwn(target, key)) {
        delete target[key];
      }
    }
  };
  const nodeEntry = (node: Node) => ({ ...fields(node, nodeRuntimeFields), data: nodeDataEntry(node.data) });
  const edgeEntry = (edge: Edge) => fields(edge, edgeRuntimeFields);

  function captureKey() {
    const nodes = flow.getNodes.value.filter(isPersistent);
    const edges = flow.getEdges.value.filter(isPersistent);
    nodes.forEach(node => nodeReferences.set(node.id, node));
    edges.forEach(edge => edgeReferences.set(edge.id, edge));
    return JSON.stringify({ nodes: nodes.map(nodeEntry), edges: edges.map(edgeEntry) });
  }

  // 只比较是否变化时用 captureKey，不解析出快照副本。
  const capture = (key = captureKey()): CanvasSnapshot => ({ ...JSON.parse(key), key });

  /** 延迟挂载节点补齐默认字段后，仅回填各历史快照中原本缺失的联动键，不覆盖位置、已有改动或缺失的 ratioOverride。 */
  function syncBaseline(ids: string[]) {
    if (!binding() || !ids.length || !snapshots.value.length) return;
    const entries = new Map<string, Record<string, unknown>>();
    for (const id of ids) {
      const node = flow.findNode(id);
      if (node && isPersistent(node)) entries.set(id, JSON.parse(JSON.stringify(nodeDataEntry(node.data))));
    }
    if (!entries.size) return;
    snapshots.value = snapshots.value.map(snapshot => {
      let changed = false;
      const nodes = snapshot.nodes.map(node => {
        const initialized = entries.get(node.id);
        if (!initialized) return node;
        const current = (node.data && typeof node.data === "object" ? node.data : {}) as Record<string, unknown>;
        let nextData: Record<string, unknown> | undefined;
        for (const [key, value] of Object.entries(initialized)) {
          if (key === "label" || key === "ratioOverride" || Object.hasOwn(current, key) || value === undefined) continue;
          nextData ??= { ...current };
          nextData[key] = value;
        }
        if (!nextData) return node;
        changed = true;
        return { ...node, data: nextData };
      });
      if (!changed) return snapshot;
      return { ...snapshot, nodes, key: JSON.stringify({ nodes, edges: snapshot.edges }) };
    });
  }

  /** 生成或替换媒体导致输出 URL 与比例锁换绑时，仅更新当前历史快照中的 ratioOverride，不新增撤销步骤。 */
  function syncMediaOverride(id: string) {
    if (!binding() || applying.value || !snapshots.value.length || cursor.value < 0) return;
    const live = flow.findNode(id);
    const snapshot = snapshots.value[cursor.value];
    if (!live || !snapshot || !isPersistent(live)) return;
    const liveEntry = nodeDataEntry(live.data);
    let changed = false;
    const nodes = snapshot.nodes.map(node => {
      if (node.id !== id) return node;
      const current = (node.data && typeof node.data === "object" ? node.data : {}) as Record<string, unknown>;
      const had = Object.hasOwn(current, "ratioOverride");
      const has = Object.hasOwn(liveEntry, "ratioOverride");
      if (had === has && JSON.stringify(current.ratioOverride) === JSON.stringify(liveEntry.ratioOverride)) return node;
      changed = true;
      const nextData = { ...current };
      if (has) nextData.ratioOverride = JSON.parse(JSON.stringify(liveEntry.ratioOverride));
      else delete nextData.ratioOverride;
      return { ...node, data: nextData };
    });
    if (!changed) return;
    const next = [...snapshots.value];
    next[cursor.value] = { ...snapshot, nodes, key: JSON.stringify({ nodes, edges: snapshot.edges }) };
    snapshots.value = next;
  }

  // 他人的修改记为一直存在：写入全部历史快照，撤销和重做只回退本人改动，已被他人改过的元素跳过。
  function rebase(nodes: Node[], edges: Edge[], removedNodes: string[], removedEdges: string[]) {
    for (const node of nodes) remoteNodes.set(node.id, JSON.parse(JSON.stringify(nodeEntry(node))));
    for (const edge of edges) remoteEdges.set(edge.id, JSON.parse(JSON.stringify(edgeEntry(edge))));
    for (const id of removedNodes) remoteNodes.set(id, null);
    for (const id of removedEdges) remoteEdges.set(id, null);
    if (nodes.length || edges.length || removedNodes.length || removedEdges.length) dirty = true;
  }

  function merge<T extends { id: string }>(items: T[], changes: Map<string, T | null>, update?: (item: T, next: T) => T, existingGroups?: Set<string>) {
    const result = items.flatMap((item): T[] => {
      const next = changes.get(item.id);
      if (next === null) return [];
      return [next === undefined ? item : update?.(item, next) ?? next];
    });
    const existing = new Set(items.map(item => item.id));
    // 已有分组在别处重新测量或改名，不等于对方新建了这个组。撤销本地打组时不能补回一个空组。
    for (const [id, item] of changes) if (item && !existing.has(id) && !existingGroups?.has(id)) result.push(item);
    return result;
  }

  function applyRebase() {
    if (!remoteNodes.size && !remoteEdges.size) return;
    // 对方只改了名称或节点内容时，旧快照保留当时的分组和坐标，撤销打组仍能回到原位。
    const sameStructure = new Map<string, Node>();
    const existingGroups = new Set<string>();
    for (const node of snapshots.value[cursor.value]?.nodes ?? []) {
      const next = remoteNodes.get(node.id);
      if (node.type === "canvasGroup" && next) existingGroups.add(node.id);
      if (next && isEqual({ ...node, data: undefined }, { ...next, data: undefined })) sameStructure.set(node.id, node);
    }
    // ACT: 合并时重算每份快照的键，代价是历史步数 × 画布规模；只在有他人修改后的下一次提交或撤销时发生。
    const merged: CanvasSnapshot[] = [];
    let next = cursor.value;
    snapshots.value.forEach((snapshot, index) => {
      const nodes = merge(snapshot.nodes, remoteNodes, (node, next) => {
        const current = sameStructure.get(node.id);
        if (!current) return next;
        // 仅将远端相对当前快照实际变更的字段合并进旧快照，避免他人仅改名就覆盖本人旧的比例/参数历史。
        const currentData = (current.data ?? {}) as Record<string, unknown>;
        const nextData = (next.data ?? {}) as Record<string, unknown>;
        const patched: Record<string, unknown> = { ...(node.data as Record<string, unknown> | undefined) };
        let changed = false;
        for (const key of historyDataKeys) {
          const hadCurrent = Object.hasOwn(currentData, key);
          const hasNext = Object.hasOwn(nextData, key);
          if (hadCurrent === hasNext && isEqual(currentData[key], nextData[key])) continue;
          changed = true;
          if (hasNext) patched[key] = nextData[key];
          else delete patched[key];
        }
        return changed ? { ...node, data: patched } : node;
      }, existingGroups);
      const ids = new Set(nodes.map(node => node.id));
      // 对方在本地新建的分组里添加或移动了节点，而旧快照里还没有这个组。把坐标换算到仍存在的祖先下。
      for (const [nodeIndex, node] of nodes.entries()) {
        if (!node.parentNode || ids.has(node.parentNode)) continue;
        const position = { ...node.position };
        let parent = flow.findNode(node.parentNode);
        const visited = new Set([node.id]);
        while (parent && !ids.has(parent.id) && !visited.has(parent.id)) {
          visited.add(parent.id);
          position.x += parent.position.x;
          position.y += parent.position.y;
          parent = flow.findNode(parent.parentNode);
        }
        nodes[nodeIndex] = { ...node, position, parentNode: parent && ids.has(parent.id) ? parent.id : undefined, extent: undefined, expandParent: false };
      }
      const edges = merge(snapshot.edges, remoteEdges).filter(edge => ids.has(edge.source) && ids.has(edge.target));
      const key = JSON.stringify({ nodes, edges });
      // 本人改动被他人撤掉后，这一步与上一步相同，合并掉，避免撤销时按下却没有变化。
      if (key === merged.at(-1)?.key) {
        if (index <= cursor.value) next--;
        return;
      }
      merged.push({ ...JSON.parse(key), key });
    });
    snapshots.value = merged;
    cursor.value = next;
    remoteNodes.clear();
    remoteEdges.clear();
  }

  function commit(force = false) {
    if (!binding() || applying.value || grouping.value) return;
    // dirty 检查：无变化时跳过起拖、松手和菜单打开触发的全画布 JSON.stringify。
    if (!force && !dirty && snapshots.value.length > 0 && !remoteNodes.size && !remoteEdges.size) return;
    const finish = startTiming("history");
    try {
      applyRebase();
      const key = captureKey();
      dirty = false;
      if (key === snapshots.value[cursor.value]?.key) return;
      // ACT: 最多保存 100 步画布结构；节点内部内容、生成结果和外部文件不属于撤销历史。
      const current = capture(key);
      snapshots.value = [...snapshots.value.slice(0, cursor.value + 1), current].slice(-101);
      cursor.value = snapshots.value.length - 1;
      // captureKey 已登记当前全部节点和边。引用数相同时没有历史独占的对象，纯位移无需再扫最多 101 份快照。
      if (nodeReferences.size === current.nodes.length && edgeReferences.size === current.edges.length) return;
      const nodeIds = new Set(snapshots.value.flatMap(item => item.nodes.map(node => node.id)));
      const edgeIds = new Set(snapshots.value.flatMap(item => item.edges.map(edge => edge.id)));
      for (const id of nodeReferences.keys()) if (!nodeIds.has(id)) nodeReferences.delete(id);
      for (const id of edgeReferences.keys()) if (!edgeIds.has(id)) edgeReferences.delete(id);
    } finally { finish?.(); }
  }

  const debouncedCommit = debounce(() => commit(false), 0);
  const record = Object.assign(() => {
    dirty = true;
    debouncedCommit();
  }, { cancel: () => debouncedCommit.cancel() });

  function restoreFields(element: Node | Edge, snapshot: Node | Edge, runtimeFields: Set<string>) {
    // 值为 undefined 的字段序列化后本来就不在快照里（如 Vue Flow 给每个节点放的 parentNode），不删：删了会让所有节点重新渲染，Vue Flow 随后又会加回来。
    for (const key of Object.keys(element)) {
      const value = Reflect.get(element, key);
      if (!runtimeFields.has(key) && !Object.hasOwn(snapshot, key) && value !== undefined && typeof value !== "function") Reflect.deleteProperty(element, key);
    }
    // 只写回变了的字段：快照是解析出来的新对象，原样写回会让每个元素的位置、样式都换成新对象，画布上所有节点都要重新渲染。
    // 快照字段本来就是序列化得到的，按序列化结果比较即可。
    for (const [key, value] of Object.entries(snapshot)) {
      if (!runtimeFields.has(key) && JSON.stringify(toRaw(Reflect.get(element, key))) !== JSON.stringify(value)) Reflect.set(element, key, value);
    }
  }

  async function restore(index: number) {
    if (!binding() || applying.value || grouping.value) return;
    applyRebase();
    const target = snapshots.value[index];
    if (!target) return;
    const snapshot = JSON.parse(JSON.stringify(target)) as CanvasSnapshot;
    const currentRevision = revision;
    const before = captureKey();
    const nodeIds = new Set(snapshot.nodes.map(node => node.id));
    const removedNodes = flow.getNodes.value.filter(node => isPersistent(node) && !nodeIds.has(node.id));
    applying.value = true;
    record.cancel();
    try {
      for (const node of removedNodes) {
        await useNodeEvent(node.id, flow).emit("save");
        if (currentRevision !== revision) return;
        await useNodeEvent(node.id, flow).emit("delete");
        if (currentRevision !== revision) return;
      }
      if (captureKey() !== before || removedNodes.some(node => flow.findNode(node.id) !== node)) {
        throw new Error("画布已发生变化，请重新撤销或重做");
      }
      const restoredNodes = snapshot.nodes.map(saved => {
        const node = flow.findNode(saved.id);
        if (node) {
          restoreFields(node, saved, nodeRuntimeFields);
          applyNodeData(node.data as Record<string, unknown>, saved.data as Record<string, unknown> | undefined, saved.type);
          return node;
        }
        const data = JSON.parse(JSON.stringify(nodeReferences.get(saved.id)?.data ?? saved.data ?? {})) as Record<string, unknown>;
        applyNodeData(data, saved.data as Record<string, unknown> | undefined, saved.type);
        const restored = { ...saved, data };
        Reflect.deleteProperty(restored, "initialized");
        return restored;
      });
      flow.setNodes([...restoredNodes, ...flow.nodes.value.filter(node => !isPersistent(node))]);
      flow.setEdges(snapshot.edges.map(saved => {
        const edge = flow.findEdge(saved.id);
        if (edge) {
          restoreFields(edge, saved, edgeRuntimeFields);
          return edge;
        }
        return { ...saved, data: JSON.parse(JSON.stringify(edgeReferences.get(saved.id)?.data ?? saved.data ?? {})) };
      }));
      await nextTick();
      if (currentRevision !== revision) return;
      // 放开快照标记后等一拍，让节点内联动参数完成归一化校验，再把合法结果记为当前快照。
      applying.value = false;
      await nextTick();
      if (currentRevision !== revision) return;
      record.cancel();
      snapshots.value[index] = capture();
      cursor.value = index;
      dirty = false;
    } finally {
      if (currentRevision === revision) {
        record.cancel();
        applying.value = false;
        commit(false);
      }
    }
  }

  async function undo() {
    record.cancel();
    commit(true);
    if (canUndo.value) await restore(cursor.value - 1);
  }

  async function redo() {
    record.cancel();
    commit(true);
    if (canRedo.value) await restore(cursor.value + 1);
  }

  async function batch(action: () => Promise<void>) {
    if (!binding() || applying.value) throw new Error("画布尚未就绪");
    record.cancel();
    commit(true);
    const currentRevision = revision;
    grouping.value++;
    try {
      await action();
    } finally {
      await nextTick();
      if (currentRevision === revision) {
        grouping.value--;
        record.cancel();
        commit(true);
      }
    }
  }

  // 画布统一掌握节点、选框及异常退出的生命周期。收尾已等过 DOM 刷新，连续起拖前同步封存上一组。
  function beginDrag(nodes: Node[]) {
    if (!binding() || applying.value || dragging || !nodes.some(isPersistent)) return;
    record.cancel();
    commit(false);
    dragging = true;
    grouping.value++;
  }
  function finishDrag(changed: boolean) {
    if (!dragging) return;
    if (changed) dirty = true;
    dragging = false;
    grouping.value--;
    record.cancel();
    commit(false);
  }

  watch(binding, value => {
    revision++;
    record.cancel();
    snapshots.value = [];
    cursor.value = -1;
    nodeReferences.clear();
    edgeReferences.clear();
    overrideAspects.clear();
    remoteNodes.clear();
    remoteEdges.clear();
    applying.value = false;
    grouping.value = 0;
    dragging = false;
    dirty = true;
    if (value) commit(true);
  }, { immediate: true, flush: "sync" });
  onScopeDispose(() => { revision++; record.cancel(); });

  const getRetainedNodes = () => [...nodeReferences.values(), ...flow.getNodes.value.filter(isPersistent)];
  return { canUndo, canRedo, record, commit, undo, redo, batch, beginDrag, finishDrag, rebase, syncBaseline, syncMediaOverride, getRetainedNodes, isApplying: () => applying.value };
}
