<template>
  <svg v-show="paths.value.alignment || paths.value.spacing" class="alignmentGuides" aria-hidden="true">
    <path v-show="paths.value.alignment" :d="paths.value.alignment" />
    <path v-show="paths.value.spacing" class="spacingGuide" :d="paths.value.spacing" />
  </svg>
</template>

<script setup lang="ts">
import type { useNodeAlignment } from "../nodeAlignment";

// 直接接收 shallowRef：吸附路径已在 nodeAlignment 内零分配生成并去重，只在本组件内读取，避免重渲整个画布页。
defineProps<{ paths: ReturnType<typeof useNodeAlignment>["paths"] }>();
</script>

<style lang="scss" scoped>
.alignmentGuides {
  position: absolute;
  inset: 0;
  z-index: 5;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
  // 半透明，与同色的未激活连线区分开。
  opacity: 0.3;

  // 与未激活连线同为灰色系，随主题切换；激活连线用主题色。
  path {
    fill: none;
    stroke: var(--vf-connection-path);
    stroke-width: 1;
    stroke-dasharray: 4 4;

    &.spacingGuide {
      stroke-dasharray: none;
    }
  }
}
</style>
