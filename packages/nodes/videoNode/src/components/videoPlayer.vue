<template>
  <div ref="root" class="videoPlayer" :class="{ editingFrame: hasFrameOverlay, playerActive: active && !readOnly, placeholderCover: !wanted && (!coverSrc || !coverAspect) }" :style="hasFrameOverlay ? { '--frameAspect': frameAspect } : undefined" :aria-busy="preparingPreview" @fullscreenchange="readFullscreen">
    <video
      v-if="wanted"
      ref="video"
      class="videoPreview"
      :class="{ posterHidden: coverSrc }"
      :src="playbackSrc"
      :poster="poster"
      playsinline
      preload="auto"
      draggable="false"
      :aria-label="label"
      @loadedmetadata="readMetadata"
      @durationchange="readLateDuration"
      @loadeddata="readPreview"
      @timeupdate="readPlaybackTime"
      @seeking="constrainSeek"
      @play="beginPlayback"
      @pause="handlePause"
      @ended="handleEnded"
      @volumechange="readVolume"
      @error="mediaError" />
    <div v-if="coverSrc" class="posterImage" :class="{ coverOverlay: wanted }" :style="coverStyle" aria-hidden="true" />
    <button
      v-if="!readOnly && !active && src && !isDragging"
      type="button"
      class="playOverlayButton nodrag nopan"
      aria-label="播放视频"
      title="播放"
      @pointerdown.stop
      @mousedown.stop
      @dblclick.stop
      @click.stop="activate(true)">
      <icon-player-play :size="20" aria-hidden="true" />
    </button>
    <div v-if="hasFrameOverlay && ready && video" class="overlayViewport"><slot name="frameOverlay" :video="video" /></div>
    <div v-if="preparingPreview || previewError" class="previewStatus" role="status">
      {{ preparingPreview ? "正在生成兼容预览…" : previewError }}
    </div>
    <div v-if="controlsWanted" v-show="!fullscreen" class="playerControls nodrag nopan nowheel" @pointerdown.stop @mousedown.stop @dblclick.stop @keydown.stop>
      <el-button class="playerButton playButton" text circle :icon="playing ? IconPlayerPause : IconPlayerPlay" :disabled="!ready" :aria-label="playing ? '暂停视频' : '播放视频'" :title="playing ? '暂停' : '播放'" @click="togglePlayback" />
      <span class="currentTime" :title="`${formatTime(currentTime)} / ${formatTime(duration)}`">{{ formatTime(currentTime) }}</span>
      <!-- ACT: 画布上每个播放器都挂着弹层；常驻会在预览挂载时逐个测量参考元素并强制整页布局，改为打开时才创建。 -->
      <el-slider class="progressSlider" :persistent="false" :modelValue="currentTime" :min="playRange?.start ?? 0" :max="playRange?.end ?? (duration || 1)" :step="0.01" :disabled="!ready || !duration" :formatTooltip="value => `${formatTime(value)} / ${formatTime(duration)}`" :formatValueText="formatTime" aria-label="视频播放进度" @input="seek" />
      <span class="durationLabel">{{ formatTime(duration) }}</span>
      <div class="volumeControl">
        <el-popover trigger="hover" placement="top" :persistent="false" :width="40" :teleported="!hasFrameOverlay" :popperStyle="{ minWidth: '40px', padding: '8px 0', borderRadius: 'var(--el-border-radius-base)' }" :showArrow="false" :showAfter="80" :hideAfter="150" :disabled="!ready">
          <template #reference>
            <el-button class="playerButton volumeButton" text circle :icon="muted || !volume ? IconVolumeOff : IconVolume" :disabled="!ready" :aria-pressed="muted || !volume" :aria-label="muted || !volume ? '取消静音' : '静音视频'" title="音量 · 点击切换静音" @click="toggleMute" />
          </template>
          <div class="volumePanel nodrag nopan nowheel" @pointerdown.stop @mousedown.stop @dblclick.stop @keydown.stop>
            <span class="volumeValue">{{ muted ? 0 : volume }}%</span>
            <el-slider class="volumeSlider" :modelValue="muted ? 0 : volume" vertical height="60px" :min="0" :max="100" :showTooltip="false" aria-label="视频音量" @input="setVolume" />
          </div>
        </el-popover>
      </div>
      <el-dropdown v-if="!readOnly && files" class="captureMenu" trigger="click" placement="top-end" :persistent="false" :disabled="!ready || capturing" @visibleChange="captureMenuVisible = $event" @command="captureFrame">
        <el-button class="playerButton" text circle :icon="IconPhotoScan" :loading="capturing" :disabled="!ready || capturing" :aria-expanded="captureMenuVisible" aria-label="截取视频帧" title="截取视频帧" />
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item command="current" :icon="IconPhotoScan">截取当前帧</el-dropdown-item>
            <el-dropdown-item command="first" :icon="IconPlayerSkipBack">截取首帧</el-dropdown-item>
            <el-dropdown-item command="last" :icon="IconPlayerSkipForward">截取尾帧</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
      <el-button v-if="hostPlayer && !hasFrameOverlay" class="playerButton fullscreenButton" text circle :icon="IconMaximize" :disabled="!ready" aria-label="全屏视频" title="全屏" @click="enterFullscreen" />
    </div>
    <div v-if="fullscreen && hostPlayer" class="fullscreenView nodrag nopan nowheel" @pointerdown.stop @mousedown.stop @dblclick.stop @keydown.stop @contextmenu.stop>
      <component :is="hostPlayer" ref="fullscreenPlayer" :src="playbackSrc" :label="label" :startTime="handoff.time" :autoplay="handoff.playing" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, useSlots, watch, type Component, type ComponentPublicInstance } from "vue";
import { useNode, useVueFlow } from "@vue-flow/core";
import { ElButton, ElDropdown, ElDropdownMenu, ElDropdownItem, ElMessage, ElPopover, ElSlider } from "element-plus";
import { IconPlayerPlay, IconPlayerPause, IconVolume, IconVolumeOff, IconPhotoScan, IconPlayerSkipBack, IconPlayerSkipForward, IconMaximize } from "@tabler/icons-vue";
import { startNodeTiming, calcDefaultMediaWidth, mediaChrome, titleBarHeight } from "@toonflow/nodes-scaffold/runtime";
import { useNodeFiles } from "@toonflow/nodes-scaffold/workspaceFiles";
import type { NodeMediaValue } from "@toonflow/nodes-scaffold/values";
import { useMediaPreview } from "@toonflow/node-shared/mediaPreview";
import { originalDemand, originalVideoCost, useMediaThumbnail, useNodeInViewport, useNodeVisible, useOriginalSlot } from "@toonflow/node-shared/mediaThumbnail";
import { thumbnailPath } from "@toonflow/node-shared/mediaTypes";
import { capturePoster } from "../posterCapture";

// file 是 src 对应的工作区文件，用于读取 512 档封面缩略图。eager/hoverPlaying 为兼容旧调用保留，画布模式下统一纯点播，不再因悬停、单选或缺失封面/尺寸挂载视频。
const { src, file, label = "节点视频", readOnly = false, audioGain, playRange } = defineProps<{ src: string; file?: NodeMediaValue; eager?: boolean; label?: string; readOnly?: boolean; audioGain?: number; hoverPlaying?: boolean; playRange?: { start: number; end: number } }>();
const emit = defineEmits<{ loadedmetadata: [event: Event]; ready: [ready: boolean] }>();
const hasFrameOverlay = !!useSlots().frameOverlay;
const root = ref<HTMLDivElement>();
const video = ref<HTMLVideoElement>();
// 全屏用宿主的全局播放器（倍速、设置等更完整的控件）：节点插件不能引用宿主组件，由宿主在应用入口提供；宿主没有提供时没有全屏。
const hostPlayer = inject<Component | undefined>("hostVideoPlayer", undefined);
const fullscreenPlayer = ref<ComponentPublicInstance & { getCurrentTime?: () => number | undefined }>();
// 进入全屏时交给宿主播放器的播放位置和播放状态。
const handoff = { time: 0, playing: false };
const frameAspect = ref(16 / 9);
const fullscreen = ref(false);
const ready = ref(false);
watch(ready, value => emit("ready", value), { immediate: true, flush: "sync" });
const poster = ref("");
const posterAspect = ref("");
const playing = ref(false);
const muted = ref(false);
const volume = ref(100);
let lastVolume = 100;
const currentTime = ref(0);
const duration = ref(0);
let metadataRead = false;
const capturing = ref(false);
const captureMenuVisible = ref(false);
const { src: playbackSrc, preparing: preparingPreview, error: previewError, handleError, handleLoaded } = useMediaPreview(() => src, "video");
// ACT: 只读预览挂载时不连接节点和工作区；从只读切换到编辑模式时重新挂载播放器。
const node = readOnly ? undefined : useNode().node;
const flow = readOnly ? undefined : useVueFlow();
const files = readOnly ? undefined : useNodeFiles();
const getCanvas = inject<(() => { id: string } | undefined) | undefined>("canvas", undefined);
const registerDragListener = readOnly ? undefined : inject<((nodeId: string, listener: (dragging: boolean) => void) => () => void) | undefined>("registerCanvasDragListener", undefined);
let captureController: AbortController | undefined;
// 画布视频纯点播化：平时 0 个 <video>、0 个控件 DOM，仅显示封面 <img>；用户点播才挂载且全局单活（播新的停旧的并卸载）。
const activeVideoKey = Symbol.for("toonflow.activeVideoPlayer");
type ActiveVideoSlot = { stop(): void };
const globalHost = globalThis as typeof globalThis & { [activeVideoKey]?: ActiveVideoSlot };
const videoPosterSize = 512;
const pauseRecycleDelay = 15_000;
const posterRetryDelays = [1500, 3000, 6000, 12000, 20000, 30000];
const posterQueueRetryDelays = [2000, 4000, 8000, 15000, 30000, 60000, 90000, 120000];
const maxPosterPendingRetries = 36;
const maxPosterFullRetries = 36;
const posterCooldownMs = 15_000;
const thumbnail = readOnly ? undefined : useMediaThumbnail(() => file);
const visible = readOnly ? undefined : useNodeVisible();
const inView = readOnly ? undefined : useNodeInViewport();
const isDragging = ref(false);
const active = ref(false);
const wanted = computed(() => readOnly || active.value);
const untouched = ref(true);
let pendingAutoPlay = false;
let pendingSeek: number | undefined;
let resumeTime: number | undefined;
let pauseRecycleTimer: ReturnType<typeof setTimeout> | undefined;
const mySlot: ActiveVideoSlot = { stop: () => deactivate() };
// 仅在画布视频激活时登记原文件额度，避免图片额度误判。
if (!readOnly) useOriginalSlot(() => active.value || fullscreen.value || playing.value ? originalDemand.pinned : 0, () => originalVideoCost);

function clearPauseRecycle() {
  if (pauseRecycleTimer !== undefined) {
    clearTimeout(pauseRecycleTimer);
    pauseRecycleTimer = undefined;
  }
}

function rememberResumeTime() {
  const source = video.value;
  const time = source?.currentTime ?? currentTime.value;
  if (source?.ended || (duration.value > 0 && time >= duration.value - 0.05)) {
    resumeTime = playRange?.start ?? 0;
    return;
  }
  if (Number.isFinite(time) && time > 0) resumeTime = time;
}

function schedulePauseRecycle() {
  if (readOnly || hasFrameOverlay || !active.value || playing.value || fullscreen.value || capturing.value || captureMenuVisible.value || preparingPreview.value) return;
  clearPauseRecycle();
  rememberResumeTime();
  pauseRecycleTimer = setTimeout(() => {
    pauseRecycleTimer = undefined;
    if (!active.value || playing.value || fullscreen.value || capturing.value || captureMenuVisible.value || preparingPreview.value) return;
    rememberResumeTime();
    deactivate();
  }, pauseRecycleDelay);
}

function activate(autoPlay = false) {
  if (readOnly) {
    if (autoPlay && video.value) void playVideo();
    return;
  }
  if (!src || isDragging.value) return;
  if (globalHost[activeVideoKey] && globalHost[activeVideoKey] !== mySlot) globalHost[activeVideoKey].stop();
  globalHost[activeVideoKey] = mySlot;
  clearPauseRecycle();
  if (!active.value && pendingSeek === undefined && resumeTime !== undefined && resumeTime > 0) {
    if (!playRange || (resumeTime >= playRange.start && resumeTime < playRange.end)) pendingSeek = resumeTime;
    resumeTime = undefined;
  }
  pendingAutoPlay ||= autoPlay;
  if (active.value) {
    if (autoPlay && ready.value && video.value) {
      pendingAutoPlay = false;
      void playVideo();
    }
    return;
  }
  active.value = true;
}

function deactivate() {
  if (globalHost[activeVideoKey] === mySlot) delete globalHost[activeVideoKey];
  clearPauseRecycle();
  pendingAutoPlay = false;
  pendingSeek = undefined;
  captureController?.abort();
  const source = video.value;
  if (source) source.pause();
  active.value = false;
  ready.value = false;
  playing.value = false;
  untouched.value = true;
  metadataRead = false;
  currentTime.value = 0;
  duration.value = 0;
  captureMenuVisible.value = false;
}

// 视频元素从页面移除后立即停止加载和解码，防止迟到事件误判就绪。
watch(video, (_current, previous) => {
  if (!previous) return;
  previous.pause();
  previous.removeAttribute("src");
  previous.load();
});

// 优先使用画布注入的零 MutationObserver 拖拽回调；独立环境退回 Vue Flow 事件，不创建节点级 MutationObserver。
if (!readOnly && node) {
  if (registerDragListener) {
    const unregister = registerDragListener(node.id, dragging => {
      isDragging.value = dragging;
      if (dragging && active.value) deactivate();
    });
    onBeforeUnmount(unregister);
  } else if (flow) {
    const stopStart = flow.onNodeDragStart(({ nodes }) => {
      if (!nodes.some(item => item.id === node.id)) return;
      isDragging.value = true;
      if (active.value) deactivate();
    });
    const stopEnd = flow.onNodeDragStop(({ nodes }) => {
      if (nodes.some(item => item.id === node.id)) isDragging.value = false;
    });
    onBeforeUnmount(() => { stopStart.off(); stopEnd.off(); });
  }
}
if (!readOnly && !hasFrameOverlay && (visible || inView)) {
  watch([() => visible?.value ?? true, () => inView?.value ?? true], ([near, onScreen]) => {
    if ((!near || !onScreen) && active.value && !fullscreen.value) {
      rememberResumeTime();
      deactivate();
    }
  });
}
watch([captureMenuVisible, capturing, preparingPreview], ([menuOpen, busy, transcoding]) => {
  if (menuOpen || busy || transcoding) clearPauseRecycle();
  else if (active.value && !playing.value && ready.value) schedulePauseRecycle();
});
onBeforeUnmount(deactivate);
// 控件 DOM 不锁存：停止/卸载后立即回收。
const controlsWanted = computed(() => readOnly || hasFrameOverlay || fullscreen.value || active.value);
// 视频就绪前或封面足够清晰且尚未播放定位时显示封面（用背景图避免触发外层 mediaNodePreview 尺寸监听）。
const coverSrc = computed(() => {
  if (!wanted.value || !ready.value || (thumbnail?.active.value && !thumbnail.coarse.value && untouched.value && !fullscreen.value)) {
    return thumbnail?.image.value?.src || poster.value || "";
  }
  return "";
});
// 只提供正在显示的已解码封面。点播、重拍和仅有 poster 地址时让宿主回退，不加载视频或截帧。
const registerDragImage = inject<((id: string, read: () => HTMLImageElement | undefined) => () => void) | undefined>("registerCanvasDragImage", undefined);
if (node && registerDragImage) onBeforeUnmount(registerDragImage(node.id, () => {
  const image = thumbnail?.image.value;
  return !wanted.value && !hasFrameOverlay && image?.src === coverSrc.value ? image : undefined;
}));
const coverAspect = computed(() => {
  const thumb = thumbnail?.image.value;
  if (thumb?.naturalWidth && thumb?.naturalHeight) return `${thumb.naturalWidth} / ${thumb.naturalHeight}`;
  return posterAspect.value;
});
const coverStyle = computed(() => ({
  backgroundImage: `url(${JSON.stringify(coverSrc.value)})`,
  ...(!wanted.value && coverAspect.value ? { aspectRatio: coverAspect.value } : {}),
}));

// 后台补齐历史封面后前端有限退避重试：pending/full 独立使用长队列退避（约 1 小时上限），普通失败 6 次停，永久失败或不可用立即停止，离屏或卸载取消。
if (!readOnly && thumbnail && files) {
  let retryPath = "";
  let retryCount = 0;
  let pendingRetryCount = 0;
  let fullRetryCount = 0;
  let retryExhausted = false;
  let retryPermanent = false;
  let lastAttemptAt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryController: AbortController | undefined;

  const stopPosterRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    retryController?.abort();
    retryController = undefined;
  };
  const resetPosterRetry = (path: string) => {
    stopPosterRetry();
    retryPath = path;
    retryCount = 0;
    pendingRetryCount = 0;
    fullRetryCount = 0;
    retryExhausted = false;
    retryPermanent = false;
    lastAttemptAt = 0;
  };

  watch([() => thumbnail.missing.value, () => thumbnail.image.value, () => visible?.value ?? true, () => file?.url, active], ([missing, image, shown, path, isActive], previous, onCleanup) => {
    onCleanup(stopPosterRetry);
    if (!path || path !== retryPath) resetPosterRetry(path ?? "");
    if (image) {
      resetPosterRetry(path ?? "");
      return;
    }
    if (!missing || !shown || !path || isActive || retryPermanent) return;
    const reentered = !!previous && !previous[2] && shown;
    if (retryExhausted) {
      if (!reentered || Date.now() - lastAttemptAt < posterCooldownMs) return;
      retryExhausted = false;
      retryCount = 0;
      pendingRetryCount = 0;
      fullRetryCount = 0;
    }
    let address = "";
    try { address = files.getWorkspaceFiles().thumbnailUrl?.(path, videoPosterSize) ?? ""; } catch { return; }
    if (!address) return;
    const schedule = () => {
      if (retryExhausted || retryPermanent || retryTimer !== undefined) return;
      const queueAttempts = pendingRetryCount + fullRetryCount;
      const delay = queueAttempts > 0
        ? posterQueueRetryDelays[Math.min(queueAttempts - 1, posterQueueRetryDelays.length - 1)]!
        : posterRetryDelays[Math.min(retryCount, posterRetryDelays.length - 1)]!;
      retryTimer = setTimeout(async () => {
        retryTimer = undefined;
        if (file?.url !== path || !thumbnail.missing.value || thumbnail.image.value || active.value || !(visible?.value ?? true)) return;
        lastAttemptAt = Date.now();
        const controller = retryController = new AbortController();
        const finish = startNodeTiming("posterRetry");
        try {
          const response = await fetch(address, { credentials: "same-origin", signal: controller.signal });
          if (controller.signal.aborted || file?.url !== path) return;
          if (response.ok) {
            await response.body?.cancel().catch(() => {});
            resetPosterRetry(path);
            thumbnail.reload();
            return;
          }
          if (response.status === 404) {
            const status = response.headers.get("X-Toonflow-Thumbnail-Status");
            if (status === "failed" || status === "unavailable" || status === "none") {
              startNodeTiming("posterStop")?.();
              retryPermanent = true;
              return;
            }
            if (status === "pending") {
              startNodeTiming("posterPending")?.();
              pendingRetryCount++;
              if (pendingRetryCount >= maxPosterPendingRetries) { retryExhausted = true; return; }
              schedule();
              return;
            }
            if (status === "full") {
              startNodeTiming("posterFull")?.();
              fullRetryCount++;
              if (fullRetryCount >= maxPosterFullRetries) { retryExhausted = true; return; }
              schedule();
              return;
            }
          }
          retryCount++;
          if (retryCount >= posterRetryDelays.length) { retryExhausted = true; return; }
          schedule();
        } catch {
          if (controller.signal.aborted || file?.url !== path) return;
          retryCount++;
          if (retryCount >= posterRetryDelays.length) { retryExhausted = true; return; }
          schedule();
        } finally {
          finish?.();
          if (retryController === controller) retryController = undefined;
        }
      }, delay);
    };
    schedule();
  }, { immediate: true });
  onBeforeUnmount(stopPosterRetry);
}

// 仅在用户主动点播且视频就绪后，若仍缺封面则顺便补写 512 档封面；绝不因缺封面 eager 加载视频。
let savedPoster = "";
function posterPending() {
  return !!files && active.value && !!thumbnail?.missing.value && untouched.value && savedPoster !== file?.url;
}
if (thumbnail && files) watch([thumbnail.missing, ready], async ([, loaded]) => {
  const source = video.value;
  const path = file?.url;
  const capturedSrc = src;
  if (!loaded || !source || !path || !capturedSrc || !posterPending()) return;
  savedPoster = path;
  try {
    const scale = Math.min(1, videoPosterSize / Math.max(source.videoWidth, source.videoHeight));
    const blob = await capturePoster(source, Math.max(1, Math.round(source.videoWidth * scale)), Math.max(1, Math.round(source.videoHeight * scale)));
    if (!blob || !active.value || file?.url !== path || src !== capturedSrc || video.value !== source) return;
    await files.getWorkspaceFiles().write(thumbnailPath(path, videoPosterSize), blob);
    if (file?.url === path && src === capturedSrc) thumbnail.reload();
  } catch (error) {
    // 封面只用于画布缩小时的显示；保存失败（只读、空间已满）时继续正常播放。
    console.warn("视频封面保存失败", error);
  }
});

watch(() => getCanvas?.()?.id, () => captureController?.abort(), { flush: "sync" });
watch(() => readOnly, value => { if (value) captureController?.abort(); }, { flush: "sync" });
watch([() => src, () => file?.url], () => {
  if (!readOnly && active.value) deactivate();
  resumeTime = undefined;
  savedPoster = "";
  poster.value = "";
  posterAspect.value = "";
  captureController?.abort();
  metadataRead = false;
  ready.value = false;
  playing.value = false;
  untouched.value = true;
  currentTime.value = 0;
  duration.value = 0;
}, { flush: "sync" });
// 兼容预览 Blob 切换不卸载当前点播播放器，保留 pendingAutoPlay、pendingSeek 与封面状态。
watch(playbackSrc, () => {
  captureController?.abort();
  metadataRead = false;
  ready.value = false;
  playing.value = false;
  currentTime.value = 0;
  duration.value = 0;
}, { flush: "sync" });
watch(ready, loaded => {
  if (!loaded) return;
  if (pendingSeek !== undefined) {
    const target = pendingSeek;
    pendingSeek = undefined;
    seek(target);
  }
  if (pendingAutoPlay) {
    pendingAutoPlay = false;
    void playVideo();
  } else if (!playing.value) {
    schedulePauseRecycle();
  }
});
onBeforeUnmount(() => captureController?.abort());

// 全屏的是播放器自己的容器，里面换成宿主播放器接着当前位置播放；这里的视频先暂停，退出时把看到的位置带回来。
// 容器真正进入全屏后才换：有的环境里全屏请求既不成功也不报错，提前换会让宿主播放器留在节点的小框里退不出去。
async function enterFullscreen() {
  if (!hostPlayer || !root.value || !playbackSrc.value) return;
  try {
    await root.value.requestFullscreen();
  } catch {
    ElMessage.error("无法进入视频全屏");
  }
}

function readFullscreen() {
  const activeState = !!root.value?.matches(":fullscreen");
  if (activeState === fullscreen.value) return;
  const source = video.value;
  if (activeState) {
    handoff.time = source?.currentTime ?? currentTime.value;
    handoff.playing = !!source && !source.paused;
    source?.pause();
  }
  const time = activeState ? 0 : fullscreenPlayer.value?.getCurrentTime?.();
  fullscreen.value = activeState;
  if (time && video.value) seek(time);
  else if (time) currentTime.value = time;
}
// 宿主播放器的快捷键（空格、方向键）在它自己获得焦点后才生效。
watch(fullscreenPlayer, player => (player?.$el as HTMLElement | undefined)?.focus({ preventScroll: true }));

// getCurrentTime 直接读取视频元素，供外部逐帧跟随进度；currentTime 只在 timeupdate 时更新，间隔较粗。
defineExpose({ enterFullscreen, ready, capturing, captureFrame, seek, playVideo, playing, pause: () => video.value?.pause(), stop: deactivate, previewSrc: playbackSrc, getCurrentTime: () => video.value?.currentTime ?? currentTime.value });

function constrainSeek() {
  const source = video.value;
  if (!source || !playRange) return;
  if (source.currentTime < playRange.start || source.currentTime > playRange.end) seek(source.currentTime);
}

function beginPlayback() {
  clearPauseRecycle();
  playing.value = true;
  untouched.value = false;
  if (playRange && video.value && (video.value.currentTime < playRange.start || video.value.currentTime >= playRange.end)) seek(playRange.start);
}

function handlePause() {
  playing.value = false;
  rememberResumeTime();
  schedulePauseRecycle();
}

function handleEnded() {
  playing.value = false;
  if (!readOnly && !hasFrameOverlay && !fullscreen.value) {
    resumeTime = playRange?.start ?? 0;
    deactivate();
  }
}

function readPlaybackTime() {
  const source = video.value;
  if (!source) return;
  if (playRange && !source.paused && source.currentTime >= playRange.end) {
    source.pause();
    if (!readOnly && !hasFrameOverlay && !fullscreen.value) {
      resumeTime = playRange.start;
      deactivate();
      return;
    }
    seek(playRange.end);
  }
  currentTime.value = source.currentTime;
}

watch([() => playRange, playing, currentTime], ([range, active], _, cleanup) => {
  if (!range || !active || !video.value) return;
  const timer = window.setTimeout(readPlaybackTime, Math.max(16, (range.end - video.value.currentTime) * 1000 / (video.value.playbackRate || 1)));
  cleanup(() => window.clearTimeout(timer));
});

function formatTime(value: number) {
  const seconds = Math.floor(Number.isFinite(value) ? Math.max(0, value) : 0);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function readMetadata(event: Event) {
  const source = event.currentTarget as HTMLVideoElement;
  if (source !== video.value || !playbackSrc.value) return;
  const expected = new URL(playbackSrc.value, document.baseURI).href;
  if (source.currentSrc && source.currentSrc !== expected && source.currentSrc !== playbackSrc.value) return;
  metadataRead = true;
  if (source.videoWidth && source.videoHeight) frameAspect.value = source.videoWidth / source.videoHeight;
  const value = source.duration ?? 0;
  duration.value = Number.isFinite(value) ? value : 0;
  emit("loadedmetadata", event);
}

function readLateDuration(event: Event) {
  const length = video.value?.duration;
  if (metadataRead && !duration.value && length && Number.isFinite(length)) readMetadata(event);
}

function readPreview(event: Event) {
  const source = event.currentTarget as HTMLVideoElement;
  // 已经放掉的视频元素迟到的事件不改这里的状态。
  if (source !== video.value) return;
  if (!handleLoaded(event)) { ready.value = false; source.pause(); return; }
  ready.value = true;
  previewError.value = "";
  // 视频有封面缩略图可用时不再另外生成：这里要在主线程同步读回一帧并编码，每个视频要几十毫秒，而且每次加载都要做一遍。
  if (poster.value || thumbnail?.supported.value) return;
  try {
    const canvas = document.createElement("canvas");
    // ACT: 复用已解码帧，封面最长边限制为 512px；更高清画面由视频播放提供。
    const scale = Math.min(1, videoPosterSize / Math.max(source.videoWidth, source.videoHeight));
    canvas.width = Math.max(1, Math.round(source.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(source.videoHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    poster.value = canvas.toDataURL("image/jpeg", 0.8);
    posterAspect.value = `${source.videoWidth} / ${source.videoHeight}`;
  } catch (error) {
    console.warn("视频封面生成失败", error);
  }
}

function mediaError(event: Event) {
  if (!playbackSrc.value || !video.value) return;
  const expected = new URL(playbackSrc.value, document.baseURI).href;
  if (video.value.currentSrc !== expected && video.value.currentSrc !== playbackSrc.value) return;
  const wasPlaying = playing.value;
  const resumePos = currentTime.value;
  ready.value = false;
  playing.value = false;
  if ([3, 4].includes(video.value?.error?.code ?? 0)) {
    handleError(event);
    if (preparingPreview.value) {
      if (wasPlaying) pendingAutoPlay = true;
      if (resumePos > 0 && pendingSeek === undefined) pendingSeek = resumePos;
    }
  } else previewError.value = "无法预览该视频";
}

async function playVideo() {
  if (!readOnly && !active.value) {
    activate(true);
    return;
  }
  const source = video.value;
  if (!source || !ready.value) {
    pendingAutoPlay = true;
    return;
  }
  clearPauseRecycle();
  try {
    await source.play();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    ElMessage.error("视频播放失败");
  }
}

function togglePlayback() {
  if (!readOnly && !active.value) {
    activate(true);
    return;
  }
  if (playing.value) video.value?.pause();
  else void playVideo();
}

function seek(value: number | number[]) {
  const time = Number(value);
  if (!Number.isFinite(time)) return;
  if (!readOnly && !active.value) {
    if (!src || isDragging.value) return;
    pendingSeek = time;
    activate(false);
    return;
  }
  if (!video.value || !ready.value) {
    pendingSeek = time;
    return;
  }
  untouched.value = false;
  const maxTime = playRange?.end ?? (duration.value || Number.POSITIVE_INFINITY);
  video.value.currentTime = Math.min(maxTime, Math.max(playRange?.start ?? 0, time));
  currentTime.value = video.value.currentTime;
  resumeTime = video.value.currentTime;
  if (!playing.value) schedulePauseRecycle();
}

function readVolume() {
  if (!video.value) return;
  if (audioGain === undefined) volume.value = Math.round(video.value.volume * 100);
  muted.value = video.value.muted;
  if (volume.value > 0) lastVolume = volume.value;
}

function applyVolume() {
  if (video.value) video.value.volume = volume.value / 100 * Math.max(0, Math.min(1, audioGain ?? 1));
}
watch([video, () => audioGain], ([el], [before]) => {
  if (!el) return;
  // 放掉后重新加载的视频元素沿用之前的静音和音量。
  if (el !== before) el.muted = muted.value;
  applyVolume();
});

function setVolume(value: number | number[]) {
  if (!video.value || typeof value !== "number" || !Number.isFinite(value)) return;
  volume.value = Math.min(100, Math.max(0, value));
  applyVolume();
  video.value.muted = volume.value === 0;
  readVolume();
}

function toggleMute() {
  if (!video.value) return;
  const silent = video.value.muted || volume.value === 0;
  if (volume.value === 0) { volume.value = lastVolume; applyVolume(); }
  video.value.muted = !silent;
  readVolume();
}

function loadFrame(source: HTMLVideoElement, time: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => finish(new Error("视频帧读取超时")), 15000);
    function finish(error?: unknown) {
      clearTimeout(timer);
      source.onloadeddata = null;
      source.onseeked = null;
      source.onerror = null;
      signal.removeEventListener("abort", abort);
      error ? reject(error) : resolve();
    }
    function abort() { finish(signal.reason); }
    source.onloadeddata = () => {
      if (time === 0) finish();
      else source.currentTime = time;
    };
    source.onseeked = () => finish();
    source.onerror = () => finish(new Error("无法读取视频帧"));
    signal.addEventListener("abort", abort, { once: true });
    source.src = playbackSrc.value;
    source.load();
    if (signal.aborted) abort();
  });
}

async function captureFrame(command: "current" | "first" | "last") {
  if (readOnly || !node || !flow || !files || !video.value || !ready.value || capturing.value) return;
  const { addNodes, findNode, getNodes, nodeTypes } = flow;
  if (!nodeTypes?.value?.["remote-imageNode"]) return void ElMessage.error("请先启用图片节点插件");
  capturing.value = true;
  const controller = captureController = new AbortController();
  const id = crypto.randomUUID();
  let frameVideo: HTMLVideoElement | undefined;
  let uploadStarted = false;
  let committed = false;
  let workspace: ReturnType<NonNullable<typeof files>["getWorkspaceFiles"]> | undefined;
  try {
    let source = video.value;
    if (command !== "current") {
      frameVideo = document.createElement("video");
      frameVideo.muted = true;
      frameVideo.preload = "auto";
      // 用独立视频解码首尾帧，不改变播放器当前进度；尾帧定位到结束前。
      await loadFrame(frameVideo, command === "first" ? 0 : Math.max(0, duration.value - 0.001), controller.signal);
      source = frameVideo;
    }
    controller.signal.throwIfAborted();
    const canvas = document.createElement("canvas");
    canvas.width = source.videoWidth;
    canvas.height = source.videoHeight;
    const context = canvas.getContext("2d");
    if (!context || !canvas.width || !canvas.height) throw new Error("视频帧尚未就绪");
    context.drawImage(source, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error("截图生成失败")), "image/png"));
    controller.signal.throwIfAborted();
    const frameLabel = { current: "当前帧", first: "首帧", last: "尾帧" }[command];
    const name = `${node.data.label || label} · ${frameLabel}`;
    if (findNode(node.id) !== node) throw new Error("画布节点已变化，请重新截帧");
    workspace = files.getWorkspaceFiles();
    uploadStarted = true;
    const path = await files.uploadFile(id, new File([blob], "frame.png", { type: "image/png" }));
    controller.signal.throwIfAborted();
    if (findNode(node.id) !== node || !nodeTypes?.value?.["remote-imageNode"]) throw new Error("画布节点已变化，请重新截帧");
    const x = node.computedPosition.x + node.dimensions.width + 40;
    let y = node.computedPosition.y;
    const aspect = canvas.width / canvas.height;
    const width = calcDefaultMediaWidth(aspect);
    const height = (width - mediaChrome) / aspect + mediaChrome + titleBarHeight;
    for (const other of [...getNodes.value].sort((a, b) => a.computedPosition.y - b.computedPosition.y)) {
      const position = other.computedPosition;
      if (position.x < x + width && position.x + other.dimensions.width > x && position.y < y + height && position.y + other.dimensions.height > y) y = position.y + other.dimensions.height + 24;
    }
    addNodes({
      id,
      type: "remote-imageNode",
      position: { x, y },
      data: {
        label: name,
        mediaSize: { url: path, width: canvas.width, height: canvas.height },
        outputs: { image: { dataType: "IMAGE", value: { url: path, mimeType: "image/png" } } },
      },
    });
    committed = true;
    ElMessage.success("已截取为图片节点");
  } catch (error) {
    if (!controller.signal.aborted) ElMessage.error(error instanceof Error ? error.message : "截帧失败");
  } finally {
    if (frameVideo) { frameVideo.removeAttribute("src"); frameVideo.load(); }
    if (uploadStarted && !committed) {
      await workspace!.remove(`assets/${id}`, true).catch(error => {
        if (error?.response?.data?.data?.code !== "ENOENT") ElMessage.error("截帧中断，临时图片清理失败");
      });
    }
    capturing.value = false;
    captureController = undefined;
  }
}
</script>

<style scoped lang="scss">
.videoPlayer {
  position: relative;
  width: 100%;
  height: var(--nodeMediaHeight, auto);
  min-width: 0;
  min-height: 0;
  border-radius: var(--ui-radius-large);
  background: var(--uiHover);
  cursor: grab;

  &.playerActive,
  &.editingFrame {
    container-type: inline-size;
  }
  &.placeholderCover {
    min-height: 144px;
    .nodeSkeleton.resized & { min-height: 0; }
  }

  &:active { cursor: grabbing; }
  &:fullscreen {
    border-radius: 0;
    background: #000;
  }
  .fullscreenView {
    position: absolute;
    inset: 0;
    z-index: 1;
    // 宿主播放器的根元素也叫 videoPlayer，会套上上面给本组件根元素的样式：复位成铺满全屏。
    > .videoPlayer {
      height: 100%;
      border-radius: 0;
      background: #000;
      cursor: default;
    }
  }
  .previewStatus {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    padding: 16px;
    border-radius: inherit;
    background: var(--uiHover);
    color: var(--el-text-color-regular);
    font-size: 12px;
    text-align: center;
    overflow: auto;
  }
  .videoPreview {
    display: block;
    width: 100%;
    height: var(--nodeMediaHeight, auto);
    max-height: var(--nodeMediaHeight, 240px);
    object-fit: contain;
    border-radius: inherit;
    pointer-events: none;

    // 仍占位并保持加载状态，只是不绘制。
    &.posterHidden { visibility: hidden; }
  }
  .posterImage {
    display: block;
    width: 100%;
    height: var(--nodeMediaHeight, auto);
    max-height: var(--nodeMediaHeight, 240px);
    border-radius: inherit;
    background: center / contain no-repeat;
    pointer-events: none;

    &.coverOverlay {
      position: absolute;
      inset: 0;
      height: 100%;
      max-height: none;
    }
  }
  .playOverlayButton {
    position: absolute;
    top: 50%;
    left: 50%;
    z-index: 1;
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: rgb(0 0 0 / 55%);
    color: #fff;
    transform: translate(-50%, -50%);
    cursor: pointer;

    &:hover { background: rgb(0 0 0 / 72%); }
    &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
  }
  .playerControls {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 8px 4px 4px;
    border-radius: 0 0 var(--ui-radius-large) var(--ui-radius-large);
    // 悬停控件叠在画面上，用半透明底承托时间和图标，不采样背后的视频。
    background: color-mix(in srgb, var(--uiSurface) 86%, transparent);
    color: var(--el-text-color-primary);
    cursor: default;
    opacity: 0;
    pointer-events: none;
    transition: opacity 120ms ease;

    .playerButton {
      flex: none;
      width: 28px;
      height: 28px;
      margin: 0;
      padding: 0;
      font-size: 15px;
      &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
    }
    .volumeControl .volumeButton { color: var(--el-text-color-regular); }
    .currentTime, .durationLabel {
      white-space: nowrap;
      font-size: 11px;
      line-height: 16px;
      font-variant-numeric: tabular-nums;
    }
    .durationLabel { color: var(--el-text-color-regular); }
    .progressSlider {
      flex: 1;
      min-width: 0;
      margin-inline: 4px;
      height: 16px;
      --el-slider-height: 2px;
      --el-slider-button-size: 8px;
      --el-slider-button-wrapper-size: 22px;

      :deep(.el-slider__button-wrapper) {
        top: 50%;
        display: grid;
        place-items: center;
        transform: translate(-50%, -50%);

        &::after { display: none; }
      }
    }

    @container (max-width: 230px) {
      gap: 0;
      padding-inline: 2px;
      .playerButton { width: 24px; height: 24px; }
      .currentTime, .durationLabel { font-size: 10px; }
    }
    @container (max-width: 200px) {
      .durationLabel { display: none; }
    }
    @container (max-width: 160px) {
      .currentTime { display: none; }
    }
    @media (prefers-reduced-motion: reduce) { transition: none; }
  }
  &:hover .playerControls, .playerControls:focus-within {
    opacity: 1;
    pointer-events: auto;
  }
  &.editingFrame {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    justify-items: center;
    height: auto;
    background: #101114;
    cursor: default;
    --frameMaxHeight: min(40dvh, 380px);
    .videoPreview, .overlayViewport {
      grid-area: 1 / 1;
      width: min(100%, calc(var(--frameMaxHeight) * var(--frameAspect)));
      height: auto;
      max-height: none;
      aspect-ratio: var(--frameAspect);
      border-radius: 0;
    }
    .overlayViewport { position: relative; }
    .previewStatus { grid-area: 1 / 1; }
    .playerControls {
      position: relative;
      inset: auto;
      grid-area: 2 / 1;
      justify-self: stretch;
      padding: 3px 8px;
      background: var(--el-fill-color-light);
      opacity: 1;
      pointer-events: auto;
    }
  }
}
.volumePanel {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding-bottom: 4px;

  .volumeValue { color: var(--el-text-color-secondary); font-size: 10px; line-height: 14px; font-variant-numeric: tabular-nums; }
  .volumeSlider {
    --el-slider-height: 2px;
    --el-slider-button-size: 8px;
    --el-slider-button-wrapper-size: 22px;

    :deep(.el-slider__button-wrapper) {
      left: 50%;
      display: grid;
      place-items: center;
      transform: translate(-50%, 50%);

      &::after { display: none; }
    }
  }
}
</style>
