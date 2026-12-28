/**
 * demoFlag.ts: 离线演示入口开关。
 *
 * 默认关闭：普通用户登录页不显示「查看离线演示」。
 * 仅以下任一方式显式开启：
 *  - 构建环境变量 VITE_DEMO_ONLY=1（纯演示站：直接进入离线演示，不连任何后端）
 *  - 构建环境变量 VITE_ENABLE_DEMO=1（如 UI 审计构建，登录页显示入口）
 *  - 浏览器 localStorage: imtree.demoEnabled = "1"
 *  - URL 显式 ?demo=1（直接进入演示，不显示登录页）
 */
export function demoOnly(): boolean {
  return import.meta.env.VITE_DEMO_ONLY === "1";
}

export function demoEnabled(): boolean {
  if (demoOnly() || import.meta.env.VITE_ENABLE_DEMO === "1") return true;
  try {
    if (localStorage.getItem("imtree.demoEnabled") === "1") return true;
    if (typeof location !== "undefined" && new URLSearchParams(location.search).get("demo") === "1") return true;
  } catch {
    /* 隐私模式下 localStorage 可能不可用：按默认关闭处理 */
  }
  return false;
}
