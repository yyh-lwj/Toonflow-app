<template>
  <el-popover v-model:visible="settingsVisible" trigger="click" placement="top-start" width="min(340px, calc(100vw - 24px))" :disabled="disabled" :showArrow="false" :popperStyle="{ padding: '14px' }" :popperOptions="panelOptions">
    <template #reference>
      <el-button class="settingsButton" text size="small" :disabled="disabled" :aria-expanded="settingsVisible" aria-label="视频生成设置" @keydown.esc="handleEscape">
        <span class="ratioShape" :style="ratioStyle(displayRatio)" aria-hidden="true" />
        <span>{{ [displayRatio, displayResolution, displayDuration && !retake ? `${displayDuration}秒` : ''].filter(Boolean).join(' · ') }}</span>
        <component :is="settingsVisible ? IconChevronDown : IconChevronUp" :size="14" aria-hidden="true" />
      </el-button>
    </template>
    <div class="generationSettings nodrag nopan nowheel" @pointerdown.stop @mousedown.stop @dblclick.stop @keydown.stop="handleEscape" @keyup.stop @wheel.stop>
      <div v-if="modes.length || resolutions.length" class="outputOptions">
        <div v-if="modes.length" class="outputField">
          <div class="sectionLabel">生成模式</div>
          <el-select v-model="mode" :disabled="locked" :teleported="false" :popperOptions="menuOptions" aria-label="视频生成模式">
            <el-option v-for="item in modes" :key="item.value" :value="item.value" :label="item.label" />
          </el-select>
        </div>
        <div v-if="resolutions.length" class="outputField">
          <div class="sectionLabel">分辨率</div>
          <el-select :modelValue="displayResolution" :disabled="locked" :teleported="false" :popperOptions="menuOptions" aria-label="视频分辨率"
            @update:modelValue="resolution = $event">
            <el-option v-for="item in resolutions" :key="item" :value="item" :label="item" />
          </el-select>
        </div>
      </div>
      <div v-if="durations.length && !retake" class="durationField">
        <div class="sectionLabel">时长</div>
        <el-select v-if="durationControl === 'select'" v-model="duration" :disabled="disabled" :teleported="false" :popperOptions="menuOptions" aria-label="视频时长">
          <el-option v-for="item in durations" :key="item" :value="item" :label="`${item}秒`" />
        </el-select>
        <div v-else class="durationSlider">
          <input :key="sliderKey" type="range" min="0" :max="durations.length - 1" step="1" :value="durationIndex"
            :disabled="disabled || durations.length === 1" aria-label="视频时长" :aria-valuetext="`${displayDuration}秒`"
            :style="{ '--progress': `${100 * durationIndex / Math.max(1, durations.length - 1)}%` }"
            @pointerdown="beginDrag" @input="previewIndex" @change="commitIndex" @keydown="sliderKeydown"
            @keyup="sliderKeyup" @blur="cancelPreview" />
          <span>{{ displayDuration }} 秒</span>
        </div>
      </div>
      <div v-if="ratios.length && !retake" class="sectionLabel">
        视频比例 <span v-if="ratioOverflow" class="scrollHint">可横向滚动</span>
      </div>
      <div v-if="ratios.length && !retake" ref="ratioRow" class="ratioOptions" :tabindex="ratioOverflow ? 0 : undefined" role="group" aria-label="视频比例">
        <el-button v-for="item in ratios" :key="item" class="ratioButton" :disabled="locked" :aria-label="`比例 ${item}`" :aria-pressed="displayRatio === item" @click="ratio = item">
          <span class="ratioContent">
            <span class="ratioShape" :style="ratioStyle(item)" aria-hidden="true" />
            <span>{{ item }}</span>
          </span>
        </el-button>
      </div>
      <div v-if="model?.audio === 'optional'" class="audioOption">
        <span class="sectionLabel">生成音频</span>
        <el-switch v-model="generateAudio" :disabled="locked" aria-label="生成音频" />
      </div>
      <modelForm v-model="other" :rules="model?.rules" :disabled="locked" />
    </div>
  </el-popover>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ElButton, ElPopover, ElSelect, ElOption, ElSwitch, type PopoverProps } from "element-plus";
import { IconChevronDown, IconChevronUp } from "@tabler/icons-vue";
import { parseAspectRatio, type NodeMediaModel } from "@toonflow/nodes-scaffold/runtime";
import modelForm from "@toonflow/node-shared/modelForm";

// 片段重拍的时长由选区决定、比例跟随原视频，不提供这两项选择。
const props = defineProps<{
  model?: NodeMediaModel;
  disabled?: boolean;
  retake?: boolean;
  durationControl: "slider" | "select";
  durations: number[];
  resolutions: string[];
  ratios: string[];
  preview?: { duration: number; resolution: string; ratio: string };
}>();
const emit = defineEmits<{ preview: [duration?: number] }>();
const settingsVisible = ref(false);
const duration = defineModel<number | undefined>("duration", { required: true });
const resolution = defineModel<string>("resolution", { required: true });
const ratio = defineModel<string>("ratio", { required: true });
const mode = defineModel<string>("mode", { required: true });
const generateAudio = defineModel<boolean>("generateAudio", { required: true });
const other = defineModel<Record<string, unknown>>("other", { required: true });
const modeLabels: Record<string, string> = {
  text: "文生视频", singleImage: "单图参考", startEndRequired: "首尾帧必填", endFrameOptional: "尾帧可选", startFrameOptional: "首帧可选",
};
const modes = computed(() => (props.model?.mode ?? []).map(item => ({
  value: JSON.stringify(item),
  label: Array.isArray(item) ? "混合参考" : modeLabels[item] ?? item,
})));
const locked = computed(() => props.disabled || !!props.preview);
const displayDuration = computed(() => props.preview?.duration ?? duration.value ?? props.durations[0]);
const displayResolution = computed(() => props.preview?.resolution ?? resolution.value);
const displayRatio = computed(() => props.preview?.ratio ?? ratio.value);
// 滑块用档位索引，不在最短与最长之间补秒数，离散和连续模型共用一份能力表。
const durationIndex = computed(() => Math.max(0, props.durations.indexOf(displayDuration.value)));
const sliderKey = ref(0);
let pending: number | undefined;
let pointerId: number | undefined;
let activeKey = "";

function previewIndex(event: Event) {
  const index = (event.currentTarget as HTMLInputElement).valueAsNumber;
  if (props.disabled || props.durations.length < 2 || !Number.isInteger(index) || index < 0 || index >= props.durations.length) return;
  pending = props.durations[index];
  emit("preview", pending);
}

function commitIndex() {
  if (pointerId !== undefined || activeKey || pending === undefined) return;
  const value = pending;
  pending = undefined;
  if (!props.disabled && props.durations.includes(value) && value !== duration.value) duration.value = value;
  emit("preview");
}

// 先撤销未确认的时长，再关闭参数面板，避免一次 Esc 连带关闭放大的提示词窗。
function handleEscape(event: KeyboardEvent) {
  if (event.key !== "Escape" || !settingsVisible.value || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  event.stopPropagation();
  if (pending !== undefined || activeKey || pointerId !== undefined) cancelPreview();
  else if (!event.repeat) settingsVisible.value = false;
}

// 按住方向键时浏览器会连续派发 change，等按键松开再写一次模型记忆。
function sliderKeydown(event: KeyboardEvent) {
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
    // Esc 或外部更新取消后，仍按住的键不能通过原生滑条重新触发预览和提交。
    if (event.repeat && activeKey !== event.key) return event.preventDefault();
    activeKey = event.key;
  }
}

function sliderKeyup(event: KeyboardEvent) {
  if (activeKey !== event.key) return;
  activeKey = "";
  commitIndex();
}

// 原生滑条负责轨道点击、触摸与键盘。窗口捕获松手，离开轨道后也只提交一次。
function beginDrag(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary) return;
  pointerId = event.pointerId;
  pending = displayDuration.value;
  emit("preview", pending);
  window.addEventListener("pointerup", finishDrag, true);
  window.addEventListener("pointercancel", finishDrag, true);
  // WebView 中鼠标拖动原生滑块不一定取得焦点，只在按下期间跨控件捕获取消键。
  window.addEventListener("keydown", handleEscape, true);
  window.addEventListener("blur", cancelPreview);
}

function endDrag() {
  pointerId = undefined;
  window.removeEventListener("pointerup", finishDrag, true);
  window.removeEventListener("pointercancel", finishDrag, true);
  window.removeEventListener("keydown", handleEscape, true);
  window.removeEventListener("blur", cancelPreview);
}

function finishDrag(event: PointerEvent) {
  if (event.pointerId !== pointerId) return;
  if (event.type === "pointercancel") return cancelPreview();
  endDrag();
  commitIndex();
}

function cancelPreview() {
  activeKey = "";
  if (pointerId === undefined && pending === undefined) return;
  // 丢弃原生控件尚未结束的拖动，防止取消后继续移动又把旧档位写入快照。键盘取消则保留焦点。
  if (pointerId !== undefined) sliderKey.value++;
  endDrag();
  pending = undefined;
  emit("preview");
}

watch([settingsVisible, () => props.durationControl, () => props.durations, () => props.disabled], cancelPreview);
watch(() => props.preview, value => { if (!value) cancelPreview(); });
onBeforeUnmount(cancelPreview);

// 外层不用 transform 建包含块，内层下拉留在弹层 DOM 内，用视口定位避开滚动区裁剪。
const panelOptions: PopoverProps["popperOptions"] = {
  strategy: "fixed",
  modifiers: [
    {
      name: "availableHeight", enabled: true, phase: "beforeRead",
      fn: ({ state }) => {
        const { y, height } = state.rects.reference;
        const titleBar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--titleBarHeight")) || 0;
        // 取按钮上下较宽的一侧，给外边距、弹层内边距和定位间距留出空间。
        const available = Math.max(y - titleBar, window.innerHeight - y - height);
        const popper = state.elements.popper;
        const space = `${Math.max(100, Math.floor(available - 56))}px`;
        if (popper.style.getPropertyValue("--panelSpace") === space) return;
        popper.style.setProperty("--panelSpace", space);
        // 高度变化后用本次实际尺寸计算是否翻转，避免首帧按未限高的内容定位。
        state.rects.popper.height = popper.offsetHeight;
      },
    },
    { name: "computeStyles", options: { gpuAcceleration: false } },
    { name: "preventOverflow", options: { padding: 12, altAxis: true, tether: false } },
  ],
};
const menuOptions = { strategy: "fixed" } as const;
const ratioRow = ref<HTMLElement>();
const ratioOverflow = ref(false);
watch([ratioRow, settingsVisible, () => props.ratios], ([row, visible], _, onCleanup) => {
  if (!row || !visible) return;
  const observer = new ResizeObserver(() => { ratioOverflow.value = row.scrollWidth > row.clientWidth; });
  observer.observe(row);
  onCleanup(() => observer.disconnect());
}, { flush: "post" });

function ratioStyle(value?: string | null) {
  const aspect = parseAspectRatio(value);
  if (!aspect) return { display: "none" };
  return { width: `${16 * Math.min(aspect, 1)}px`, height: `${16 * Math.min(1 / aspect, 1)}px` };
}
</script>

<style scoped lang="scss">
@mixin track {
  height: 4px;
  border-radius: 2px;
  background: linear-gradient(to right, var(--uiFocus) var(--progress), var(--uiControlBorder) var(--progress));
}
@mixin thumb {
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 2px solid var(--uiFocus);
  background: var(--uiSurface);
}

.ratioShape {
  display: inline-block;
  flex-shrink: 0;
  border: 1px solid currentColor;
  border-radius: 2px;
  box-sizing: border-box;
}

.settingsButton.el-button {
  flex-shrink: 0;
  border-radius: var(--uiPillRadius);
  border-color: var(--uiControlBorder);
  background: var(--uiHover);
  color: var(--el-text-color-primary);

  &:hover:not(.is-disabled) { border-color: var(--uiFocus); }
  &[aria-expanded="true"] {
    background: var(--uiSelected);
    border-color: var(--uiFocus);
  }
  &:focus-visible { outline: 2px solid var(--uiFocus); outline-offset: 2px; }
  &.is-disabled { color: var(--el-text-color-disabled); }
  :deep(> span) { gap: 6px; }
}

.generationSettings {
  max-height: min(var(--panelSpace, 100vh), calc(100vh - var(--titleBarHeight, 0px) - 60px));
  overflow-y: auto;
  overscroll-behavior: contain;
  text-align: left;

  .sectionLabel {
    margin-bottom: 8px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    font-weight: 500;
  }

  .durationField, .outputOptions { margin-bottom: 14px; }
  .durationField .el-select, .outputField .el-select {
    --el-border-radius-base: var(--uiPillRadius);
    --el-border-color: var(--uiControlBorder);
    --el-select-input-focus-border-color: var(--uiFocus);
  }

  .outputOptions {
    display: flex;
    gap: 12px;
    .outputField { flex: 1; min-width: 0; }
  }

  .durationSlider {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--el-text-color-primary);
    font-variant-numeric: tabular-nums;

    span { min-width: 4em; text-align: right; }
    input {
      flex: 1;
      min-width: 0;
      height: 28px;
      margin: 0;
      background: transparent;
      appearance: none;
      cursor: pointer;
      touch-action: none;

      &::-webkit-slider-runnable-track { @include track; }
      &::-moz-range-track { @include track; }
      &::-webkit-slider-thumb { @include thumb; appearance: none; margin-top: -6px; }
      &::-moz-range-thumb { @include thumb; }
      &:focus-visible { outline: 2px solid var(--uiFocus); outline-offset: -2px; }
      &:disabled { opacity: .6; cursor: default; }
    }
  }

  .scrollHint { float: right; font-weight: 400; }
  .ratioOptions {
    display: flex;
    gap: 8px;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    scrollbar-width: thin;

    .ratioButton {
      flex: 0 0 max(52px, calc((100% - 32px) / 5));
      min-width: max-content;
      height: 60px;
      margin: 0;
      padding: 8px 4px;
      color: var(--el-text-color-regular);
      --el-button-border-color: var(--uiControlBorder);
      --el-button-bg-color: var(--uiHover);
      --el-button-hover-bg-color: var(--el-fill-color);
      --el-button-hover-text-color: var(--el-text-color-primary);
      --el-button-hover-border-color: var(--uiFocus);

      &[aria-pressed="true"] {
        color: var(--el-text-color-primary);
        border-color: var(--uiFocus);
        background: var(--uiSelected);
      }
      &:focus-visible { outline: 2px solid var(--uiFocus); outline-offset: -3px; }
      &.is-disabled { color: var(--el-text-color-disabled); }

      .ratioContent {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 8px;
        font-size: 12px;
      }
    }
  }

  .audioOption {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 14px;
    .sectionLabel { margin: 0; }
  }
}
</style>
