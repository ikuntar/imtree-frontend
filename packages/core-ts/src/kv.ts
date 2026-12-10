/**
 * kv.ts:持久化后端抽象(键值)。
 *
 * 为什么先抽象一层:IndexedDB 只在浏览器里有,而协议核心要在 Node(测试/CLI/桌面壳)
 * 里跑同一套存储语义。所以把"键值后端"抽出来:
 *  - `IdbKv`:真 IndexedDB(浏览器);
 *  - `MemoryKv`:进程内(单元测试/Node),语义与 IdbKv 一致(异步、按 store 分区)。
 *
 * 分区(对象仓):`convs` 会话游标 / `metas` 会话元数据 / `messages` 消息 /
 * `kv` 杂项(凭证、发送队列)。键都是字符串,值都可结构化克隆。
 */

/** 键值后端:所有方法异步(IndexedDB 同构),失败向上抛(调用方决定是否降级)。 */
export interface KvBackend {
  get(store: string, key: string): Promise<unknown>;
  put(store: string, key: string, value: unknown): Promise<void>;
  delete(store: string, key: string): Promise<void>;
  /** 遍历整个分区(启动时载入用)。 */
  entries(store: string): Promise<Array<{ key: string; value: unknown }>>;
  clear(store: string): Promise<void>;
  clearAll(): Promise<void>;
}

export const KV_STORES = ["convs", "metas", "messages", "kv"] as const;
export type KvStoreName = (typeof KV_STORES)[number];

/** 进程内后端(测试/Node;也作为 IndexedDB 不可用时的降级)。 */
export class MemoryKv implements KvBackend {
  private stores = new Map<string, Map<string, unknown>>();

  private box(store: string): Map<string, unknown> {
    let m = this.stores.get(store);
    if (!m) {
      m = new Map();
      this.stores.set(store, m);
    }
    return m;
  }

  async get(store: string, key: string): Promise<unknown> {
    return clone(this.box(store).get(key));
  }

  async put(store: string, key: string, value: unknown): Promise<void> {
    this.box(store).set(key, clone(value));
  }

  async delete(store: string, key: string): Promise<void> {
    this.box(store).delete(key);
  }

  async entries(store: string): Promise<Array<{ key: string; value: unknown }>> {
    return [...this.box(store).entries()].map(([key, value]) => ({ key, value: clone(value) }));
  }

  async clear(store: string): Promise<void> {
    this.box(store).clear();
  }

  async clearAll(): Promise<void> {
    for (const m of this.stores.values()) m.clear();
  }
}

/**
 * IndexedDB 后端(浏览器)。
 *
 * 单库多分区;`messages` 的键是 `${conv_id}|${seq}`(字符串键,范围扫描靠前缀)。
 * 失败(隐私模式/配额满/被清)抛错 → 由 PersistentStore 决定降级为内存并上报。
 */
export class IdbKv implements KvBackend {
  private db: IDBDatabase;
  private stores: string[];

  private constructor(db: IDBDatabase, stores: string[]) {
    this.db = db;
    this.stores = stores;
  }

  /** 打开(必要时建库)。name 默认 `imtree`。 */
  static open(name = "imtree", version = 1, stores: readonly string[] = KV_STORES): Promise<IdbKv> {
    if (typeof indexedDB === "undefined") {
      return Promise.reject(new Error("当前环境没有 IndexedDB(用 MemoryKv)"));
    }
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const s of stores) {
          if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
        }
      };
      req.onsuccess = () => resolve(new IdbKv(req.result, [...stores]));
      req.onerror = () => reject(req.error ?? new Error("IndexedDB 打开失败"));
      req.onblocked = () => reject(new Error("IndexedDB 被其它标签页阻塞(请关闭重复标签)")); 
    });
  }

  private tx(store: string, mode: IDBTransactionMode): IDBObjectStore {
    if (!this.stores.includes(store)) throw new Error(`未知分区:${store}`);
    return this.db.transaction(store, mode).objectStore(store);
  }

  get(store: string, key: string): Promise<unknown> {
    return wrap(this.tx(store, "readonly").get(key));
  }

  async put(store: string, key: string, value: unknown): Promise<void> {
    const req = this.tx(store, "readwrite").put(value, key);
    await wrap(req);
  }

  async delete(store: string, key: string): Promise<void> {
    await wrap(this.tx(store, "readwrite").delete(key));
  }

  async entries(store: string): Promise<Array<{ key: string; value: unknown }>> {
    const os = this.tx(store, "readonly");
    const keys = (await wrap(os.getAllKeys())) as IDBValidKey[];
    const values = (await wrap(os.getAll())) as unknown[];
    return keys.map((k, i) => ({ key: String(k), value: values[i] }));
  }

  async clear(store: string): Promise<void> {
    await wrap(this.tx(store, "readwrite").clear());
  }

  async clearAll(): Promise<void> {
    for (const s of this.stores) {
      await this.clear(s);
    }
  }

  /** 删库(登出清理用):即使被阻塞/不存在也安全 resolve,避免卡死退出流程。 */
  static deleteDatabase(name: string): Promise<void> {
    if (typeof indexedDB === "undefined") return Promise.resolve();
    return new Promise((resolve) => {
      try {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  close(): void {
    this.db.close();
  }
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 操作失败"));
  });
}

/** 结构化克隆(structuredClone 存在就用它,保证与 IndexedDB 语义一致)。 */
function clone<T>(v: T): T {
  if (v === undefined) return v;
  const sc = (globalThis as { structuredClone?: <U>(x: U) => U }).structuredClone;
  return sc ? sc(v) : (JSON.parse(JSON.stringify(v)) as T);
}
