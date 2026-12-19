import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

/**
 * 开发期联调(本机 WSL 里的 imtreed,自签 CA):
 * 浏览器同源打 http://127.0.0.1:5273,由 Vite 反向代理到 https://127.0.0.1:8443 ——
 * 于是开发期不需要信任自签证书、也不需要后端配 CORS。
 *
 * 代理层顺手**摘掉 Origin 头**:后端的 /ws 对带 Origin 的升级按 allowed_origins 白名单校验,
 * 摘掉之后走的是"非浏览器客户端"分支(与 CLI/原生端同路径)。注意 WS 升级走的是
 * `proxyReqWs` 事件,不是 `proxyReq` —— 只挂前者会表现为 1006 断开(踩过)。
 * 生产(ECS 公共证书 + allowed_origins)不走这层。
 */
const BACKEND = process.env.IMTREE_DEV_BACKEND ?? "https://127.0.0.1:8443";

type Req = { removeHeader: (name: string) => void };
const stripOrigin = {
  configure: (proxy: { on: (event: string, fn: (req: Req) => void) => void }) => {
    const strip = (req: Req) => req.removeHeader("origin");
    proxy.on("proxyReq", strip);
    proxy.on("proxyReqWs", strip);
  },
};

/**
 * 生产构建注入严格 CSP(meta 形态,静态托管也能生效;正式部署应同时由反代下发同名头)。
 * 开发期不注入:Vite 的 HMR 需要内联脚本与 ws 连接。
 * 注意 `style-src 'unsafe-inline'`:Svelte 会给组件样式注入 <style>,但**没有**任何内联脚本。
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  // 桌面壳里界面跑在 http://wails.localhost,接口在同机回环反代(127.0.0.1:随机端口)
  // → 必须显式放行回环的 http/ws,否则 fetch/WS 会被 CSP 拦掉(实测:请求根本没发出去)
  "connect-src 'self' https: wss: http://127.0.0.1:* ws://127.0.0.1:*",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  // 注意: 浏览器按规范忽略 <meta> 中的 frame-ancestors，防点击劫持(frame-ancestors 'none' + X-Frame-Options: DENY)
  // 由 proxy.go 及生产反代通过 HTTP 响应头下发。
  "object-src 'none'",
].join("; ");

const injectCsp = {
  name: "imtree-inject-csp",
  apply: "build" as const,
  transformIndexHtml(html: string) {
    return html.replace(
      "</head>",
      `    <meta http-equiv="Content-Security-Policy" content="${CSP}" />\n  </head>`,
    );
  },
};

export default defineConfig({
  // 桌面壳(Wails)把产物嵌入 exe,资源从自定义 scheme 取:绝对路径 /assets/... 不可靠,
  // 所以桌面构建用相对路径(`VITE_BASE=./`);浏览器部署保持 "/"。
  base: process.env.VITE_BASE ?? "/",
  plugins: [svelte(), injectCsp],
  server: {
    port: 5273,
    host: "127.0.0.1",
    proxy: {
      "/v1": { target: BACKEND, changeOrigin: false, secure: false, ...stripOrigin },
      "/files": { target: BACKEND, changeOrigin: false, secure: false, ...stripOrigin },
      // 必须用正则锚定：字符串 key 是前缀匹配，"/s" 会把 "/src/main.ts" 也代理到后端。
      "^/s(?:\\?|$)": { target: BACKEND, changeOrigin: false, secure: false, ...stripOrigin },
      "/proxy": { target: BACKEND, changeOrigin: false, secure: false, ...stripOrigin },
      "/ws": { target: BACKEND, ws: true, changeOrigin: false, secure: false, ...stripOrigin },
    },
  },
  build: { target: "es2022", sourcemap: false },
});
