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
  configure: (proxy: {
    on: (event: string, fn: (req: Req) => void) => void;
  }) => {
    const strip = (req: Req) => req.removeHeader("origin");
    proxy.on("proxyReq", strip);
    proxy.on("proxyReqWs", strip);
  },
};

export default defineConfig({
  plugins: [svelte()],
  server: {
    port: 5273,
    host: "127.0.0.1",
    proxy: {
      "/v1": { target: BACKEND, changeOrigin: false, secure: false, ...stripOrigin },
      "/files": { target: BACKEND, changeOrigin: false, secure: false, ...stripOrigin },
      "/ws": { target: BACKEND, ws: true, changeOrigin: false, secure: false, ...stripOrigin },
    },
  },
  build: { target: "es2022", sourcemap: false },
});
