/**
 * credentials.ts:凭证持久面 + 续期权。
 *
 * 硬规矩(PROTOCOL §3.1 / TV-07):
 *  - refresh 是**一次性轮换**的:换新后旧值立刻作废;
 *  - 旧 refresh 被再次提交 = 泄露信号 → 服务端吊销该用户**全部会话**;
 *  - 所以:①同一时刻全进程只允许一个续期在飞(串行/single-flight);
 *          ②新 refresh **必须先落盘成功,才允许继续使用**(崩溃窗口内重用旧值会被判重放)。
 */

export interface CredentialState {
  deviceId?: string;
  accessToken?: string;
  refreshToken?: string;
  /** RFC3339 字符串(AUTH_OK.expires_at)。 */
  expiresAt?: string;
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
