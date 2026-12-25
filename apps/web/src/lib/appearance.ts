import { ref, watchEffect, type Ref } from "vue";
import { normalizeLocale } from "@toonflow/i18n";

export const defaultUiSettings = { theme: "dark", language: "system", primaryColor: "#409eff", fontScale: 100, mobileScale: 75, radius: 8, startupAnimation: true };

// 设置预览和宿主共用系统状态。自动蓝只在读取时解析，不写回个人设置或站点草稿。
const systemDark = ref(false);
function isDarkTheme(theme: string) {
  return theme === "system" ? systemDark.value : theme === "dark";
}

// 登录页也使用同一套外观规则，不需要加载创作端或读取账号设置。
export function resolveUiSettings(ui: Record<string, unknown>) {
  const theme = ui.theme === "light" || ui.theme === "dark" || ui.theme === "system" ? ui.theme : defaultUiSettings.theme;
  // 显式选择的天空蓝也要保留，不能用它是否等于旧默认色来判断。
  const primaryColor = typeof ui.primaryColor === "string" && /^#[\da-f]{6}$/i.test(ui.primaryColor)
    ? ui.primaryColor : isDarkTheme(theme) ? "#0a84ff" : "#0071e3";
  return {
    language: normalizeLocale(ui.language) ?? "system" as const,
    theme,
    primaryColor,
    fontScale: typeof ui.fontScale === "number" && Number.isFinite(ui.fontScale) ? Math.min(125, Math.max(85, ui.fontScale)) : defaultUiSettings.fontScale,
    mobileScale: typeof ui.mobileScale === "number" && Number.isFinite(ui.mobileScale) ? Math.min(100, Math.max(50, ui.mobileScale)) : defaultUiSettings.mobileScale,
    radius: typeof ui.radius === "number" && Number.isFinite(ui.radius) ? Math.min(16, Math.max(0, ui.radius)) : defaultUiSettings.radius,
    startupAnimation: ui.startupAnimation !== false,
  };
}

export type UiSettings = ReturnType<typeof resolveUiSettings>;

// 按 sRGB 相对亮度选择实心按钮的黑白前景。自选色接近底色时只调整描边，不改用户选色。
function relativeLuminance(color: string) {
  const [red, green, blue] = [1, 3, 5].map(start => {
    const channel = parseInt(color.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export function registerAppearance(uiSettings: Readonly<Ref<UiSettings>>) {
  const hostWindow = window as Window & {
    __electrobunSendToHost?: (message: { type: "appearance"; dark: boolean; backgroundColor: string; textColor: string }) => void;
  };
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  systemDark.value = systemTheme.matches;
  const updateSystemTheme = (event: MediaQueryListEvent) => { systemDark.value = event.matches; };
  systemTheme.addEventListener("change", updateSystemTheme);
  const stop = watchEffect(() => {
    const { theme, primaryColor, fontScale, radius } = uiSettings.value;
    const dark = isDarkTheme(theme);
    const luminance = relativeLuminance(primaryColor);
    const root = document.documentElement;
    root.classList.toggle("dark", dark);
    root.setAttribute("theme-mode", dark ? "dark" : "light");
    root.style.colorScheme = dark ? "dark" : "light";
    root.style.fontSize = `${(16 * fontScale) / 100}px`;
    root.style.setProperty("--ui-radius", `${radius}px`);
    root.style.setProperty("--el-color-primary", primaryColor);
    root.style.setProperty("--uiOnAccent", luminance > 0.179 ? "#000" : "#fff");
    // 兼顾选中底色上的焦点环和悬停图标，过暗或过亮的自选色只混入黑白增强对比。
    root.style.setProperty("--uiFocus", (dark ? luminance < 0.225 : luminance > 0.21)
      ? `color-mix(in srgb, ${primaryColor} 45%, ${dark ? "#fff" : "#000"})` : primaryColor);
    for (let level = 1; level <= 9; level++) {
      root.style.setProperty(`--el-color-primary-light-${level}`,
        `color-mix(in srgb, ${primaryColor} ${100 - level * 10}%, var(--uiSurface))`);
    }
    root.style.setProperty("--el-color-primary-dark-2", `color-mix(in srgb, ${primaryColor} 80%, ${dark ? "#fff" : "#000"})`);
    if (window === window.top && hostWindow.__electrobunSendToHost) {
      const style = getComputedStyle(root);
      hostWindow.__electrobunSendToHost({
        type: "appearance",
        dark,
        backgroundColor: style.getPropertyValue("--el-bg-color").trim(),
        textColor: style.getPropertyValue("--el-text-color-primary").trim(),
      });
    }
  });
  return () => {
    stop();
    systemTheme.removeEventListener("change", updateSystemTheme);
  };
}
