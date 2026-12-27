import { mount } from "svelte";

import "./app.css";
import App from "./App.svelte";

const target = document.getElementById("app");
if (!target) throw new Error("缺少 #app 挂载点");

export default mount(App, { target });

// PWA:只在生产构建里注册(开发期由 Vite 的 HMR 负责,注册 SW 反而会缓存住旧模块)。
// 只缓存静态壳的 SW,见 public/sw.js —— API(/v1、/files、/ws)一律不经过缓存。
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    const base = import.meta.env.BASE_URL;
    void navigator.serviceWorker.register(`${base}sw.js`, { scope: base }).catch(() => {
      /* 注册失败不影响使用(可能是不安全上下文或隐私模式) */
    });
  });
}
