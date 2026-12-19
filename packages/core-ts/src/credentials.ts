/**
 * credentials.ts:凭证持久面 + 续期权。
 *
 * 硬规矩(PROTOCOL §3.1 / TV-07):
 *  - refresh 是**一次性轮换**的:换新后旧值立刻作废;
 *  - 旧 refresh 被再次提交 = 泄露信号 → 服务端吊销该用户**全部会话**;
 *  - 所以:①同一时刻全进程只允许一个续期在飞(串行/single-flight);
 *          ②新 refresh **必须先落盘成功,才允许继续使用**(崩溃窗口内重用旧值会被判重放)。
 */

import type { KvBackend } from "./kv.ts";

export interface CredentialState {
  deviceId?: string;
  accessToken?: string;
  refreshToken?: string;
  /** RFC3339 字符串(AUTH_OK.expires_at)。 */
  expiresAt?: string;
  /** 已提交给服务端但尚未收到轮换响应的 refresh 摘要(SHA-256 hex)，跨刷新防重放。 */
  spentRefreshHash?: string;
}
export interface CredentialStore {
  load(): Promise<CredentialState | undefined>;
  /** 必须落盘成功才返回;抛错即视为"新凭证未生效"。 */
  save(state: CredentialState): Promise<void>;
}

/** 内存实现(测试/临时客户端;Web 用 IndexedDB,桌面/安卓用系统凭据库)。 */
export class MemoryCredentials implements CredentialStore {
  private state: CredentialState | undefined;

  constructor(initial?: CredentialState) {
    this.state = initial;
  }

  async load(): Promise<CredentialState | undefined> {
    return this.state ? { ...this.state } : undefined;
  }

  async save(state: CredentialState): Promise<void> {
    this.state = { ...state };
  }
}

/**
 * IndexedDB / 键值后端实现(Web 端用)。
 *
 * `save` 的失败**必须向上抛**:调用方(client.authWith)把"落盘失败"当成鉴权失败处理,
 * 绝不带着未持久化的 refresh 继续跑(否则崩溃窗口里重用旧值 = 服务端判重放、全端吊销)。
 */
export class KvCredentials implements CredentialStore {
  private kv: KvBackend;
  private key: string;

  constructor(kv: KvBackend, key = "credentials") {
    this.kv = kv;
    this.key = key;
  }

  async load(): Promise<CredentialState | undefined> {
    const v = await this.kv.get("kv", this.key);
    return v ? ({ ...(v as CredentialState) } as CredentialState) : undefined;
  }

  async save(state: CredentialState): Promise<void> {
    await this.kv.put("kv", this.key, { ...state });
  }

  /** 清凭证(遇 ERR_TOKEN_REVOKED 引导重登时调用)。 */
  async clear(): Promise<void> {
    await this.kv.delete("kv", this.key);
  }
}
