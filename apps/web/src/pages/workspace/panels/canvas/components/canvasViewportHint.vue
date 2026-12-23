<template>
  <div v-if="viewportEmpty && !dismissed" class="canvasViewportHint" @pointerdown.stop @click.stop @dblclick.stop @wheel.stop>
    <span class="hintText" role="status">当前视窗没有节点</span>
    <el-button class="returnButton" type="primary" text @click="fitView({ duration: 250 })">返回节点</el-button>
    <el-button class="closeButton" text aria-label="关闭提示" @click="dismissed = true">
      <icon-x :size="14" aria-hidden="true" />
    </el-button>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import { useVueFlow } from "@vue-flow/core";
import { IconX } from "@tabler/icons-vue";

const { getNodes, viewport, dimensions, fitView } = useVueFlow();
const isCanvasDragging = inject<() => boolean>("canvasDragging", () => false);
const registerDragEnd = inject<((listener: () => void) => () => void) | undefined>("registerCanvasDragEnd", undefined);
const dismissed = ref(false);
const allOutside = ref(false);
const viewportEmpty = computed(() => allOutside.value && dimensions.value.width > 0 && dimensions.value.height > 0);
let timer: ReturnType<typeof setTimeout> | undefined;

// 替代全节点 IntersectionObserver 与 MutationObserver：防抖后按视口坐标做一次早退扫描，拖拽期完全暂停。
function checkViewportEmpty() {
  if (isCanvasDragging()) return;
  const width = dimensions.value.width;
  const height = dimensions.value.height;
  if (!(width > 0 && height > 0)) {
    allOutside.value = false;
    return;
  }
  const nodes = getNodes.value;
  if (!nodes.length) {
    allOutside.value = false;
    return;
  }
  const { x, y, zoom } = viewport.value;
  const viewLeft = -x / zoom;
  const viewTop = -y / zoom;
  const viewRight = (width - x) / zoom;
  const viewBottom = (height - y) / zoom;
  let visibleCount = 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.hidden) continue;
    visibleCount++;
    const nw = node.dimensions.width;
    const nh = node.dimensions.height;
    if (!(nw > 0 && nh > 0)) {
      allOutside.value = false;
      return;
    }
    const nx = node.computedPosition.x;
    const ny = node.computedPosition.y;
    if (nx < viewRight && nx + nw > viewLeft && ny < viewBottom && ny + nh > viewTop) {
      allOutside.value = false;
      return;
    }
  }
  allOutside.value = visibleCount > 0;
}

function scheduleCheck() {
  clearTimeout(timer);
  if (isCanvasDragging()) return;
  timer = setTimeout(checkViewportEmpty, 150);
}

watch([() => viewport.value.x, () => viewport.value.y, () => viewport.value.zoom, () => dimensions.value.width, () => dimensions.value.height, () => getNodes.value.length], scheduleCheck, { immediate: true });
const stopDragEnd = registerDragEnd?.(scheduleCheck);
onBeforeUnmount(() => {
  clearTimeout(timer);
  stopDragEnd?.();
});

watch(viewportEmpty, empty => {
  if (!empty) dismissed.value = false;
});
</script>

<style scoped lang="scss">
.canvasViewportHint {
  position: absolute;
  bottom: 58px;
  left: 50%;
  z-index: 5;
  display: flex;
  align-items: center;
  gap: 6px;
  width: max-content;
  max-width: calc(100% - 32px);
  box-sizing: border-box;
  padding: 4px 4px 4px 10px;
  border: 1px solid var(--el-border-color-light);
  border-radius: var(--ui-radius-large);
  background: color-mix(in srgb, var(--el-bg-color-overlay) 70%, transparent);
  backdrop-filter: blur(6px);
  box-shadow: var(--el-box-shadow-light);
  transform: translateX(-50%);

  .hintText {
    min-width: 0;
    color: var(--el-text-color-regular);
    font-size: 12px;
    line-height: 18px;
  }

  .returnButton,
  .closeButton {
    flex-shrink: 0;
    height: 24px;
    margin: 0;
    border-radius: var(--ui-radius);

    &:focus-visible {
      outline: 2px solid var(--el-color-primary);
      outline-offset: 2px;
    }
  }

  .returnButton {
    padding: 0 6px;
    font-family: inherit;
    font-size: 12px;
    font-weight: 500;
    line-height: 18px;
  }

  .closeButton {
    width: 24px;
    padding: 0;
    color: var(--el-text-color-secondary);
  }
}

@container canvasWorkspace (max-width: 1040px) {
  [data-canvas-layout="default"] .canvasViewportHint { bottom: 104px; }
}

@container canvasWorkspace (max-width: 768px) {
  .vue-flow.hasMiniMap .canvasViewportHint { bottom: 230px; }
  [data-canvas-layout="default"] .vue-flow.hasMiniMap .canvasViewportHint { bottom: 270px; }
}

@container canvasWorkspace (max-width: 390px) {
  [data-agent-position="bottomRight"] .canvasViewportHint { bottom: 108px; }

  @media (max-height: 720px) {
    .sideToolbar .canvasViewportHint {
      left: calc(50% + 27px);
      max-width: calc(100% - 84px);
    }
  }
}

:global(html[data-canvas-dragging] .canvasViewportHint) {
  background: var(--el-bg-color-overlay) !important;
  backdrop-filter: none !important;
}
</style>
