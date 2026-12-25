import { computed, watch, type Ref } from "vue";
import formCreate, { type Rule } from "@form-create/element-ui";
import { findNodeModel, getNodeModelKey, syncRatioOverride, useNodeModelMemory, type NodeMediaModel } from "@toonflow/nodes-scaffold/runtime";

export function useModelForm(
  data: Ref<{ model: string; other: Record<string, unknown> }>,
  model: Ref<NodeMediaModel | undefined>,
  options?: { shouldSkip?: () => boolean; shouldNormalize?: () => boolean }
) {
  let previousModel = data.value.model;

  function syncForm(modelKey = data.value.model, selectedModel = model.value, preserveOther = false) {
    const sameModel = selectedModel && findNodeModel([selectedModel], previousModel);
    const values = preserveOther || modelKey === previousModel || sameModel ? data.value.other : {};
    previousModel = modelKey;
    if (!selectedModel) {
      if (values !== data.value.other) data.value.other = values;
      return;
    }
    const next = getModelFormValues(selectedModel, values);
    // 模型列表晚到时解析出的参数通常与已存的相同，换成新对象会让画布误以为节点改过。
    if (!sameValues(data.value.other, next)) data.value.other = next;
  }

  watch([() => data.value.model, model], ([modelKey, selectedModel]) => {
    // 撤销/重做与协作应用期间跳过同步重置，防止冲掉待恢复的自定义参数 other。
    if (options?.shouldSkip?.()) return;
    syncForm(modelKey, selectedModel);
  }, { immediate: true, flush: "sync" });
  if (options?.shouldSkip) {
    watch(options.shouldSkip, (skip, wasSkip) => {
      if (!wasSkip || skip) return;
      // 协作同步结束时仅同步 previousModel，不按本机模型能力改写远端参数；仅撤销/重做结束后按恢复后的模型补齐校验。
      if (options.shouldNormalize && !options.shouldNormalize()) {
        previousModel = data.value.model;
        return;
      }
      syncForm(data.value.model, model.value, true);
    }, { flush: "sync" });
  }
}

function sameValues(current: Record<string, unknown> | undefined, next: Record<string, unknown>) {
  if (!current || typeof current !== "object") return false;
  const keys = Object.keys(next);
  return keys.length === Object.keys(current).length && keys.every(key => Object.hasOwn(current, key) && JSON.stringify(current[key]) === JSON.stringify(next[key]));
}

export function getModelFormValues(model: NodeMediaModel, values: Record<string, unknown>, updates: Record<string, unknown> = {}) {
  const fields = new Map<string, Rule>();
  collectFields(formCreate.copyRules(model.rules ?? []), fields);
  for (const [field, value] of Object.entries(updates)) {
    const rule = fields.get(field);
    if (!rule) throw new Error(`当前模型不支持自定义配置 ${field}，请查看 getConfig 返回的模型 rules`);
    assertFieldValue(field, rule, value);
  }
  const nextValues = { ...values, ...updates };
  return Object.fromEntries([...fields].map(([field, rule]) => [field, Object.hasOwn(nextValues, field) ? nextValues[field] : rule.value]));
}

const valueKinds: Record<string, string> = { input: "string", inputnumber: "number" };

function valueKind(value: unknown) {
  return Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
}

// 只校验调用方传入的新值，类型不对直接报错，不替调用方把 "1" 转成 1。
function assertFieldValue(field: string, rule: Rule, value: unknown) {
  const type = String(rule.type ?? "").toLowerCase();
  const options = type === "switch" ? [rule.props?.activeValue ?? true, rule.props?.inactiveValue ?? false]
    : Array.isArray(rule.options) ? rule.options.map(option => option?.value) : undefined;
  if (options) {
    const multiple = type === "checkbox" || rule.props?.multiple === true;
    if (multiple ? Array.isArray(value) && value.every(item => options.includes(item)) : options.includes(value)) return;
    throw new Error(`自定义配置 ${field} 须为${multiple ? "数组，元素取自" : "以下取值之一"}：${JSON.stringify(options)}，收到 ${JSON.stringify(value)}`);
  }
  // 清空的输入框、数字框取值为 null，允许传 null 清空。
  const expected = valueKinds[type] ?? (rule.value === undefined || rule.value === null ? undefined : valueKind(rule.value));
  if (expected && value !== null && valueKind(value) !== expected) throw new Error(`自定义配置 ${field} 须为 ${expected} 类型，收到 ${JSON.stringify(value)}`);
}

/** 新建节点沿用上次手动选择的模型和参数；fields 为要记住的参数，模型表单 other 一并记住。 */
export function useModelMemory<T extends { model: string; other: Record<string, unknown> }>(
  type: string,
  data: Ref<T>,
  fields: (keyof T & string)[],
  options?: { shouldSkip?: () => boolean }
) {
  const memory = useNodeModelMemory(type);
  const values = data as unknown as Ref<Record<string, unknown>>;
  return {
    // 记住的模型已不可用时回退到 fallback 和节点默认参数；返回是否已应用（协作/快照恢复期间跳过）。
    apply(models: readonly NodeMediaModel[], fallback?: NodeMediaModel) {
      if (options?.shouldSkip?.()) return false;
      const saved = memory.get();
      const choice = typeof saved.model === "string" ? findNodeModel(models, saved.model) : undefined;
      if (!choice) {
        data.value.model = fallback ? getNodeModelKey(fallback) : "";
        return true;
      }
      // 模型记忆初始化修改 ratio 时，同步更新已有 followActual/aspect 比例锁的 ratio，避免引导图或替换图锁定失效。
      if (fields.includes("ratio") && Object.hasOwn(saved, "ratio") && Object.hasOwn(values.value, "ratioOverride")) {
        const synced = syncRatioOverride(values.value.ratioOverride, values.value.ratio, saved.ratio);
        if (synced) values.value.ratioOverride = synced;
      }
      // 先写参数再切模型，由节点按模型能力回退不支持的取值；切换模型会重置模型表单，之后再写回。
      for (const field of fields) if (Object.hasOwn(saved, field)) values.value[field] = saved[field];
      data.value.model = getNodeModelKey(choice);
      const other = saved.other;
      if (other && typeof other === "object" && !Array.isArray(other)) data.value.other = getModelFormValues(choice, other as Record<string, unknown>);
      return true;
    },
    remember() {
      if (data.value.model) memory.set(Object.fromEntries(["model", "other", ...fields].map(field => [field, values.value[field]])));
    },
  };
}

export function useImageModelForm(
  data: Ref<{ model: string; other: Record<string, unknown>; size: string; ratio: string }>,
  model: Ref<NodeMediaModel | undefined>,
  options?: { shouldSkip?: () => boolean; shouldNormalize?: () => boolean; onRatioAutoChange?: (ratio: string) => void }
) {
  useModelForm(data, model, options);
  const sizeOptions = computed(() => model.value?.imageSizes?.length ? model.value.imageSizes : ["2K"]);
  const ratioOptions = computed(() => model.value?.imageRatios?.length ? model.value.imageRatios : ["16:9"]);
  function normalize(choice = model.value) {
    if (!choice || options?.shouldSkip?.()) return;
    // ACT: 现有分辨率使用 K 单位；出现其他单位时再统一换算，未知名称排在数值选项之后。
    if (!sizeOptions.value.includes(data.value.size)) data.value.size = sizeOptions.value.toSorted((left, right) =>
      (Number.parseFloat(left) || Infinity) - (Number.parseFloat(right) || Infinity)
    )[0]!;
    if (!ratioOptions.value.includes(data.value.ratio)) {
      const nextRatio = ratioOptions.value.includes("16:9") ? "16:9" : ratioOptions.value[0]!;
      if (options?.onRatioAutoChange) options.onRatioAutoChange(nextRatio);
      else data.value.ratio = nextRatio;
    }
  }
  watch(model, choice => normalize(choice), { flush: "sync" });
  const normalizeTrigger = options?.shouldNormalize ?? options?.shouldSkip;
  if (normalizeTrigger) {
    // 仅在撤销/重做结束后执行能力归一化，避免协作同步接收远端快照后改写并回发。
    watch(normalizeTrigger, (skip, wasSkip) => {
      if (wasSkip && !skip) normalize();
    }, { flush: "sync" });
  }
  return { sizeOptions, ratioOptions };
}

function collectFields(rules: unknown, fields: Map<string, Rule>) {
  if (!Array.isArray(rules)) return;
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    const item = rule as Rule;
    if (typeof item.field === "string") fields.set(item.field, item);
    collectFields(item.children, fields);
    if (Array.isArray(item.control)) {
      for (const control of item.control) collectFields(control?.rule, fields);
    }
  }
}
