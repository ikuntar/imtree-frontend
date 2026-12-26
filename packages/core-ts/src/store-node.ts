/**
 * store-node.ts:Node 侧持久化存储(原子写快照)。
 *
 * 用途:桌面壳/CLI/集成测试。浏览器侧换 IndexedDB,实现同一 Store 接口。
 * 写入策略:变更后置脏 → 合并到一个 microtask/定时器后**原子落盘**(临时文件 fsync + rename),
 * 崩溃时最多丢最后一次未落盘的变更,不会写坏文件(与后端 state.json 同一手法)。
 */

import { randomBytes } from "node:crypto";
import { constants, readFileSync, writeFileSync, renameSync, mkdirSync, fsyncSync, openSync, closeSync, writeSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

import { MemoryStore } from "./store.ts";
import type { ConvMeta, ConvState, Store, StoreSnapshot, StoredMessage } from "./store.ts";

export class FileBackedStore implements Store {
  private inner: MemoryStore;
  private path: string;
  private flushQueued = false;
  private closed = false;
  /** 最近一次落盘错误(宿主可读取上报;不抛出以免打断消息处理)。 */
  lastError: Error | null = null;

  private constructor(path: string, snap?: StoreSnapshot) {
    this.path = path;
    this.inner = new MemoryStore();
    if (snap) this.inner.restore(snap);
  }

  /** 打开(文件不存在=空库);文件损坏时抛错,由宿主决定提示用户或重建。 */
  static open(path: string): FileBackedStore {
    let snap: StoreSnapshot | undefined;
    try {
      const raw = readFileSync(path, "utf8");
      snap = JSON.parse(raw) as StoreSnapshot;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "ENOENT") throw new Error(`本地库读取失败(${path}): ${err.message}`);
    }
    return new FileBackedStore(path, snap);
  }

  getConv(convId: string): ConvState | undefined {
    return this.inner.getConv(convId);
  }

  putConv(state: ConvState): void {
    this.inner.putConv(state);
    this.scheduleFlush();
  }

  putMessages(convId: string, msgs: StoredMessage[]): void {
    this.inner.putMessages(convId, msgs);
    this.scheduleFlush();
  }

  messages(convId: string, fromSeq?: number, toSeq?: number): StoredMessage[] {
    return this.inner.messages(convId, fromSeq, toSeq);
  }

  convOrder(): string[] {
    return this.inner.convOrder();
  }

  getMeta(convId: string): ConvMeta | undefined {
    return this.inner.getMeta(convId);
  }

  putMeta(meta: ConvMeta): void {
    this.inner.putMeta(meta);
    this.scheduleFlush();
  }

  allMeta(): ConvMeta[] {
    return this.inner.allMeta();
  }

  searchMessages(query: string, opts?: { convId?: string; limit?: number }): Array<{ conv_id: string; msg: StoredMessage }> {
    return this.inner.searchMessages(query, opts);
  }

  snapshot(): StoreSnapshot {
    return this.inner.snapshot();
  }

  restore(snap: StoreSnapshot): void {
    this.inner.restore(snap);
    this.scheduleFlush();
  }

  /** 立即落盘(关闭前/关键提交后调用)。 */
  flush(): void {
    if (this.closed) return;
    const data = JSON.stringify(this.inner.snapshot());
    let tmp = "";
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      tmp = `${this.path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        writeSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.path);
      tmp = "";
      this.lastError = null;
    } catch (e) {
      if (tmp) {
        try {
          unlinkSync(tmp);
        } catch {
          /* ignore */
        }
      }
      this.lastError = e instanceof Error ? e : new Error(String(e));
    }
  }

  close(): void {
    this.flush();
    this.closed = true;
  }

  private scheduleFlush(): void {
    if (this.flushQueued || this.closed) return;
    this.flushQueued = true;
    // 合并同一轮事件里的多次写入(不引入额外定时器,避免拖住进程退出)
    queueMicrotask(() => {
      this.flushQueued = false;
      this.flush();
    });
  }
}

/** 便捷函数:直接写一个快照文件(测试/导出用)。 */
export function writeSnapshot(path: string, snap: StoreSnapshot): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(snap), { mode: 0o600 });
}
