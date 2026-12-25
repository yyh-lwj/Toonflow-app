import { $ } from "bun";

// 只加载源码文本，不执行供应商或服务端代码，也不依赖工作区安装的包。
process.chdir(import.meta.dirname + "/..");
const transpiler = new Bun.Transpiler({ loader: "ts" });
const files = [...new Bun.Glob("{providers,scripts}/**/*").scanSync({ dot: true })].sort();
const sources = new Map<string, string>();
const about = "apps/web/src/components/settings/panels/about/index.vue";
let passed = 0;
let failed = 0;
let skipped = 0;

function report(name: string, errors: string[]) {
  if (errors.length) {
    failed++;
    console.error("FAIL", name, errors.join("，"));
  } else {
    passed++;
    console.log("PASS", name);
  }
}

// 语法错误只输出文件名，防止转译器把含密钥的源码行带到终端。
function checkSyntax(path: string, source: string) {
  const blocks = path === about
    ? [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)].map(match => match[1])
    : [source];
  if (!blocks.length || blocks.some(block => !block.trim())) return [path + " 缺少脚本内容"];
  try {
    for (const code of blocks) transpiler.transformSync(code);
    return [];
  } catch {
    return [path + " 转译失败"];
  }
}

function scanSecrets(path: string) {
  const source = sources.get(path) ?? "";
  const token = /(?:sk-|yhbal_)[a-z0-9_-]{12,}/i;
  const assignment = /\b(?:apiKey|balanceToken)\b["']?\s*[:=]\s*(["'`])((?:\\.|(?!\1)[^\\])*?)\1/gi;
  // 空值和明确的表单占位说明允许保留，前缀长串即使在注释中也拦截。
  const placeholder = /^(?:请(?:输入|填写|替换)|在此填写|示例[：:]|占位|your[ _-]*(?:api[ _-]*key|balance[ _-]*token)$|(?:sk-|yhbal_)\.{3}$|<[^>]+>$|\*+$)/i;
  const literal = [...source.matchAll(assignment)].find(match => match[2].trim() && !placeholder.test(match[2].trim()));
  const hit = token.exec(source) ?? literal;
  return hit ? [path + ":" + source.slice(0, hit.index).split("\n").length + " 疑似密钥"] : [];
}

function checkProvider(path: string, required: string[]) {
  const source = sources.get(path);
  if (!source) return ["缺少 " + path];
  const errors: string[] = [];
  try {
    // 用转译后的代码核对特征，注释中提到接口或模型不算实现。
    const code = transpiler.transformSync(source);
    if (!/\bversion\s*:\s*["'][^"'\s]+["']\s*[,}]/.test(code)) errors.push("缺少 version 字面量");
    // 类型导入会在转译时消失，变量形式的动态导入也不会出现在静态依赖表里。
    if (transpiler.scanImports(source).length || /^\s*import\b/m.test(source) || /\b(?:import|require)\s*\(/.test(code)) {
      errors.push("禁止 import/require");
    }
    for (const feature of required) {
      if (!code.includes(feature)) errors.push("缺少 " + feature);
    }
  } catch {
    errors.push("无法解析供应商配置");
  }
  return errors;
}

const syntaxFiles = [
  ...files.filter(path => /^(?:providers|scripts)\/[^/]+\.ts$/.test(path)),
  "appVersion.ts", "apps/server/src/app.ts", "apps/server/src/routes/desktop/diagnostics.ts",
  "apps/server/src/lib/diagnosticsContent.ts", about,
  // 纳入本次热更新与桌面打包相关文件（仅做零依赖语法转译检查）。
  "apps/desktop/scripts/packageMacPkg.ts",
  "apps/desktop/scripts/release.ts",
  "apps/desktop/src/update/packageDownload.ts",
  "apps/desktop/src/update/macAppUpdater.ts",
  "apps/desktop/src/index.ts",
];
const unreadable: string[] = [];
for (const path of new Set([...files, ...syntaxFiles])) {
  try {
    const source = await import("../" + path, { with: { type: "text" } });
    sources.set(path, source.default);
  } catch {
    unreadable.push(path);
  }
}
report("读取源码", unreadable);
report("语法转译", syntaxFiles.flatMap(path => checkSyntax(path, sources.get(path) ?? "")));
report("密钥扫描", files.flatMap(scanSecrets));
report("乘风渡配置", checkProvider("providers/chengfengdu.ts", ["gpt-image-2.6-sunburst-s2", "generateImage"]));
report("云绘配置", checkProvider("providers/yunhuiApi.ts", ["balanceToken", "/api/account/balance"]));

// 无 Git 的源码包允许跳过，工作区中实际发现的空白问题必须失败。
if (!Bun.which("git") || (await $`git rev-parse --is-inside-work-tree`.quiet().nothrow()).exitCode !== 0) {
  skipped++;
  console.log("SKIP git diff --check（Git 不可用或不在工作区）");
} else {
  const result = await $`git diff --check`.quiet().nothrow();
  report("git diff --check", result.exitCode ? ["请在本地检查差异"] : []);
}

if (Bun.argv.includes("--full")) {
  if ((await $`test -d node_modules`.quiet().nothrow()).exitCode !== 0) {
    skipped++;
    console.log("SKIP typecheck（未安装 node_modules）");
  } else {
    const result = await $`bun run typecheck`.nothrow();
    report("typecheck", result.exitCode ? ["类型检查失败"] : []);
  }
}
console.log("静态门禁汇总", "PASS", passed, "FAIL", failed, "SKIP", skipped);
if (failed) process.exitCode = 1;
