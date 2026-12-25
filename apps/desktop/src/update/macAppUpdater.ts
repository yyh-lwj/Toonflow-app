import {
  access, constants, lstat, lstatSync, mkdir, mkdtemp, readdir, readFile, readFileSync,
  realpath, realpathSync, rename, rm, rmSync, writeAtomic, writeAtomicSync,
} from "@toonflow/file";
import { file, write } from "@toonflow/file/bun";
import type { updateSnapshot } from "@toonflow/server/desktop";
import { t } from "@toonflow/server/i18n";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { promisify } from "node:util";
import readMacPackageIdentity from "./macPackageIdentity";
import {
  downloadArtifact, downloadPackage, matches, maxTarSize, packageAssetName,
  readChecksumManifest, readInstalledVersion, readPackageManifest, validAsset,
  type checksumInfo, type packageAsset, type versionInfo,
} from "./packageDownload";

const execFileAsync = promisify(execFile);
const appIdentifier = "local.toonflow.desktop";
const cacheDirectoryName = "local.toonflow.desktop.appUpdates";
const versionPattern = /^\d+\.\d+\.\d+$/;
const buildPattern = /^[a-zA-Z0-9]{1,64}$/;
const attemptIdPattern = /^[a-f0-9]{32}$/;
const fallbackDownloadUrl = "https://github.com/yyh-lwj/Toonflow-app/releases/latest";
const missingRuntimeInfoCode = "missingRuntimeInfo";
const tarEnv = { LC_ALL: "en_US.UTF-8", LANG: "en_US.UTF-8" };

function createMissingRuntimeInfoError() {
  return Object.assign(new Error(t`更新包缺少运行环境信息文件，无法原地热更新`), { code: missingRuntimeInfoCode });
}

function isMissingRuntimeInfoError(error: unknown): error is Error {
  return error instanceof Error && (error as { code?: unknown }).code === missingRuntimeInfoCode;
}

export type macUpdateLifecycle = {
  quit(code?: number): void;
  showItemInFolder(path: string): void;
};

type downloadProgress = NonNullable<updateSnapshot["updateProgress"]>;
type appTarget = {
  version: string;
  hash: string;
  baseUrl: string;
  artifactFile: string;
  artifact?: packageAsset;
  checksum: checksumInfo;
  pkg?: packageAsset;
};
type readyMeta = {
  version: string;
  hash: string;
  bundleName: string;
  identifier: string;
  channel: string;
  tarSha256: string;
  tarSize: number;
  createdAt: number;
};
type pendingAttempt = {
  attemptId: string;
  appPath: string;
  backupPath: string;
  targetVersion: string;
  targetHash: string;
  previousVersion: string;
  previousHash: string;
  createdAt: number;
};
type failureReasonCode = "replaceFailed" | "openFailed" | "startupFailed" | "exitedEarly" | "versionMismatch";
type lastFailure = {
  attemptId?: string;
  targetVersion?: string;
  targetHash?: string;
  code: failureReasonCode;
  createdAt: number;
};

// 后台助手脚本只写入固定错误码，客户端统一映射为多语言文案。
function formatFailureReason(code: failureReasonCode) {
  switch (code) {
    case "replaceFailed": return t`替换应用目录失败，已保留或恢复旧版本。`;
    case "openFailed": return t`启动新版本失败，已自动回滚到旧版本。`;
    case "startupFailed": return t`新版本启动初始化失败，已自动回滚到旧版本。`;
    case "exitedEarly": return t`新版本启动后异常退出，已自动回滚到旧版本。`;
    case "versionMismatch": return t`更新后应用版本核验不一致，请下载完整安装包重新安装。`;
  }
}

function getUpdatePaths() {
  const cache = join(homedir(), "Library/Caches", cacheDirectoryName);
  const stateDir = join(cache, "state");
  return {
    cache,
    readyDir: join(cache, "ready"),
    stateDir,
    pkgFallbackDir: join(cache, "pkgFallback"),
    pendingAttemptPath: join(stateDir, "pendingAttempt.json"),
    lastFailurePath: join(stateDir, "lastFailure.json"),
  };
}

// 检测应用是否被 macOS 随机隔离在只读 AppTranslocation 路径下运行。
export function isAppTranslocated(appPath: string): boolean {
  return /\/AppTranslocation\//.test(appPath);
}

// 限制原地替换目标必须是规范化的非系统目录 .app 包路径。
export function isSafeAppBundlePath(appPath: string): boolean {
  if (!appPath || !appPath.startsWith("/") || appPath.endsWith("/") || /[\0\r\n\\]/.test(appPath)) return false;
  if (posix.normalize(appPath) !== appPath) return false;
  const segments = appPath.split("/").slice(1);
  if (segments.length < 2 || segments.some(segment => !segment || segment === "." || segment === "..")) return false;
  const bundleName = segments[segments.length - 1]!;
  if (!bundleName.endsWith(".app") || bundleName.length <= 4 || bundleName.startsWith(".")) return false;
  const blockedPrefixes = ["/System", "/usr", "/bin", "/sbin", "/Library/Apple", "/private/var/db"];
  return !blockedPrefixes.some(prefix => appPath === prefix || appPath.startsWith(`${prefix}/`));
}

// 校验 tar -tf 条目必须全部落在单一 .app 根目录下，禁止绝对路径、.. 及非法字符。
export function validateTarMembers(listing: string, expectedAppName?: string): string {
  const lines = listing.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
  if (!lines.length) throw new Error(t`更新归档为空`);
  let rootName: string | undefined;
  for (const rawLine of lines) {
    if (/[\0\\\r\n]/.test(rawLine)) throw new Error(t`更新归档包含非法路径`);
    if (rawLine.startsWith("/") || rawLine.startsWith("~")) throw new Error(t`更新归档包含越界路径`);
    let normalized = rawLine;
    if (normalized.startsWith("./")) normalized = normalized.slice(2);
    if (!normalized || normalized === ".") continue;
    if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    if (!normalized || normalized.includes("//")) throw new Error(t`更新归档包含非法路径`);
    const segments = normalized.split("/");
    if (segments.some(segment => !segment || segment === "." || segment === "..")) {
      throw new Error(t`更新归档包含越界路径`);
    }
    const top = segments[0]!;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._ -]*\.app$/.test(top) || top.includes("..")) {
      throw new Error(t`更新归档根目录不是有效应用`);
    }
    if (!rootName) rootName = top;
    else if (rootName !== top) throw new Error(t`更新归档包含多个根目录`);
  }
  if (!rootName) throw new Error(t`更新归档缺少应用目录`);
  if (expectedAppName && rootName !== expectedAppName) {
    throw new Error(t`更新归档应用名称不匹配`);
  }
  return rootName;
}

// 校验 bsdtar -tvf 输出：仅允许常规文件(-)、目录(d)和符号链接(l)，拦截硬链接、设备、管道及 setuid/setgid。
export function validateTarVerboseListing(verboseListing: string): void {
  const lines = verboseListing.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
  if (!lines.length) throw new Error(t`更新归档为空`);
  const allowedMode = /^([-dl])[rwx-]{2}[x-][rwx-]{2}[x-][rwx-]{2}[xtT-](?:[+@.]|\s)/;
  for (const line of lines) {
    if (!allowedMode.test(line)) {
      throw new Error(t`更新归档包含不支持的文件类型或危险权限`);
    }
  }
}

function isSafeBackupPath(appPath: string, backupPath: string, attemptId: string) {
  return isSafeAppBundlePath(appPath)
    && attemptIdPattern.test(attemptId)
    && dirname(backupPath) === dirname(appPath)
    && basename(backupPath) === `.${basename(appPath)}.update-backup-${attemptId}`;
}

function readJsonFile<T>(path: string): T | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 65536) return;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return;
  }
}

function readPendingAttempt(path: string): pendingAttempt | undefined {
  const record = readJsonFile<pendingAttempt>(path);
  if (!record || !attemptIdPattern.test(record.attemptId)
    || !versionPattern.test(record.targetVersion) || !buildPattern.test(record.targetHash)
    || !versionPattern.test(record.previousVersion) || !buildPattern.test(record.previousHash)
    || !isSafeBackupPath(record.appPath, record.backupPath, record.attemptId)) return;
  return record;
}

function readLastFailure(path: string, currentInfo: versionInfo): string {
  const record = readJsonFile<lastFailure>(path);
  if (!record || !(record.code in failureMessagesSet)) return "";
  if (record.targetVersion && versionPattern.test(record.targetVersion)
    && record.targetHash && buildPattern.test(record.targetHash)) {
    if ((currentInfo.version === record.targetVersion && currentInfo.hash === record.targetHash)
      || Bun.semver.order(currentInfo.version, record.targetVersion) > 0) {
      return "";
    }
  }
  return formatFailureReason(record.code);
}

const failureMessagesSet: Record<failureReasonCode, true> = {
  replaceFailed: true,
  openFailed: true,
  startupFailed: true,
  exitedEarly: true,
  versionMismatch: true,
};

function hasPrivateDir(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
    throw new Error(t`更新缓存目录权限无效`);
  }
  return true;
}

async function ensurePrivateDir(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
    throw new Error(t`更新缓存目录权限无效`);
  }
}

function assertVersionInfo(
  raw: unknown,
  expected: { identifier: string; channel: string; version: string; hash: string },
  currentVersion: string,
) {
  const info = raw as Partial<versionInfo> | null;
  if (!info || info.identifier !== expected.identifier || info.channel !== expected.channel
    || info.version !== expected.version || info.hash !== expected.hash
    || typeof info.baseUrl !== "string" || !URL.canParse(info.baseUrl)
    || !["http:", "https:"].includes(new URL(info.baseUrl).protocol)) {
    throw new Error(t`更新包版本或标识与清单不一致`);
  }
  if (Bun.semver.order(info.version, currentVersion) < 0) {
    throw new Error(t`更新包版本 ${info.version} 早于当前版本 ${currentVersion}，已阻止降级`);
  }
}

// 递归检查解压产物：符号链接经 realpath 校验不逃逸 .app 根，悬空或循环链接直接拒绝。
async function verifyExtractedBundle(
  appRoot: string,
  currentResourcesDir: string,
  expected: { identifier: string; channel: string; version: string; hash: string },
  currentVersion: string,
) {
  const resolvedRoot = await realpath(appRoot);
  const queue = [resolvedRoot];
  let visited = 0;
  while (queue.length) {
    const current = queue.shift()!;
    const names = await readdir(current);
    for (const name of names) {
      if (++visited > 200_000) throw new Error(t`更新包文件数量异常`);
      const entryPath = join(current, name);
      const entryStat = await lstat(entryPath);
      if (entryStat.isSymbolicLink()) {
        // @toonflow/file 未导出 readlink，统一通过 realpath 验证目标不逃逸且非悬空/循环链接。
        const targetPath = await realpath(entryPath);
        if (targetPath !== resolvedRoot && !targetPath.startsWith(`${resolvedRoot}/`)) {
          throw new Error(t`更新包包含越界符号链接`);
        }
      } else if (entryStat.isDirectory()) {
        queue.push(entryPath);
      } else if (!entryStat.isFile()) {
        throw new Error(t`更新包包含不支持的文件类型`);
      }
    }
  }

  const requiredFiles = [
    "Contents/Info.plist",
    "Contents/MacOS/launcher",
    "Contents/MacOS/bun",
    "Contents/Resources/main.js",
    "Contents/Resources/version.json",
  ];
  for (const relativePath of requiredFiles) {
    const stat = await lstat(join(resolvedRoot, relativePath)).catch(() => undefined);
    if (!stat?.isFile() || stat.isSymbolicLink()) {
      throw new Error(t`更新包缺少必要文件：${relativePath}`);
    }
  }
  const currentRuntimeInfo = lstatSync(join(currentResourcesDir, "runtimeInfo.json"), { throwIfNoEntry: false });
  if (currentRuntimeInfo?.isFile()) {
    const runtimeStat = await lstat(join(resolvedRoot, "Contents/Resources/runtimeInfo.json")).catch(() => undefined);
    if (!runtimeStat?.isFile() || runtimeStat.isSymbolicLink()) {
      // 旧归档缺少 runtimeInfo.json 时抛出特定错误，供上层转为 .pkg 兜底。
      throw createMissingRuntimeInfoError();
    }
  }

  const stagedInfo = JSON.parse(await readFile(join(resolvedRoot, "Contents/Resources/version.json"), "utf8"));
  assertVersionInfo(stagedInfo, expected, currentVersion);
}

async function stripQuarantine(path: string) {
  await execFileAsync("/usr/bin/xattr", ["-dr", "com.apple.quarantine", path], { timeout: 60_000 }).catch(() => {});
}

async function collectAppPids(appPath: string): Promise<number[]> {
  const pids = new Set<number>();
  if (process.pid > 1) pids.add(process.pid);
  if (process.ppid > 1) pids.add(process.ppid);
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,comm="], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    const binaryPrefix = `${appPath}/Contents/MacOS/`;
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      const space = trimmed.search(/\s/);
      if (space <= 0) continue;
      const pid = Number(trimmed.slice(0, space));
      const comm = trimmed.slice(space).trim();
      if (Number.isSafeInteger(pid) && pid > 1 && comm.startsWith(binaryPrefix)) pids.add(pid);
    }
  } catch { /* ps 不可用时仍会等待主进程和父进程退出。 */ }
  return [...pids];
}

// 后台替换与看门狗脚本：等待旧进程退净 -> 同卷 ditto -> 双 mv 原子替换 -> 启动 -> 未确认或闪退则回滚。
const replaceScript = `
set -u
attemptId="$1"
stagedApp="$2"
appPath="$3"
tempNew="$4"
backupPath="$5"
confirmedMarker="$6"
failedMarker="$7"
lastFailurePath="$8"
targetVersion="$9"
shift 9
targetHash="$1"
elevated="$2"
consoleUid="$3"
consoleGid="$4"
consoleUser="$5"
shift 5
pids="$*"

writeFailure() {
  reason="$1"
  tmpFail="\${lastFailurePath}.\${attemptId}.tmp"
  printf '{"attemptId":"%s","targetVersion":"%s","targetHash":"%s","code":"%s","createdAt":%s}\\n' \\
    "$attemptId" "$targetVersion" "$targetHash" "$reason" "$(/bin/date +%s)000" > "$tmpFail" 2>/dev/null || return 0
  /bin/chmod 600 "$tmpFail" 2>/dev/null || true
  if [ "$elevated" = "1" ]; then
    /usr/sbin/chown "\${consoleUid}:\${consoleGid}" "$tmpFail" 2>/dev/null || true
  fi
  /bin/mv -f "$tmpFail" "$lastFailurePath" 2>/dev/null || /bin/rm -f "$tmpFail" 2>/dev/null || true
}

openApp() {
  if [ "$elevated" = "1" ]; then
    /bin/launchctl asuser "$consoleUid" /usr/bin/sudo -H -u "$consoleUser" -- /usr/bin/open "$appPath" >/dev/null 2>&1
  else
    /usr/bin/open "$appPath" >/dev/null 2>&1
  fi
}

newAppAlive() {
  /bin/ps -axo comm= 2>/dev/null | /usr/bin/awk -v prefix="$appPath/Contents/MacOS/" 'index($0, prefix) == 1 { found = 1 } END { exit found ? 0 : 1 }'
}

rollbackApp() {
  reason="$1"
  r=0
  while [ "$r" -lt 150 ]; do
    newAppAlive || break
    r=$((r + 1))
    /bin/sleep 0.2
  done
  # 确认新进程已完全退出后再执行回滚，避免强行替换正在运行的应用包。
  if newAppAlive; then
    writeFailure "$reason"
    return 1
  fi
  if [ ! -d "$backupPath" ]; then
    writeFailure "$reason"
    return 1
  fi
  restored=0
  if [ -e "$tempNew" ] || [ -L "$tempNew" ]; then
    /bin/rm -rf "$tempNew" 2>/dev/null || true
  fi
  if [ ! -e "$tempNew" ] && [ ! -L "$tempNew" ]; then
    movedAside=1
    if [ -e "$appPath" ] || [ -L "$appPath" ]; then
      if ! /bin/mv "$appPath" "$tempNew" 2>/dev/null; then
        movedAside=0
      fi
    fi
    if [ "$movedAside" -eq 1 ] && [ ! -e "$appPath" ] && [ ! -L "$appPath" ]; then
      if /bin/mv "$backupPath" "$appPath" 2>/dev/null && [ -d "$appPath" ]; then
        restored=1
      fi
    fi
  fi
  if [ "$restored" -eq 1 ]; then
    # 确认旧版已完整恢复到原路径后，才清理临时应用副本。
    /bin/rm -rf "$tempNew" 2>/dev/null || true
    /usr/bin/xattr -dr com.apple.quarantine "$appPath" >/dev/null 2>&1 || true
    /usr/bin/touch "$appPath" >/dev/null 2>&1 || true
    writeFailure "$reason"
    openApp || true
    return 0
  fi
  # 回滚失败时不得删除 tempNew 或 backupPath；原路径缺失时尝试把 tempNew 移回以免丢失应用。
  if [ ! -e "$appPath" ] && [ ! -L "$appPath" ] && [ -d "$tempNew" ]; then
    /bin/mv "$tempNew" "$appPath" 2>/dev/null || true
  fi
  writeFailure "replaceFailed"
  return 1
}

case "$appPath" in /*.app) ;; *) exit 2 ;; esac
case "$backupPath" in /*.update-backup-*) ;; *) exit 2 ;; esac
case "$tempNew" in /*.update-new-*) ;; *) exit 2 ;; esac

waited=0
alive=0
while [ "$waited" -lt 300 ]; do
  alive=0
  for pid in $pids; do
    if /bin/kill -0 "$pid" 2>/dev/null; then
      alive=1
      break
    fi
  done
  [ "$alive" -eq 0 ] && break
  waited=$((waited + 1))
  /bin/sleep 0.2
done
if [ "$alive" -eq 1 ]; then
  writeFailure "replaceFailed"
  exit 1
fi

/bin/rm -rf "$tempNew" 2>/dev/null || true
if ! /usr/bin/ditto "$stagedApp" "$tempNew" >/dev/null 2>&1; then
  /bin/rm -rf "$tempNew" 2>/dev/null || true
  writeFailure "replaceFailed"
  openApp || true
  exit 1
fi
/usr/bin/xattr -dr com.apple.quarantine "$tempNew" >/dev/null 2>&1 || true
if [ "$elevated" = "1" ]; then
  if ! /usr/sbin/chown -R "\${consoleUid}:\${consoleGid}" "$tempNew" >/dev/null 2>&1; then
    /bin/rm -rf "$tempNew" 2>/dev/null || true
    writeFailure "replaceFailed"
    openApp || true
    exit 1
  fi
fi

/bin/rm -rf "$backupPath" 2>/dev/null || true
if [ -e "$backupPath" ] || [ -L "$backupPath" ] || ! /bin/mv "$appPath" "$backupPath" 2>/dev/null; then
  /bin/rm -rf "$tempNew" 2>/dev/null || true
  writeFailure "replaceFailed"
  openApp || true
  exit 1
fi
if ! /bin/mv "$tempNew" "$appPath" 2>/dev/null; then
  # 仅在确认旧版已恢复到原路径后才清理临时应用副本，避免双移失败导致丢失应用。
  if [ ! -e "$appPath" ] && [ ! -L "$appPath" ] && /bin/mv "$backupPath" "$appPath" 2>/dev/null && [ -d "$appPath" ]; then
    /bin/rm -rf "$tempNew" 2>/dev/null || true
    /usr/bin/xattr -dr com.apple.quarantine "$appPath" >/dev/null 2>&1 || true
    /usr/bin/touch "$appPath" >/dev/null 2>&1 || true
    writeFailure "replaceFailed"
    openApp || true
  else
    writeFailure "replaceFailed"
  fi
  exit 1
fi
/usr/bin/xattr -dr com.apple.quarantine "$appPath" >/dev/null 2>&1 || true
/usr/bin/touch "$appPath" >/dev/null 2>&1 || true

if ! openApp; then
  rollbackApp "openFailed"
  exit 1
fi

/bin/sleep 5
ticks=0
deadCount=0
while [ "$ticks" -lt 1800 ]; do
  if [ -f "$confirmedMarker" ]; then
    /bin/rm -rf "$backupPath" 2>/dev/null || true
    exit 0
  fi
  if [ -f "$failedMarker" ]; then
    rollbackApp "startupFailed"
    exit 1
  fi
  if newAppAlive; then
    deadCount=0
  else
    deadCount=$((deadCount + 1))
    if [ "$deadCount" -ge 3 ]; then
      rollbackApp "exitedEarly"
      exit 1
    fi
  fi
  ticks=$((ticks + 1))
  /bin/sleep 1
done
exit 0
`;

// 通过 on run argv + quoted form of 防注入；末尾重定向并后台化规避 osascript TN2065 死锁。
const elevateScript = `
on run argv
  set cmd to "/bin/sh -c " & quoted form of (item 1 of argv) & " toonflowUpdater"
  repeat with i from 2 to count of argv
    set cmd to cmd & " " & quoted form of (item i of argv)
  end repeat
  do shell script cmd & " </dev/null >/dev/null 2>&1 &" with administrator privileges
end run
`;

// 返回 true 表示当前正是待确认的新版且已写入失败标记，宿主应立即退出交由后台助手回滚。
export function confirmMacUpdateStartup(resourcesDirectory: string, failed = false): boolean {
  if (process.platform !== "darwin") return false;
  const paths = getUpdatePaths();
  try {
    if (!hasPrivateDir(paths.cache) || !hasPrivateDir(paths.stateDir)) return false;
  } catch {
    return false;
  }
  const attempt = readPendingAttempt(paths.pendingAttemptPath);
  if (!attempt) return false;
  // 核对真实安装路径与目标版本、hash 全部一致，防止多副本或旧版误确认/误回滚。
  let currentAppPath: string;
  let attemptAppPath: string;
  try {
    currentAppPath = realpathSync(resolve(resourcesDirectory, "../.."));
    attemptAppPath = realpathSync(attempt.appPath);
  } catch {
    return false;
  }
  if (!isSafeAppBundlePath(currentAppPath) || !isSafeAppBundlePath(attemptAppPath) || currentAppPath !== attemptAppPath) {
    return false;
  }
  const installed = readInstalledVersion(resourcesDirectory, ["stable", "dev", "canary"]);
  const matchedTarget = installed.version === attempt.targetVersion && installed.hash === attempt.targetHash;
  if (!matchedTarget) {
    if (!failed) {
      // 仅在 lastFailure 已记录本次 attemptId 时清理旧记录，避免误删退出窗口内尚未启动的新版事务。
      const failure = readJsonFile<lastFailure>(paths.lastFailurePath);
      if (failure?.attemptId === attempt.attemptId) {
        rmSync(paths.pendingAttemptPath, { force: true });
      }
    }
    return false;
  }
  if (failed) {
    const failure: lastFailure = {
      attemptId: attempt.attemptId,
      targetVersion: attempt.targetVersion,
      targetHash: attempt.targetHash,
      code: "startupFailed",
      createdAt: Date.now(),
    };
    writeAtomicSync(join(paths.stateDir, `failed-${attempt.attemptId}`), JSON.stringify(failure));
    writeAtomicSync(paths.lastFailurePath, JSON.stringify(failure));
    rmSync(paths.pendingAttemptPath, { force: true });
    return true;
  }
  writeAtomicSync(join(paths.stateDir, `confirmed-${attempt.attemptId}`), JSON.stringify({
    attemptId: attempt.attemptId,
    version: installed.version,
    hash: installed.hash,
    createdAt: Date.now(),
  }));
  // 提权更新生成的备份可能属于 root，本进程尽力清理，无权时交由提权看门狗收到标记后删除。
  if (isSafeBackupPath(attempt.appPath, attempt.backupPath, attempt.attemptId)) {
    try { rmSync(attempt.backupPath, { recursive: true, force: true }); }
    catch { /* root 属主备份由助手进程清理。 */ }
  }
  rmSync(paths.pendingAttemptPath, { force: true });
  rmSync(join(paths.readyDir, attempt.targetHash), { recursive: true, force: true });
  const failure = readJsonFile<lastFailure>(paths.lastFailurePath);
  if (failure && (!failure.attemptId || failure.attemptId === attempt.attemptId
    || (failure.targetVersion && versionPattern.test(failure.targetVersion)
      && Bun.semver.order(installed.version, failure.targetVersion) >= 0))) {
    rmSync(paths.lastFailurePath, { force: true });
  }
  return false;
}

export default function createMacAppUpdater(resourcesDirectory: string, lifecycle: macUpdateLifecycle) {
  const paths = getUpdatePaths();
  let local: versionInfo;
  let target: appTarget | undefined;
  let busy = false;
  let installError = "";
  let state = { version: "", hash: "", updateAvailable: false, updateReady: false, error: "" };
  let updateProgress: downloadProgress | undefined;

  async function getLocalInfo() {
    local ??= readInstalledVersion(resourcesDirectory, ["stable", "dev", "canary"]);
    try {
      if (hasPrivateDir(paths.cache) && hasPrivateDir(paths.stateDir)) {
        installError = readLastFailure(paths.lastFailurePath, local);
      }
    } catch {
      installError = "";
    }
    return local;
  }

  function checkRunningVersion() {
    const installed = readInstalledVersion(resourcesDirectory, ["stable"]);
    if (installed.hash === local.hash && installed.version === local.version) return;
    target = undefined;
    state.updateAvailable = false;
    state.updateReady = false;
    throw new Error(t`磁盘上的 Toonflow 已更新，请退出并重新打开应用。`);
  }

  function resolveReadyBundle(next: appTarget) {
    if (!hasPrivateDir(paths.cache) || !hasPrivateDir(paths.readyDir)) return;
    const hashDir = join(paths.readyDir, next.hash);
    const meta = readJsonFile<readyMeta>(join(hashDir, "meta.json"));
    if (!meta || meta.version !== next.version || meta.hash !== next.hash
      || meta.identifier !== local.identifier || meta.channel !== local.channel
      || meta.tarSha256 !== next.checksum.tarSha256 || meta.tarSize !== next.checksum.tarSize
      || !/^[a-zA-Z0-9][a-zA-Z0-9._ -]*\.app$/.test(meta.bundleName) || meta.bundleName.includes("..")) {
      return;
    }
    const bundlePath = join(hashDir, meta.bundleName);
    const bundleStat = lstatSync(bundlePath, { throwIfNoEntry: false });
    if (!bundleStat?.isDirectory() || bundleStat.isSymbolicLink()) return;
    const info = readJsonFile<versionInfo>(join(bundlePath, "Contents/Resources/version.json"));
    if (!info || info.version !== next.version || info.hash !== next.hash
      || info.identifier !== local.identifier || info.channel !== local.channel) return;
    return { bundlePath, bundleName: meta.bundleName };
  }

  async function invalidateReadyBundle(hash: string) {
    if (buildPattern.test(hash)) {
      await rm(join(paths.readyDir, hash), { recursive: true, force: true }).catch(() => {});
    }
    state.updateReady = false;
  }

  async function resolveVerifiedReadyBundle(next: appTarget) {
    if (!buildPattern.test(next.hash)) return;
    const ready = resolveReadyBundle(next);
    if (!ready) {
      if (hasPrivateDir(paths.cache) && hasPrivateDir(paths.readyDir)
        && lstatSync(join(paths.readyDir, next.hash), { throwIfNoEntry: false })) {
        await invalidateReadyBundle(next.hash);
      }
      return;
    }
    try {
      await verifyExtractedBundle(ready.bundlePath, resourcesDirectory, {
        identifier: local.identifier,
        channel: local.channel,
        version: next.version,
        hash: next.hash,
      }, local.version);
      return ready;
    } catch {
      // 完整复验失败时立即失效缓存并重置 updateReady，避免反复命中坏缓存。
      await invalidateReadyBundle(next.hash);
      return;
    }
  }

  async function runPkgFallback(next: appTarget, reason: string): Promise<never> {
    if (next.pkg) {
      let staging: string | undefined;
      try {
        await ensurePrivateDir(paths.cache);
        await ensurePrivateDir(paths.pkgFallbackDir);
        const pkgPath = join(paths.pkgFallbackDir, `${next.pkg.sha256}.pkg`);
        if (!await matches(pkgPath, next.pkg.sha256, next.pkg.size)) {
          staging = await mkdtemp(join(paths.pkgFallbackDir, "download-"));
          const tempPath = join(staging, next.pkg.file);
          const alias = `stable-macos-${process.arch}-${next.hash}.pkg`;
          await downloadPackage(next.baseUrl, next.pkg, packageAssetName(next.baseUrl, alias, next.pkg.file), tempPath, progress => {
            updateProgress = progress;
          });
          // 降级兜底仅校验包内发行标识与哈希，不执行公证校验。
          const identity = JSON.parse(await readMacPackageIdentity(tempPath));
          if (identity?.identifier !== appIdentifier || identity.channel !== "stable"
            || identity.platform !== "macos" || identity.arch !== process.arch
            || identity.version !== next.version || identity.hash !== next.hash) {
            throw new Error(t`安装包版本与更新清单不一致`);
          }
          await rename(tempPath, pkgPath);
        }
        lifecycle.showItemInFolder(pkgPath);
        throw new Error(t`${reason}。已下载未签名安装包并在访达中定位，请右键选择「打开」完成安装。`);
      } catch (error) {
        if (error instanceof Error && error.message.includes("访达中定位")) throw error;
        throw new Error(t`${reason}。请前往下载页获取完整安装包：${fallbackDownloadUrl}`);
      } finally {
        updateProgress = undefined;
        if (staging) await rm(staging, { recursive: true, force: true });
      }
    }
    throw new Error(t`${reason}。请前往下载页获取完整安装包：${fallbackDownloadUrl}`);
  }

  async function checkForUpdate() {
    if (busy) throw new Error(t`已有更新任务正在执行`);
    busy = true;
    target = undefined;
    state = { version: "", hash: "", updateAvailable: false, updateReady: false, error: "" };
    try {
      const info = await getLocalInfo();
      if (info.channel !== "stable") return state;
      checkRunningVersion();
      const baseUrl = info.baseUrl;
      const next = await readPackageManifest(info, "macos");
      state.version = next.version;
      state.hash = next.hash;
      if (next.hash === info.hash) return state;
      const prefix = `${info.channel}-macos-${process.arch}-`;
      const artifactFile = next.artifact?.file;
      if (typeof artifactFile !== "string" || !artifactFile.startsWith(prefix)
        || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.zst$/.test(artifactFile)) {
        throw new Error(t`更新清单不匹配当前应用`);
      }
      let artifact: packageAsset | undefined;
      if (next.artifact.size !== undefined || next.artifact.sha256 !== undefined) {
        if (!validAsset(next.artifact, artifactFile)) throw new Error(t`更新清单不匹配当前应用`);
        artifact = { file: artifactFile, size: next.artifact.size, sha256: next.artifact.sha256 };
      }
      const checksum = await readChecksumManifest(info, "macos", next.hash);
      const pkgName = `toonflow-${next.version}-macos-${process.arch}.pkg`;
      const pkg = validAsset(next.pkg, pkgName) ? next.pkg : undefined;
      const release: appTarget = { version: next.version, hash: next.hash, baseUrl, artifactFile, artifact, checksum, pkg };
      if (await resolveVerifiedReadyBundle(release)) state.updateReady = true;
      target = release;
      state.updateAvailable = true;
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
    }
    return state;
  }

  async function downloadUpdate() {
    if (busy) throw new Error(t`已有更新任务正在执行`);
    if (!target || !state.updateAvailable || target.baseUrl !== local.baseUrl) throw new Error(t`暂无可安装的更新`);
    busy = true;
    state.error = "";
    state.updateReady = false;
    let staging: string | undefined;
    try {
      await ensurePrivateDir(paths.cache);
      await ensurePrivateDir(paths.readyDir);
      await ensurePrivateDir(paths.stateDir);
      if (await resolveVerifiedReadyBundle(target)) {
        state.updateReady = true;
        return;
      }
      staging = await mkdtemp(join(paths.cache, "staging-"));
      const archivePath = join(staging, target.artifactFile);
      await downloadArtifact(target.baseUrl, target.artifactFile, archivePath, progress => {
        updateProgress = progress;
      }, target.artifact);

      const compressed = await file(archivePath).arrayBuffer();
      const tarBytes = Bun.zstdDecompressSync(new Uint8Array(compressed));
      if (tarBytes.byteLength > maxTarSize || tarBytes.byteLength !== target.checksum.tarSize) {
        throw new Error(t`更新归档大小与校验清单不一致`);
      }
      const tarSha256 = createHash("sha256").update(tarBytes).digest("hex");
      if (tarSha256 !== target.checksum.tarSha256) {
        throw new Error(t`更新归档校验失败`);
      }
      const tarPath = join(staging, "app.tar");
      await write(tarPath, tarBytes);
      await rm(archivePath, { force: true });

      // 使用 UTF-8 locale 避免 bsdtar 把中文等非 ASCII 文件名转义为八进制反斜杠序列而被误拒。
      const tarOptions = { env: { ...process.env, ...tarEnv }, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 };
      const [listing, verbose] = await Promise.all([
        execFileAsync("/usr/bin/tar", ["-tf", tarPath], tarOptions),
        execFileAsync("/usr/bin/tar", ["-tvf", tarPath], tarOptions),
      ]);
      const bundleName = validateTarMembers(listing.stdout);
      validateTarVerboseListing(verbose.stdout);

      const extractDir = join(staging, "extract");
      await mkdir(extractDir, { mode: 0o700 });
      await execFileAsync("/usr/bin/tar", ["-xf", tarPath, "--no-same-owner", "-C", extractDir], {
        env: { ...process.env, ...tarEnv },
        timeout: 300_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      await rm(tarPath, { force: true });

      const stagedAppPath = join(extractDir, bundleName);
      try {
        await verifyExtractedBundle(stagedAppPath, resourcesDirectory, {
          identifier: local.identifier,
          channel: local.channel,
          version: target.version,
          hash: target.hash,
        }, local.version);
      } catch (error) {
        if (isMissingRuntimeInfoError(error)) {
          await invalidateReadyBundle(target.hash);
          await runPkgFallback(target, error.message);
        }
        throw error;
      }
      await stripQuarantine(stagedAppPath);

      const readyBundleDir = join(staging, "readyBundle");
      await mkdir(readyBundleDir, { mode: 0o700 });
      await rename(stagedAppPath, join(readyBundleDir, bundleName));
      const meta: readyMeta = {
        version: target.version,
        hash: target.hash,
        bundleName,
        identifier: local.identifier,
        channel: local.channel,
        tarSha256,
        tarSize: tarBytes.byteLength,
        createdAt: Date.now(),
      };
      await writeAtomic(join(readyBundleDir, "meta.json"), JSON.stringify(meta));
      const targetReadyDir = join(paths.readyDir, target.hash);
      await rm(targetReadyDir, { recursive: true, force: true });
      await rename(readyBundleDir, targetReadyDir);
      state.updateReady = true;
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      busy = false;
      updateProgress = undefined;
      if (staging) await rm(staging, { recursive: true, force: true });
    }
  }

  async function applyUpdate() {
    if (busy) throw new Error(t`已有更新任务正在执行`);
    if (!target || !state.updateReady || target.baseUrl !== local.baseUrl) throw new Error(t`请先下载当前版本的更新包`);
    busy = true;
    state.error = "";
    try {
      checkRunningVersion();
      const ready = resolveReadyBundle(target);
      if (!ready) {
        await invalidateReadyBundle(target.hash);
        throw new Error(t`已准备的更新包无效，请重新下载`);
      }
      try {
        await verifyExtractedBundle(ready.bundlePath, resourcesDirectory, {
          identifier: local.identifier,
          channel: local.channel,
          version: target.version,
          hash: target.hash,
        }, local.version);
      } catch (error) {
        // 复验失败时清理已准备缓存并重置 updateReady，允许用户重新下载。
        await invalidateReadyBundle(target.hash);
        if (isMissingRuntimeInfoError(error)) {
          await runPkgFallback(target, error.message);
        }
        throw error;
      }

      const appPath = await realpath(resolve(resourcesDirectory, "../.."));
      if (!isSafeAppBundlePath(appPath)) {
        await runPkgFallback(target, t`当前应用安装路径不支持原地热更新`);
      }
      if (isAppTranslocated(appPath)) {
        await runPkgFallback(target, t`当前应用运行在只读隔离位置，无法原地热更新`);
      }

      const parentDir = dirname(appPath);
      let readOnlyVolume = false;
      let needsElevation = false;
      for (const path of [parentDir, appPath]) {
        try {
          await access(path, constants.W_OK);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "EROFS") readOnlyVolume = true;
          else needsElevation = true;
        }
      }
      if (readOnlyVolume) {
        await runPkgFallback(target, t`当前应用位于只读卷，无法原地热更新`);
      }
      // /Applications 可对管理员开放写权，但首次 .pkg 安装的 .app 属主常为 root，必须同时检查属主。
      const appStat = await lstat(appPath);
      const currentUid = process.getuid!();
      const currentGid = process.getgid!();
      if (appStat.uid !== currentUid) needsElevation = true;

      let consoleUser = "";
      if (needsElevation) {
        consoleUser = userInfo().username;
        if (currentUid <= 0 || currentGid < 0 || consoleUser === "root" || !/^[a-zA-Z0-9._-]+$/.test(consoleUser)) {
          await runPkgFallback(target, t`无法确定当前登录用户以完成提权更新`);
        }
      }

      await ensurePrivateDir(paths.cache);
      await ensurePrivateDir(paths.stateDir);
      const attemptId = randomUUID().replaceAll("-", "");
      const appBaseName = basename(appPath);
      const tempNewPath = join(parentDir, `.${appBaseName}.update-new-${attemptId}`);
      const backupPath = join(parentDir, `.${appBaseName}.update-backup-${attemptId}`);
      const confirmedMarker = join(paths.stateDir, `confirmed-${attemptId}`);
      const failedMarker = join(paths.stateDir, `failed-${attemptId}`);
      const pids = await collectAppPids(appPath);

      const attempt: pendingAttempt = {
        attemptId,
        appPath,
        backupPath,
        targetVersion: target.version,
        targetHash: target.hash,
        previousVersion: local.version,
        previousHash: local.hash,
        createdAt: Date.now(),
      };
      await writeAtomic(paths.pendingAttemptPath, JSON.stringify(attempt));

      const scriptArgs = [
        attemptId,
        ready.bundlePath,
        appPath,
        tempNewPath,
        backupPath,
        confirmedMarker,
        failedMarker,
        paths.lastFailurePath,
        target.version,
        target.hash,
        needsElevation ? "1" : "0",
        String(currentUid),
        String(currentGid),
        consoleUser,
        ...pids.map(String),
      ];

      if (needsElevation) {
        try {
          await execFileAsync("/usr/bin/osascript", ["-e", elevateScript, replaceScript, ...scriptArgs], {
            timeout: 120_000,
            maxBuffer: 64 * 1024,
          });
        } catch {
          rmSync(paths.pendingAttemptPath, { force: true });
          await runPkgFallback(target, t`管理员授权已取消或失败，未替换当前应用`);
        }
      } else {
        try {
          const child = spawn("/bin/sh", ["-c", replaceScript, "toonflowUpdater", ...scriptArgs], {
            detached: true,
            stdio: "ignore",
          });
          await once(child, "spawn");
          child.unref();
        } catch (error) {
          rmSync(paths.pendingAttemptPath, { force: true });
          throw error;
        }
      }

      // 延迟退出确保 HTTP 响应先返回给前端；quit 由宿主包在 quitApproval.run(true, ...) 内。
      setTimeout(() => lifecycle.quit(0), 150);
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      busy = false;
    }
  }

  return {
    getLocalInfo,
    checkForUpdate,
    updateInfo: () => ({ ...state, installError, updateProgress }),
    downloadUpdate,
    applyUpdate,
  };
}
