/**
 * stores/admin.svelte.ts:管理台领域 store(用户/邀请/会话治理/审计)。
 *
 * 从 state.svelte.ts 拆出;AppState 用门面 getter/setter 与同名方法保持对外 API 100% 兼容。
 * 依赖只通过 app 上下文取(svc/meId/error),不反向 import 运行时。
 */
import type {
  AdminAuditResp,
  AdminConvRow,
  AdminInviteRow,
  AdminMailConfig,
  AdminMailPut,
  AdminMailTestResult,
  AdminOverview,
  AdminUserDetail,
  AdminUserRow,
  NodeRow,
} from "@imtree/core/browser";
import type { AppState } from "../state.svelte.ts";
import { friendlyAdminError } from "./errors.ts";

export class AdminStore {
  private app: AppState;

  constructor(app: AppState) {
    this.app = app;
  }

  /** 管理台当前标签页。 */
  adminTab = $state<"overview" | "users" | "invites" | "convs" | "audit">("overview");
  adminOverview = $state<AdminOverview | null>(null);
  adminUsers = $state<AdminUserRow[]>([]);
  adminAdminCount = $state(0);
  adminQuery = $state("");
  adminInvites = $state<AdminInviteRow[]>([]);
  adminConvs = $state<AdminConvRow[]>([]);
  /** 用户详情弹窗数据(null=未打开);关弹窗即清。 */
  adminUserDetail = $state<AdminUserDetail | null>(null);
  /** 会话筛选:all=全部(默认)、grp=群、p2p=单聊。 */
  adminConvType = $state<"all" | "p2p" | "grp">("all");
  /** 会话列表下一页游标(空串=没有下一页)。 */
  adminConvCursor = $state("");
  adminConvHasMore = $state(false);
  /** 会话请求序号:快速切筛选时丢弃迟到的旧响应。 */
  private adminConvSeq = 0;
  adminAudit = $state<AdminAuditResp | null>(null);
  adminAuditDays = $state(7);
  /** 审计动作筛选(空串=全部动作)。 */
  adminAuditAction = $state("");
  /** 刚签发的邀请码(明文只留内存)。 */
  inviteCode = $state<{ id: string; code: string } | null>(null);
  /** 刚重置出的口令(明文只留内存)。 */
  resetPwd = $state<{ id: string; name: string; password: string; generated: boolean } | null>(null);
  /** 管理台·邮件:当前生效配置(null=还没读到)。 */
  adminMail = $state<AdminMailConfig | null>(null);
  /** 最近一次测试发信诊断结果(null=本次未测)。 */
  adminMailTest = $state<AdminMailTestResult | null>(null);
  adminMailBusy = $state(false);
  /** 管理台·节点:全量自助节点列表(GET /v1/nodes?all=1)。 */
  adminNodes = $state<NodeRow[]>([]);
  /** 取一次角色(失败不影响主流程:管理入口只是不出现)。 */
  async loadRole(): Promise<void> {
    if (!this.app.svc) return;
    try {
      const me = await this.app.svc.myProfile();
      this.app.role = me.role;
      this.app.meEmail = "email" in me && typeof me.email === "string" ? me.email : (this.app.svc.self?.email ?? "");
    } catch {
      this.app.role = "member";
    }
  }

  async loadAdminOverview(): Promise<void> {
    if (!this.app.svc) return;
    try {
      this.adminOverview = await this.app.svc.adminOverview();
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  async setAdminUserQuota(id: string, quotaBytes: number | null): Promise<boolean> {
    if (!this.app.svc) return false;
    try {
      const res = await this.app.svc.adminSetUserQuota(id, quotaBytes);
      if (this.adminUserDetail && this.adminUserDetail.id === id) {
        this.adminUserDetail = {
          ...this.adminUserDetail,
          storage: {
            used_bytes: this.adminUserDetail.storage?.used_bytes ?? 0,
            quota_bytes: res.quota_bytes,
            quota_is_custom: res.quota_is_custom,
            default_quota_bytes: res.default_quota_bytes,
            effective_quota_bytes: res.effective_quota_bytes,
          },
        };
      }
      this.app.notice = quotaBytes === null ? "已恢复系统默认配额。" : "已更新用户独立配额。";
      return true;
    } catch (e) {
      this.app.error = friendlyAdminError(e);
      return false;
    }
  }

  async loadAdminUsers(): Promise<void> {
    if (!this.app.svc) return;
    try {
      const r = await this.app.svc.adminListUsers({ q: this.adminQuery.trim() || undefined, limit: 100 });
      // 自己置顶,其余按最后活跃倒序(管理员找人时最常看"最近谁在动")
      this.adminUsers = (r.items ?? []).slice().sort((a, b) => {
        if (a.id === this.app.meId) return -1;
        if (b.id === this.app.meId) return 1;
        return Number(b.last_seen ?? 0) - Number(a.last_seen ?? 0);
      });
      this.adminAdminCount = Number(r.meta?.admin_count ?? 0);
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  async adminCreateUser(name: string, password: string, role: "admin" | "member", email?: string): Promise<boolean> {
    if (!this.app.svc) return false;
    try {
      await this.app.svc.adminCreateUser(name, password, role, email);
      await this.loadAdminUsers();
      return true;
    } catch (e) {
      this.app.error = friendlyAdminError(e);
      return false;
    }
  }

  async adminToggleDisabled(u: AdminUserRow): Promise<void> {
    if (!this.app.svc) return;
    try {
      if (u.disabled) await this.app.svc.adminEnableUser(u.id);
      else await this.app.svc.adminDisableUser(u.id);
      await this.loadAdminUsers();
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  async adminResetUserPassword(u: AdminUserRow): Promise<void> {
    if (!this.app.svc) return;
    try {
      const r = await this.app.svc.adminResetPassword(u.id);
      this.resetPwd = { id: u.id, name: u.name, password: r.password, generated: r.generated };
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  clearResetPassword(): void {
    this.resetPwd = null;
  }

  async adminToggleRole(u: AdminUserRow): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.adminSetRole(u.id, u.role === "admin" ? "member" : "admin");
      await this.loadAdminUsers();
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  async adminKickUser(u: AdminUserRow): Promise<void> {
    if (!this.app.svc) return;
    try {
      const r = await this.app.svc.adminKick(u.id);
      this.app.error = null;
      this.app.notice = r.kicked > 0 ? `已断开 ${r.kicked} 个连接(凭证仍有效)` : "这个人当前不在线。";
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  async loadInvites(): Promise<void> {
    if (!this.app.svc) return;
    try {
      this.adminInvites = await this.app.svc.adminListInvites();
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  async createInvite(note: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      this.inviteCode = await this.app.svc.adminCreateInvite(note);
      await this.loadInvites();
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  clearInviteCode(): void {
    this.inviteCode = null;
  }

  async revokeInvite(id: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.adminRevokeInvite(id);
      await this.loadInvites();
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  /** 用户详情(设备/会话数/存储);失败只报错,不弹空窗。 */
  async loadAdminUserDetail(id: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      this.adminUserDetail = await this.app.svc.adminUserDetail(id);
    } catch (e) {
      this.adminUserDetail = null;
      this.app.error = friendlyAdminError(e);
    }
  }

  clearAdminUserDetail(): void {
    this.adminUserDetail = null;
  }

  /**
   * 拉会话列表:reset=true 从第一页重来(切筛选/冻结后),false 按游标追加下一页。
   * 类型筛选走服务端参数,不在前端过滤(否则分页会漏)。
   */
  async loadAdminConvs(reset = true): Promise<void> {
    if (!this.app.svc) return;
    const cursor = reset ? "" : this.adminConvCursor;
    const seq = ++this.adminConvSeq;
    try {
      const r = await this.app.svc.adminListConvs({
        type: this.adminConvType === "all" ? undefined : this.adminConvType,
        limit: 50,
        cursor: cursor || undefined,
      });
      if (seq !== this.adminConvSeq) return; // 期间又切了筛选/翻了页,这次结果作废
      const items = r.items ?? [];
      this.adminConvs = reset ? items : [...this.adminConvs, ...items];
      this.adminConvCursor = r.next_cursor ?? "";
      this.adminConvHasMore = Boolean(r.next_cursor);
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  /** 追加下一页;没有下一页时不动(按钮也不会出现)。 */
  async loadMoreAdminConvs(): Promise<void> {
    if (!this.adminConvHasMore || !this.adminConvCursor) return;
    await this.loadAdminConvs(false);
  }

  async freezeConv(convId: string, freeze: boolean): Promise<void> {
    if (!this.app.svc) return;
    try {
      const r = await this.app.svc.adminFreezeConv(convId, freeze);
      if (!r.changed) {
        this.app.error = null;
        this.app.notice = freeze ? "本来就是冻结状态。" : "本来就是可写状态。";
      }
      // 冻结会改 updated_ts 排序,按当前筛选重拉第一页,避免列表错位。
      await this.loadAdminConvs(true);
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  async loadAudit(): Promise<void> {
    if (!this.app.svc) return;
    try {
      this.adminAudit = await this.app.svc.adminAudit({
        sinceDays: this.adminAuditDays,
        limit: 200,
        action: this.adminAuditAction || undefined,
      });
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  /** 邮件配置(管理面热配;密码永不回传)。失败只报错,不伪造空配置。 */
  async loadAdminMail(): Promise<void> {
    if (!this.app.svc) return;
    try {
      this.adminMail = await this.app.svc.adminMailConfig();
      this.adminMailTest = null;
    } catch (e) {
      this.adminMail = null;
      this.app.error = friendlyAdminError(e);
    }
  }

  /** 保存动态配置并热生效;成功后用服务端回包刷新 `adminMail`。 */
  async saveAdminMail(body: AdminMailPut): Promise<boolean> {
    if (!this.app.svc) return false;
    this.adminMailBusy = true;
    try {
      this.adminMail = await this.app.svc.adminSaveMail(body);
      this.app.error = null;
      this.app.notice = "邮件配置已保存,已热生效(无需重启)。";
      return true;
    } catch (e) {
      this.app.error = friendlyAdminError(e);
      return false;
    } finally {
      this.adminMailBusy = false;
    }
  }

  /** 删除 DB 动态配置,回落到 env/config/默认值。 */
  async resetAdminMail(): Promise<boolean> {
    if (!this.app.svc) return false;
    this.adminMailBusy = true;
    try {
      this.adminMail = await this.app.svc.adminResetMailConfig();
      this.app.error = null;
      this.app.notice = "已删除动态配置,回落到启动配置。";
      return true;
    } catch (e) {
      this.app.error = friendlyAdminError(e);
      return false;
    } finally {
      this.adminMailBusy = false;
    }
  }

  /** 发一封测试邮件(失败也回 200 诊断 JSON,展示 stage/error,不抛错)。 */
  async testAdminMail(to: string): Promise<void> {
    if (!this.app.svc) return;
    this.adminMailTest = null;
    this.adminMailBusy = true;
    try {
      this.adminMailTest = await this.app.svc.adminTestMail(to.trim() || undefined);
      this.app.error = null;
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    } finally {
      this.adminMailBusy = false;
    }
  }

  /** 作废在途的会话列表请求(登出时调用,避免回写)。 */
  bumpConvSeq(): void {
    this.adminConvSeq++;
  }

  async loadAdminNodes(): Promise<void> {
    if (!this.app.svc) return;
    try {
      this.adminNodes = await this.app.svc.listNodes({ all: true });
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }

  async adminRevokeNode(id: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.revokeNode(id);
      this.app.notice = `已吊销节点 ${id}。`;
      await this.loadAdminNodes();
    } catch (e) {
      this.app.error = friendlyAdminError(e);
    }
  }
}
