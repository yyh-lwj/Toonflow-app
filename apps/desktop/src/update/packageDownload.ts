import { createWriteStream, lstatSync, readFileSync, rm } from "@toonflow/file";
import { file } from "@toonflow/file/bun";
import type { updateSnapshot } from "@toonflow/server/desktop";
import { t } from "@toonflow/server/i18n";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

// GitHub 更新优先使用国内镜像，按列表顺序尝试，最后直连兜底。
const githubMirrors = ["https://gh-proxy.com/", "https://ghproxy.net/"];
const maxSize = 512 * 1024 * 1024;
export const maxTarSize = 2 * 1024 * 1024 * 1024;
export const shaPattern = /^[a-f0-9]{64}$/;
const buildPattern = /^[a-zA-Z0-9]{1,64}$/;
const versionPattern = /^\d+\.\d+\.\d+$/;
export type packageAsset = { file: string; size: number; sha256: string };
export type checksumInfo = { hash: string; tarSha256: string; tarSize: number };
export type versionInfo = { identifier: string; version: string; channel: string; hash: string; baseUrl: string };
type downloadProgress = NonNullable<updateSnapshot["updateProgress"]>;

export function validAsset(value: packageAsset | undefined, name: string): value is packageAsset {
  return value?.file === name && typeof value.sha256 === "string" && shaPattern.test(value.sha256)
    && Number.isSafeInteger(value.size) && value.size > 0 && value.size <= maxSize;
}

export async function matches(path: string, sha256: string, size?: number) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > maxSize || (size !== undefined && size !== stat.size)) return false;
  const digest = createHash("sha256");
  for await (const chunk of file(path).stream()) digest.update(chunk);
  return digest.digest("hex") === sha256;
}

export function isGithubUpdate(baseUrl: string) {
  const url = new URL(baseUrl);
  return url.origin === "https://github.com" && !url.username && !url.password;
}

// 每个请求独立选源，解析和校验在每次尝试内完成，不把镜像写回安装信息。
async function withUpdateSources<T>(baseUrl: string, name: string, attempt: (url: URL) => Promise<T>) {
  const original = new URL(name, baseUrl.replace(/\/?$/, "/"));
  const prefixes = isGithubUpdate(baseUrl) ? [...githubMirrors, ""] : [""];
  let lastError: unknown;
  for (const prefix of prefixes) {
    original.searchParams.set("transaction", randomUUID());
    try {
      return await attempt(new URL(prefix + original.href));
    } catch (error) {
      // 本地磁盘或权限错误无法靠换源恢复，保留原始原因并避免重复下载。
      if (error instanceof Error && "code" in error && ["ENOSPC", "EACCES", "EPERM", "EEXIST", "EROFS"].includes(String(error.code))) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

// GitHub 与镜像重定向均禁止降级。Windows 保留原有自定义 HTTP 源，其余平台只允许本机 HTTP。
async function fetchAssetResponse(url: URL, signal: AbortSignal): Promise<Response> {
  let requiresHttps = false;
  for (let redirect = 0; redirect <= 5; redirect++) {
    requiresHttps ||= url.protocol === "https:";
    const allowHttp = !requiresHttps && url.protocol === "http:"
      && (process.platform === "win32" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    if (url.username || url.password || (url.protocol !== "https:" && !allowHttp)) {
      throw new Error(t`更新地址无效`);
    }
    const response = await fetch(url, { signal, redirect: "manual" });
    if (response.ok && response.body) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) throw new Error(t`下载更新失败：HTTP ${response.status}`);
    url = new URL(location, url);
  }
  throw new Error(t`更新地址无效`);
}

function readManifest<T>(info: versionInfo, name: string, validate: (data: any) => T) {
  // 客户端检查窗口为 45 秒，Mac 顺序读取两份清单，每份给所有源共留 21 秒。
  const timeout = isGithubUpdate(info.baseUrl) ? Math.floor(21_000 / (1 + githubMirrors.length)) : 30_000;
  return withUpdateSources(info.baseUrl, name, async url => {
    const response = await fetchAssetResponse(url, AbortSignal.timeout(timeout));
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of response.body!) {
      length += chunk.length;
      if (length > 65536) throw new Error(t`更新清单过大`);
      chunks.push(chunk);
    }
    return validate(JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, length))));
  });
}

export function readInstalledVersion(resourcesDirectory: string, channels: string[]): versionInfo {
  const info = JSON.parse(readFileSync(join(resourcesDirectory, "version.json"), "utf8"));
  if (info?.identifier !== "local.toonflow.desktop" || !channels.includes(info.channel) || typeof info.version !== "string"
    || !versionPattern.test(info.version) || typeof info.hash !== "string" || !buildPattern.test(info.hash)
    || typeof info.baseUrl !== "string") throw new Error(t`桌面安装标识无效，请重新安装`);
  return info;
}

export function readPackageManifest(info: versionInfo, target: "linux" | "macos" | "macPkg" | "win") {
  const platform = target === "macPkg" ? "macos" : target;
  const prefix = `${info.channel}-${platform}-${process.arch}`;
  return readManifest(info, `${prefix}-update.json`, next => {
    if (next?.schemaVersion !== 1 || next.identifier !== info.identifier || next.channel !== info.channel
      || next.platform !== platform || next.arch !== process.arch || typeof next.version !== "string" || !versionPattern.test(next.version)
      || typeof next.hash !== "string" || !buildPattern.test(next.hash)) throw new Error(t`更新清单不匹配当前应用`);
    if (Bun.semver.order(next.version, info.version) < 0) throw new Error(t`更新源版本 ${next.version} 早于当前版本 ${info.version}，已阻止降级`);
    // 旧清单在已安装相同构建时可以缺少安装包信息。需要更新时，错误的资产字段也应切源。
    if (target !== "win" && next.hash === info.hash) return next;
    if (target === "linux") {
      if (!validAsset(next.deb, `toonflow-${next.version}-linux-${process.arch}.deb`)) throw new Error(t`更新清单不匹配当前应用`);
    } else if (target === "macPkg") {
      if (next.pkg === undefined) throw new Error(t`请前往 GitHub 最新发布页或官网 toonflow.net，选择适合当前系统的完整安装包，关闭客户端后重新安装。`);
      if (!validAsset(next.pkg, `toonflow-${next.version}-macos-${process.arch}.pkg`)) throw new Error(t`更新清单不匹配当前应用`);
    } else {
      const asset = next.artifact;
      if (typeof asset?.file !== "string" || !asset.file.startsWith(`${prefix}-`)
        || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.zst$/.test(asset.file)
        || ((asset.size !== undefined || asset.sha256 !== undefined) && !validAsset(asset, asset.file))) {
        throw new Error(t`更新清单不匹配当前应用`);
      }
    }
    return next;
  });
}

export function readChecksumManifest(info: versionInfo, platform: "linux" | "macos" | "win", expectedHash: string): Promise<checksumInfo> {
  const prefix = `${info.channel}-${platform}-${process.arch}`;
  return readManifest(info, `${prefix}-checksum.json`, checksum => {
    if (checksum?.hash !== expectedHash || typeof checksum.tarSha256 !== "string" || !shaPattern.test(checksum.tarSha256)
      || !Number.isSafeInteger(checksum.tarSize) || checksum.tarSize <= 0 || checksum.tarSize > maxTarSize) {
      throw new Error(t`更新校验清单无效或与目标构建不一致`);
    }
    return { hash: checksum.hash, tarSha256: checksum.tarSha256, tarSize: checksum.tarSize };
  });
}

export function packageAssetName(baseUrl: string, alias: string, file: string) {
  return baseUrl.replace(/\/$/, "") === "https://api.toonflow.net/web/version/desktopUpdates" ? alias : file;
}

export function downloadPackage(
  baseUrl: string, asset: packageAsset, name: string, path: string,
  setProgress: (progress: downloadProgress) => void, verify?: () => Promise<unknown>,
) {
  return downloadArtifact(baseUrl, name, path, setProgress, asset, verify);
}

// 没有压缩包摘要的归档由调用方校验解压产物。切源时丢弃本次独占创建的文件，从零重新下载。
export function downloadArtifact(
  baseUrl: string, name: string, path: string, setProgress: (progress: downloadProgress) => void,
  expected?: packageAsset, verify?: () => Promise<unknown>,
) {
  const github = isGithubUpdate(baseUrl);
  return withUpdateSources(baseUrl, name, async url => {
    const progress: downloadProgress = { phase: "downloading", received: 0, total: expected?.size };
    setProgress(progress);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]);
    // 计时覆盖重定向和首个非空数据块，收到响应头不算下载有进展。
    const abort = () => controller.abort();
    let timer = github ? setTimeout(abort, 8000) : undefined;
    let created = false;
    try {
      const response = await fetchAssetResponse(url, signal);
      const contentLength = response.headers.get("content-length");
      const contentEncoding = response.headers.get("content-encoding");
      const total = Number(contentLength);
      if (!expected && (!contentEncoding || contentEncoding === "identity") && contentLength && /^\d+$/.test(contentLength)
        && Number.isSafeInteger(total) && total > 0 && total <= maxSize) progress.total = total;
      const digest = expected && createHash("sha256");
      const output = createWriteStream(path, { flags: "wx", mode: 0o600 });
      output.once("open", () => { created = true; });
      await pipeline(Readable.from(response.body!), new Transform({
        transform(chunk: Buffer, encoding, callback) {
          if (github && chunk.length) {
            clearTimeout(timer);
            timer = setTimeout(abort, 20_000);
          }
          progress.received += chunk.length;
          if (progress.received > maxSize) return callback(new Error(t`更新包超过允许大小`));
          if (expected && progress.received > expected.size) return callback(new Error(t`更新包大小与清单不一致`));
          digest?.update(chunk);
          callback(null, chunk);
        },
      }), output, { signal });
      clearTimeout(timer);
      if (!progress.received || (progress.total !== undefined && progress.received !== progress.total)) {
        throw new Error(t`更新包大小与响应长度不一致`);
      }
      if (digest && digest.digest("hex") !== expected?.sha256) throw new Error(t`更新包校验失败`);
      progress.phase = "preparing";
      await verify?.();
    } catch (error) {
      controller.abort();
      if (created) await rm(path, { force: true });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  });
}
