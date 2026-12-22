<template>
  <div class="providerList">
    <div class="itemList">
      <toonflowProviderCard scope="media" :provider="providers.find(item => item.id === 'toonflow')">
        <template #actions><providerCostSettings providerId="toonflow" providerLabel="Toonflow" /></template>
      </toonflowProviderCard>
      <el-card v-for="item in visibleProviders" :key="item.fileName" class="providerItem" shadow="never">
        <div class="providerHeader">
          <div v-if="item.icon" class="providerMark" aria-hidden="true">
            <img class="providerLogo" :src="item.icon" alt="" />
          </div>
          <div class="providerInfo">
            <div class="providerHeading">
              <el-text class="providerName" tag="strong">{{ item.label }}</el-text>
              <el-tag size="small" type="info" effect="plain">第三方</el-tag>
            </div>
            <el-text class="providerId" size="small" type="info" :title="item.fileName">{{ item.fileName }}</el-text>
          </div>
          <providerSwitch v-if="!item.loadError" scope="media" :providerId="item.id" :label="item.label" />
        </div>
        <el-alert v-if="item.loadError" :title="item.loadError" type="error" :closable="false" showIcon />
        <div class="providerFooter">
          <div class="providerMeta">
            <el-tag v-if="item.version" size="small" type="info" effect="plain">v{{ item.version }}</el-tag>
            <el-tag v-if="updateVersion(item)" size="small" type="warning" effect="plain">可更新至 v{{ updateVersion(item) }}</el-tag>
            <el-text size="small" type="info">{{ item.models.length }} 个模型</el-text>
          </div>
          <el-space class="itemActions" wrap>
            <providerCostSettings v-if="!item.loadError" :key="item.id" :providerId="item.id" :providerLabel="item.label" />
            <el-popconfirm v-if="updateVersion(item)" title="更新会替换供应商代码，连接配置和已获取的模型会保留。确定更新？" width="280" confirmButtonText="更新" cancelButtonText="取消" @confirm="updateProvider(item)">
              <template #reference><el-button text type="warning" :icon="IconArrowUp" :loading="upgradingFile === item.fileName" :disabled="busy || !item.revision">更新</el-button></template>
            </el-popconfirm>
            <el-button v-if="item.modelsUrl" text :icon="IconDownload" :loading="fetchingFile === item.fileName" :disabled="busy || !!item.loadError || !item.revision" @click="fetchModels(item)">获取模型</el-button>
            <el-button text :icon="IconPencil" :disabled="busy || !!item.loadError" @click="editProvider(item)">编辑模型</el-button>
            <el-button text :icon="IconCode" :disabled="busy || !item.revision" @click="editProviderCode(item)">编辑代码</el-button>
            <el-popconfirm title="确定删除此供应商及其模型？" confirmButtonText="删除" cancelButtonText="取消" @confirm="deleteProvider(item)">
              <template #reference><el-button text type="danger" :icon="IconTrash" :loading="deletingFile === item.fileName" :disabled="busy || !item.revision">删除</el-button></template>
            </el-popconfirm>
          </el-space>
        </div>
      </el-card>
    </div>
    <div class="providerActions">
      <el-button :icon="IconRefresh" :loading="checkingUpdates || updatingAll" :disabled="busy" @click="updateProviders">更新供应商配置</el-button>
      <el-text v-if="hasProviderUpdates" type="warning">发现供应商配置有新版</el-text>
      <el-button class="addButton" :icon="IconPlus" @click="openAdd">添加供应商</el-button>
    </div>
    <component :is="mediaProviderDialog" v-model="providerDialogVisible" :provider="editingSourceProvider" @added="saveProviderItem" @saved="saveProviderItem" />
    <component :is="editProviderDialog" v-model="editorVisible" :provider="editingProvider" @saved="saveProviderItem" />
  </div>
</template>

<script setup lang="ts">
import { translate } from "@toonflow/i18n/vue";
import axios from "axios";
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, ref, shallowRef, type Component } from "vue";
import { ElMessage } from "element-plus";
import { IconPlus, IconPencil, IconTrash, IconDownload, IconCode, IconArrowUp, IconRefresh } from "@tabler/icons-vue";
import type { MediaProvider } from "@toonflow/provider-web/types";
import { saveSettings } from "@/stores/settings";
import { invalidateNodeModels } from "@toonflow/nodes-scaffold/nodeAi";
import toonflowProviderCard from "../../toonflowProviderCard.vue";
import providerCostSettings from "./providerCostSettings.vue";
import providerSwitch from "../../providerSwitch.vue";

defineProps<{ visible?: boolean }>();
const mediaProviderDialog = shallowRef<Component>();
const editProviderDialog = shallowRef<Component>();
const providers = ref<MediaProvider[]>([]);
const visibleProviders = computed(() => providers.value.filter(item => item.id !== "toonflow"));
const providerDialogVisible = ref(false);
const editorVisible = ref(false);
const editingProvider = ref<MediaProvider>();
const editingSourceProvider = ref<MediaProvider>();
const deletingFile = ref("");
const fetchingFile = ref("");
const upgradingFile = ref("");
const checkingUpdates = ref(false);
const updatingAll = ref(false);
const providerUpdates = ref<Record<string, { hasUpdate: boolean; latestVersion: string; notice: string }>>({});
const busy = computed(() => !!fetchingFile.value || !!deletingFile.value || !!upgradingFile.value || checkingUpdates.value || updatingAll.value);
const hasProviderUpdates = computed(() => Object.values(providerUpdates.value).some(item => item.hasUpdate));
let loadRequest = 0;

function refreshInstalled(event: WindowEventMap["toonflow:plugin-installed"]) {
  if (event.detail.type === "provider") void loadProviders();
}
onMounted(() => {
  void loadProviders().then(() => checkProviderUpdates());
  window.addEventListener("toonflow:plugin-installed", refreshInstalled);
});
onBeforeUnmount(() => {
  loadRequest++;
  window.removeEventListener("toonflow:plugin-installed", refreshInstalled);
});

async function loadProviders() {
  const request = ++loadRequest;
  try {
    const { data } = await axios.get<{ data: MediaProvider[] }>("/api/providers/media/list");
    if (request === loadRequest) providers.value = data.data;
  } catch (error) {
    if (request === loadRequest) ElMessage.error(axios.isAxiosError(error) ? error.response?.data?.message || error.message : "读取媒体供应商失败");
  }
}

function updateVersion(provider: MediaProvider) {
  const update = providerUpdates.value[provider.id];
  return update?.hasUpdate ? update.latestVersion : "";
}

async function checkProviderUpdates() {
  if (checkingUpdates.value) return;
  checkingUpdates.value = true;
  providerUpdates.value = {};
  try {
    const { data } = await axios.get<{ data: { id: string; hasUpdate: boolean; latestVersion: string; notice: string }[] }>("/api/providers/media/updates", { timeout: 25000 });
    providerUpdates.value = Object.fromEntries(data.data.map(item => [item.id, item]));
  } catch {
    // ACT: 检查更新失败时保持安静，供应商仍可正常使用。
  } finally {
    checkingUpdates.value = false;
  }
}

async function updateProviders() {
  if (checkingUpdates.value || updatingAll.value) return;
  await checkProviderUpdates();
  const targets = providers.value.filter(provider => providerUpdates.value[provider.id]?.hasUpdate);
  if (!targets.length) {
    ElMessage.info("供应商配置已是最新");
    return;
  }
  updatingAll.value = true;
  try {
    let updated = 0;
    for (const provider of targets) {
      const { data } = await axios.post<{ data: MediaProvider; message?: string }>("/api/providers/media/update", { id: provider.id }, { timeout: 30000 });
      if (!data.data) throw new Error(data.message || "更新供应商配置失败");
      saveProviderItem(data.data);
      updated++;
    }
    invalidateNodeModels("media");
    await checkProviderUpdates();
    ElMessage.success(`已更新 ${updated} 个供应商配置，建议重新获取模型`);
  } catch (error) {
    ElMessage.error(axios.isAxiosError(error) ? error.response?.data?.message || error.message : error instanceof Error ? error.message : "更新供应商配置失败，请重试");
  } finally {
    updatingAll.value = false;
  }
}

function openAdd() {
  mediaProviderDialog.value ??= defineAsyncComponent(() => import("./addCustomProviderDialog.vue"));
  editingSourceProvider.value = undefined;
  providerDialogVisible.value = true;
}

function editProviderCode(provider: MediaProvider) {
  if (provider.id === "toonflow" || busy.value || !provider.revision) return;
  openAdd();
  editingSourceProvider.value = provider;
}

function editProvider(provider: MediaProvider) {
  if (provider.id === "toonflow" || busy.value || provider.loadError) return;
  editProviderDialog.value ??= defineAsyncComponent(() => import("./editProviderDialog.vue"));
  editingProvider.value = provider;
  editorVisible.value = true;
}

async function fetchModels(provider: MediaProvider) {
  if (provider.id === "toonflow" || busy.value || !provider.modelsUrl || !provider.revision || provider.loadError) return;
  fetchingFile.value = provider.fileName;
  try {
    const { data } = await axios.post<{ code: number; data: MediaProvider; message: string }>("/api/providers/media/models", {
      fileName: provider.fileName, revision: provider.revision,
    }, { timeout: 35000 });
    if (data.code !== 200 || !data.data) throw new Error(data.message || "获取模型失败");
    saveProviderItem(data.data);
    invalidateNodeModels("media");
    ElMessage.success("模型列表已更新");
  } catch (error) {
    ElMessage.error(axios.isAxiosError(error) ? error.response?.data?.message || error.message : error instanceof Error ? error.message : "获取模型失败，请重试");
  } finally { fetchingFile.value = ""; }
}

async function updateProvider(provider: MediaProvider) {
  if (provider.id === "toonflow" || busy.value || !provider.revision || !updateVersion(provider)) return;
  upgradingFile.value = provider.fileName;
  try {
    const { data } = await axios.post<{ data: MediaProvider; message?: string }>("/api/providers/media/update", { id: provider.id }, { timeout: 30000 });
    if (!data.data) throw new Error(data.message || "更新失败，请重试");
    saveProviderItem(data.data);
    invalidateNodeModels("media");
    await checkProviderUpdates();
    ElMessage.success(`${data.data.label}已更新，已保留现有模型列表`);
  } catch (error) {
    ElMessage.error(axios.isAxiosError(error) ? error.response?.data?.message || error.message : error instanceof Error ? error.message : "更新失败，请重试");
  } finally { upgradingFile.value = ""; }
}

async function deleteProvider(provider: MediaProvider) {
  if (provider.id === "toonflow" || busy.value || !provider.revision) return;
  deletingFile.value = provider.fileName;
  let deleted = false;
  try {
    await axios.delete("/api/providers/media/delete", { data: { fileName: provider.fileName, revision: provider.revision } });
    deleted = true;
    loadRequest++;
    invalidateNodeModels("media");
    providers.value = providers.value.filter(item => item.fileName !== provider.fileName);
    await saveSettings(settings => {
      const configs = settings.mediaProviderConfigs;
      if (!configs || typeof configs !== "object" || Array.isArray(configs) || !Object.hasOwn(configs, provider.id)) return;
      const current = { ...configs } as Record<string, unknown>;
      delete current[provider.id];
      return { mediaProviderConfigs: current };
    });
  } catch (error) {
    const message = axios.isAxiosError(error) ? error.response?.data?.message || error.message : error instanceof Error ? error.message : translate("删除失败，请重试");
    ElMessage.error(deleted ? `供应商已删除，但相关连接配置清理失败：${message}` : message);
  } finally { deletingFile.value = ""; }
}

function saveProviderItem(provider: MediaProvider) {
  loadRequest++;
  const index = providers.value.findIndex(item => item.fileName === provider.fileName);
  if (index < 0) providers.value.push(provider);
  else providers.value.splice(index, 1, provider);
}
</script>

<style lang="scss" scoped src="@toonflow/provider-web/providerList.scss"></style>
