import { createReadStream, lstat, mkdtemp, readFile, realpath, rm } from "@toonflow/file";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { isThumbnailName, thumbnailKind, thumbnailPath, thumbnailSizes } from "@toonflow/node-shared/mediaTypes";
import { clearFfmpegToolsCache, getAvailableFfmpegTools, isAvailableFfmpegToolsCachedMissing, mediaEnvironment } from "@/utils/ffmpeg";
import { isEnabled } from "@/utils/multiTenant/mode";
import { cloudStorageRoot } from "@/utils/storage";
import { writeWorkspaceFile } from "@/utils/workspace/files";
import { withWorkspaceWrite } from "@/utils/workspace/projects";

const videoPosterSize = 512;
const maxPosterQueue = 2048;
const maxVideoSizeConcurrency = 2;
const maxVideoSizeQueue = 2048;
const generating = new Map<string, Promise<string | Uint8Array | undefined>>();
// 不落盘的结果（原文件已经够小、无法解码）记在进程里，原文件没变就不再整份读取；条目只有路径和时间，过多时清空后重新判断。
const settled = new Map<string, { since: number; path: string | undefined }>();
const posterQueued = new Set<string>();
const posterFailed = new Map<string, number>();
const posterQueue: string[] = [];
let posterRunning = false;
const videoSizeCache = new Map<string, { since: number; size: { width: number; height: number } | undefined }>();
const videoSizeInFlight = new Map<string, Promise<{ width: number; height: number } | undefined>>();
let videoSizeRunning = 0;
const videoSizeWaiting: (() => void)[] = [];
// ACT: 同时缩放的图片按像素合计限额：每张都要把原文件整份读入并解码，PNG、WebP 解码时每像素约占 4～8 字节（JPEG 解码时就缩小，占得少）。
// 限额相当于两张 4800 万像素；单张超过限额的等其他缩放都结束后独自进行（2.5 亿像素的 PNG 约占 1GB），更多请求按先后排队。
const pixelBudget = 96_000_000;
let pixelsInFlight = 0;
const waiting: { pixels: number; start(): void }[] = [];

async function limit<T>(pixels: number, task: () => Promise<T>) {
  if (!waiting.length && (!pixelsInFlight || pixelsInFlight + pixels <= pixelBudget)) pixelsInFlight += pixels;
  else await new Promise<void>(start => waiting.push({ pixels, start }));
  try { return await task(); }
  finally {
    pixelsInFlight -= pixels;
    while (waiting.length && (!pixelsInFlight || pixelsInFlight + waiting[0]!.pixels <= pixelBudget)) {
      const next = waiting.shift()!;
      pixelsInFlight += next.pixels;
      next.start();
    }
  }
}

function find(path: string) {
  return lstat(path).then(info => info.isFile() ? info : undefined, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

// 文件被覆盖时修改时间更新，被改名或复制到这个位置时状态变更时间更新：两者都早于缩略图的修改时间才算没有过期。
function changedAt(info: { mtimeMs: number; ctimeMs: number }) {
  return Math.max(info.mtimeMs, info.ctimeMs);
}

// 尺寸和格式写在文件头里：先只读开头一段，文件头特别长（内嵌预览图、色彩配置）读不出来时再读整份；不是能解码的位图时返回 undefined。
// 超过 Bun 默认的像素上限（约 2.68 亿，与 Sharp 相同，防止伪造尺寸的图片撑爆内存）同样读不出。
async function readHeader(path: string) {
  for (const head of [true, false]) {
    const bytes = head ? await buffer(createReadStream(path, { start: 0, end: 65535 })) : await readFile(path);
    try {
      return await new Bun.Image(bytes).metadata();
    } catch (error) {
      if (!String((error as NodeJS.ErrnoException).code).startsWith("ERR_IMAGE_")) throw error;
    }
  }
}

async function createThumbnail(source: string, size: number) {
  // 先按文件头判断，排队时不占着整份原文件：实际内容是动图的保留原样，原文件不比这一档大多少时直接使用原文件，读不出的不做缩略图、由页面显示原文件。
  const header = await readHeader(source);
  if (!header || header.format === "gif") return undefined;
  if (Math.max(header.width, header.height) <= size * 1.25) return source;
  return limit(header.width * header.height, async () => {
    try {
      return await new Bun.Image(await readFile(source)).resize(size, size, { fit: "inside" }).webp({ quality: 82 }).bytes();
    } catch (error) {
      if (String((error as NodeJS.ErrnoException).code).startsWith("ERR_IMAGE_")) return undefined;
      throw error;
    }
  });
}

function isLocalSingleTenant() {
  return !isEnabled() && !cloudStorageRoot();
}

function runWithVideoSizeSlot<T>(task: () => Promise<T>): Promise<T | undefined> {
  if (videoSizeRunning >= maxVideoSizeConcurrency && videoSizeWaiting.length >= maxVideoSizeQueue) return Promise.resolve(undefined);
  const execute = async () => {
    videoSizeRunning++;
    try { return await task(); }
    finally {
      videoSizeRunning--;
      videoSizeWaiting.shift()?.();
    }
  };
  if (videoSizeRunning < maxVideoSizeConcurrency) return execute();
  return new Promise<void>(resolve => videoSizeWaiting.push(resolve)).then(execute);
}

/** 视频像素尺寸（已处理旋转元数据），仅在单机本机磁盘且 ffprobe 可用时读取；按文件去重、缓存并限制并发。 */
export async function readVideoSize(path: string) {
  if (!isLocalSingleTenant() || thumbnailKind(basename(path)) !== "video") return;
  const info = await find(path);
  if (!info) return;
  const since = changedAt(info);
  const cached = videoSizeCache.get(path);
  if (cached?.since === since) return cached.size;
  const existing = videoSizeInFlight.get(path);
  if (existing) return existing;
  const task = runWithVideoSizeSlot(async () => {
    const tools = await getAvailableFfmpegTools();
    if (!tools) return;
    try {
      const signal = AbortSignal.timeout(10_000);
      const child = Bun.spawn([
        tools.ffprobe, "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=width,height:stream_tags=rotate:stream_side_data=rotation",
        "-of", "json", "-i", path,
      ], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, signal, env: mediaEnvironment() });
      const [output, code] = await Promise.all([child.stdout.text(), child.exited]).finally(() => child.exited);
      if (code !== 0) return;
      const parsed = JSON.parse(output) as { streams?: { width?: number; height?: number; tags?: { rotate?: string }; side_data_list?: { rotation?: number }[] }[] };
      const stream = parsed.streams?.[0];
      if (!stream?.width || !stream.height || stream.width <= 0 || stream.height <= 0) {
        if (videoSizeCache.size >= 5000) videoSizeCache.clear();
        videoSizeCache.set(path, { since, size: undefined });
        return;
      }
      const rawRotation = Number(stream.tags?.rotate ?? stream.side_data_list?.find(item => typeof item.rotation === "number")?.rotation ?? 0);
      const quarterTurn = Number.isFinite(rawRotation) && Math.abs(Math.round(rawRotation / 90)) % 2 === 1;
      const size = quarterTurn ? { width: stream.height, height: stream.width } : { width: stream.width, height: stream.height };
      const current = await find(path);
      if (!current || changedAt(current) !== since) return;
      if (videoSizeCache.size >= 5000) videoSizeCache.clear();
      videoSizeCache.set(path, { since, size });
      return size;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "EACCES") clearFfmpegToolsCache();
      return;
    }
  }).finally(() => {
    if (videoSizeInFlight.get(path) === task) videoSizeInFlight.delete(path);
  });
  videoSizeInFlight.set(path, task);
  return task;
}

async function generateVideoPoster(path: string) {
  if (!isLocalSingleTenant() || thumbnailKind(basename(path)) !== "video") return;
  const info = await find(path);
  if (!info) return;
  const since = changedAt(info);
  const target = thumbnailPath(path, videoPosterSize);
  const existing = await find(target);
  if (existing && existing.mtimeMs >= since) return;
  if (posterFailed.get(path) === since) return;
  const tools = await getAvailableFfmpegTools();
  if (!tools) return;
  const signal = AbortSignal.timeout(15_000);
  let temporaryRoot = "";
  let directory: string | undefined;
  try {
    temporaryRoot = await realpath(tmpdir());
    directory = await mkdtemp(join(temporaryRoot, "toonflowVideoPoster"));
    const frame = join(directory, "poster.jpg");
    const child = Bun.spawn([
      tools.ffmpeg, "-hide_banner", "-v", "error", "-nostdin", "-n",
      "-i", path, "-map", "0:V:0", "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "-q:v", "3", frame,
    ], { cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true, signal, env: mediaEnvironment() });
    const code = await child.exited;
    if (code !== 0) {
      if (posterFailed.size >= 5000) posterFailed.clear();
      posterFailed.set(path, since);
      return;
    }
    const raw = await readFile(frame, { signal });
    const meta = await new Bun.Image(raw).metadata();
    const pipeline = new Bun.Image(raw);
    const bytes = await (Math.max(meta.width, meta.height) > videoPosterSize
      ? pipeline.resize(videoPosterSize, videoPosterSize, { fit: "inside" })
      : pipeline).webp({ quality: 82 }).bytes();
    const current = await find(path);
    if (!current || changedAt(current) !== since) return;
    await withWorkspaceWrite({ bytes: bytes.byteLength, replace: target }, () => writeWorkspaceFile(target, bytes));
  } catch (error) {
    if (posterFailed.size >= 5000) posterFailed.clear();
    posterFailed.set(path, since);
    console.warn("视频首帧封面生成失败", error);
  } finally {
    if (directory && dirname(directory) === temporaryRoot) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

function drainPosterQueue() {
  if (posterRunning) return;
  const next = posterQueue.shift();
  if (!next) return;
  posterRunning = true;
  void generateVideoPoster(next).finally(() => {
    posterQueued.delete(next);
    posterRunning = false;
    // ACT: 后台补齐单并发并让出 120ms，避免历史缺封面视频抢占画布交互请求。
    if (posterQueue.length) setTimeout(drainPosterQueue, 120);
  });
}

/** 查询视频封面后台生成状态，供前端区分排队重试、队列满与不可用。 */
export function getVideoPosterStatus(path: string, info?: { mtimeMs: number; ctimeMs: number }): "pending" | "full" | "failed" | "unavailable" | "none" {
  if (!isLocalSingleTenant() || thumbnailKind(basename(path)) !== "video") return "none";
  if (posterQueued.has(path)) return "pending";
  if (info && posterFailed.get(path) === changedAt(info)) return "failed";
  if (isAvailableFfmpegToolsCachedMissing()) return "unavailable";
  if (posterQueue.length >= maxPosterQueue) return "full";
  return "none";
}

/** 排队在后台生成视频首帧封面（512 档），仅对单机本机磁盘生效；不阻塞当前请求。 */
export function scheduleVideoPoster(path: string, since?: number): "pending" | "full" | "failed" | "unavailable" | "none" {
  if (!isLocalSingleTenant() || thumbnailKind(basename(path)) !== "video") return "none";
  if (posterQueued.has(path)) return "pending";
  if (since !== undefined && posterFailed.get(path) === since) return "failed";
  if (isAvailableFfmpegToolsCachedMissing()) return "unavailable";
  if (posterQueue.length >= maxPosterQueue) return "full";
  posterQueued.add(path);
  posterQueue.push(path);
  drainPosterQueue();
  return "pending";
}

/** 图片的像素尺寸（已按拍摄方向），页面据此排版和显示分辨率，不必读取原图；不是能解码的位图时返回 undefined。 */
export async function readImageSize(path: string) {
  const header = await readHeader(path);
  return header && { width: header.width, height: header.height };
}

/**
 * 取得一个文件指定档位的缩略图路径，没有或已过期时生成并保存到原文件所在目录；原文件不比这一档大多少时返回原文件。
 * 保存不了（空间已满、生成期间原文件又被改写）时返回这次缩好的内容。
 * 无法提供时返回 undefined：不做缩略图的文件类型、无法解码的图片、还没有封面的视频（视频会异步排队补齐 512 档封面）。
 */
export async function resolveThumbnail(path: string, size: number, assertWritable: () => Promise<void>): Promise<string | Uint8Array | undefined> {
  const name = basename(path);
  if (isThumbnailName(name)) return path;
  const kind = thumbnailKind(name);
  if (!kind) return;
  let source = path;
  let since = changedAt(await lstat(path));
  if (kind === "video") {
    const requested = thumbnailPath(path, size);
    const direct = await find(requested);
    if (direct && direct.mtimeMs >= since) return requested;
    // 优先沿用已有的 1024 档封面；没有时使用后台或点播生成的 512 档封面，均不放大。
    const poster1024 = thumbnailPath(path, thumbnailSizes.at(-1)!);
    const found1024 = await find(poster1024);
    const poster512 = thumbnailPath(path, videoPosterSize);
    const found512 = await find(poster512);
    if (found1024 && found1024.mtimeMs >= since) {
      if (size === thumbnailSizes.at(-1)) return poster1024;
      source = poster1024;
      since = changedAt(found1024);
    } else if (found512 && found512.mtimeMs >= since) {
      if (size >= videoPosterSize) return poster512;
      source = poster512;
      since = changedAt(found512);
    } else {
      scheduleVideoPoster(path, since);
      return;
    }
  }
  const target = thumbnailPath(path, size);
  const known = settled.get(target);
  if (known?.since === since) return known.path;
  const existing = await find(target);
  if (existing && existing.mtimeMs >= since) return target;
  // 空间已满时照样缩小，只是不保存：改用原文件的话，画布上每个看得见的节点都要把原图读进页面。
  // ACT: 存不下时每次读取都重新缩小一遍，靠 limit 限制同时缩放的像素量；空间腾出来后恢复保存。
  const writable = await assertWritable().then(() => true, () => false);
  let task = generating.get(target);
  if (!task) {
    task = (async () => {
      const result = await createThumbnail(source, size);
      if (typeof result !== "object") {
        if (settled.size >= 5000) settled.clear();
        settled.set(target, { since, path: result });
        return result;
      }
      // 生成期间原文件又被改写时不保存这份结果，这次先用它显示，下次读取时重新生成。
      if (!writable || changedAt(await lstat(source)) !== since) return result;
      try {
        await withWorkspaceWrite({ bytes: result.byteLength, replace: target }, () => writeWorkspaceFile(target, result));
      } catch (cause) {
        if ((cause as { status?: number })?.status === 413) return result;
        throw cause;
      }
      return target;
    })().finally(() => generating.delete(target));
    generating.set(target, task);
  }
  return task;
}
