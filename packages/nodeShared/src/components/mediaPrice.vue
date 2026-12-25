<template>
  <el-tooltip v-model:visible="infoVisible" :content="priceLabel" :disabled="!priceLabel" placement="top" :showArrow="false" :trigger="['hover', 'focus']" :triggerKeys="[]" :popperStyle="{ maxWidth: '280px', lineHeight: '1.6', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }">
    <button type="button" class="mediaPrice" :aria-label="state.price?.price || priceLabel" :aria-busy="state.loading" @pointerdown.stop @click.stop="infoVisible = Boolean(priceLabel)">
      <span>{{ state.loading ? "正在估价…" : state.price ? state.price.price : "无法计算价格" }}</span>
      <icon-info-circle v-if="!state.loading && (!state.price || state.price.tips)" :size="14" aria-hidden="true" />
    </button>
  </el-tooltip>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref } from "vue";
import { ElTooltip } from "element-plus";
import { IconInfoCircle } from "@tabler/icons-vue";
import { useNodeAi, type NodeMediaPriceRequest } from "@toonflow/nodes-scaffold/nodeAi";
import { useMediaPrice, type MediaQuote } from "../useMediaPrice";

const props = defineProps<{
  quote?: MediaQuote;
  input?: Omit<NodeMediaPriceRequest, "directory">;
  supported?: boolean;
}>();
const quote = props.quote ?? useMediaPrice(useNodeAi(), () => props.input!.mediaType, () => props.input, () => ({ supportsPrice: props.supported }));
const { state } = quote;
quote.visible.value = true;
onScopeDispose(() => { quote.visible.value = false; });
const infoVisible = ref(false);
const priceLabel = computed(() => {
  const { supported, loading, error, price } = state.value;
  if (!supported) return "当前供应商尚未提供预估价格，无法提前计算费用。你仍可发起生成，实际费用以供应商结算为准。";
  if (loading) return "正在查询预估价格";
  if (error) return `价格查询失败：${error}。请检查供应商配置或稍后重试。`;
  if (!price) return "当前模型或参数组合暂无预估价格。你仍可发起生成，实际费用以供应商结算为准。";
  // 卡片宽度有限，悬停或聚焦时同时给出未截断的价格、原单位和明细。
  return [price.price, price.tips].filter(Boolean).join("\n");
});
</script>

<style lang="scss" scoped>
.mediaPrice {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  max-width: 160px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--el-text-color-primary);
  font-family: inherit;
  font-weight: 600;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: help;

  > span { overflow: hidden; text-overflow: ellipsis; }
  > svg { flex-shrink: 0; transform: translateY(1px); }
  &[aria-busy="true"] { color: var(--el-text-color-secondary); }
  &:hover { text-decoration: underline; }
  &:focus-visible { outline: 2px solid var(--uiFocus); outline-offset: 3px; border-radius: 2px; }
}
</style>
