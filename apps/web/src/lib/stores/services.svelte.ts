/**
 * stores/services.svelte.ts:服务控制面领域 store(服务/授权/共享目录/会话资源/设备/改密)。
 *
 * 从 state.svelte.ts 拆出;AppState 门面保持 app.services / app.loadServices() 等 API 不变。
 */
import type { GrantRow, NodeRow, TempShareRow, TempShareCreated } from "@imtree/core/browser";
import type { UiConv } from "../demo.ts";
import type { AppState } from "../state.svelte.ts";
import { deriveCloudAddr, friendlyServiceError, shellApp } from "./errors.ts";

export type ShareTarget = {
  kind: "svc" | "share";
  id: string;
  name: string;
  bindConv?: string;
  canGrant: boolean;
  canTempForward: boolean;
};

function friendlyAccountError(e: unknown): string {
  const code = e !== null && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "";
  const msg = e instanceof Error ? e.message : String(e);
  if (code === "ERR_MAIL_UNAVAILABLE" || /ERR_MAIL_UNAVAILABLE|邮件服务/.test(msg))
    return "服务器未配置邮件服务，暂不支持邮箱验证码。";
  if (code === "ERR_CONFLICT" || /邮箱已被占用|已被占用/.test(msg))
    return "这个邮箱已经被占用了，换一个。";
  if (/验证码.*(无效|错误|过期)|(无效|错误|过期).*验证码/.test(msg))
    return "验证码无效或已过期，请重新获取。";
  return friendlyServiceError(e);
}

export class ServicesStore {
  private app: AppState;

  constructor(app: AppState) {
    this.app = app;
  }

  servicesTab = $state<"services" | "grants" | "device">("services");
  /** 当前活动的本地服务端口映射(service_id → 127.0.0.1:port)。 */
  activeMappings = $state<Record<string, string>>({});
  engineBusyId = $state<string | null>(null);
  /** 统一分享弹窗目标。 */
  shareTarget = $state<ShareTarget | null>(null);
  /** 本人的自助节点清单(GET /v1/nodes)。 */
  nodes = $state<NodeRow[]>([]);
  nodesLoading = $state(false);
  /** 用户登录时填的后端地址推导出的"帧口地址"(host:8444),给桌面壳的引擎做默认值。
   *  壳里界面跑在 wails.localhost 上,直接用 location.hostname 会得到 wails.localhost:8444(连不上)。 */
  engineCloud = $state("");
  /** 服务清单(M4;来源标签由服务端算好)。 */
  services = $state<Array<{
    serviceId: string;
    nodeId: string;
    nodeOnline: boolean;
    name: string;
    proto: string;
    directHint: "lan" | "relay";
    lan: string;
    source: "owner" | "grant" | "conv_share" | "share_acl";
    via: string;
  }>>([]);
  servicesLoading = $state(false);
  /** 授权:我持有的 / 我签发的。 */
  grants = $state<{ held: GrantRow[]; issued: GrantRow[] }>({ held: [], issued: [] });
  /** 可挂载共享目录(只做发现)。`reason` 解释"为什么我能看见它"。 */
  shares = $state<Array<{
    id: string;
    nodeId: string;
    node: string;
    name: string;
    path: string;
    bindConv: string;
    online: boolean;
    reason: "public" | "bind_conv" | "grant" | "owner";
    via: string;
  }>>([]);
  /** 本会话的资源(服务 + 目录),由 GET /v1/convs/{id}/resources 聚合。 */
  convRes = $state<{ convId: string; services: Array<{ id: string; name: string; proto: string; nodeId: string; hint: string; via: string }>; shares: Array<{ id: string; name: string; node: string; path: string; online: boolean; reason: string; via: string }>; loading: boolean }>({ convId: "", services: [], shares: [], loading: false });
  /** 我的设备。 */
  devices = $state<Array<{ id: string; ua: string; lastSeen: number; current: boolean }>>([]);
  /** 刚签发的配对口令(明文只留内存,关掉对话框即清)。 */
  pair = $state<{ code: string; expiresAt: number } | null>(null);
  /** 正在给哪个服务发授权。 */
  grantFor = $state<{ serviceId: string; name: string } | null>(null);
  /** 临时分享（QR/一次性 ticket；明文只在这条 created 里出现一次，关闭即清）。 */
  tempFor = $state<{ serviceId: string; name: string } | null>(null);
  tempCreated = $state<TempShareCreated | null>(null);
  tempShares = $state<{ mine: TempShareRow[]; managed: TempShareRow[] }>({ mine: [], managed: [] });
  // ---------------------------------------------------------------- 服务控制面(M4)

  async loadServices(): Promise<void> {
    if (!this.app.svc) return;
    this.servicesLoading = true;
    try {
      this.services = (await this.app.svc.listServices()).map((s) => ({
        serviceId: s.service_id,
        nodeId: s.node_id,
        nodeOnline: Boolean(s.node_online),
        // 节点可能不给展示名(SVC_LIST.name 可空):退回 service_id 的后半段,别显示空白
        name: s.name || s.service_id.replace(/^[^:]+:/, "") || s.service_id,
        proto: s.proto,
        directHint: s.direct_hint === "lan" ? "lan" : "relay",
        lan: s.lan ?? "",
        source: s.source,
        via: s.via ?? "",
      }));
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    } finally {
      this.servicesLoading = false;
    }
  }

  /** 我/群里的会话(授权到群时选目标用)。 */
  get groups(): UiConv[] {
    return this.app.convs.filter((c) => c.kind === "grp");
  }

  /** 发口令:只保留内存,关对话框即清(明文只出现一次)。 */
  async issueCode(ttlSeconds: number): Promise<void> {
    if (!this.app.svc) {
      this.app.error = "演示模式下没有后端,发不了口令。";
      return;
    }
    try {
      this.pair = await this.app.svc.issuePairCode(ttlSeconds);
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  clearPairCode(): void {
    this.pair = null;
  }

  async loadGrants(): Promise<void> {
    if (!this.app.svc) return;
    try {
      this.grants = await this.app.svc.listGrants();
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  async loadTempShares(): Promise<void> {
    if (!this.app.svc) return;
    try {
      const mine = await this.app.svc.listTempShares({ view: "mine" });
      const owned = this.services.filter((s) => s.source === "owner");
      const managedLists = await Promise.all(
        owned.map((s) => this.app.svc!.listTempShares({ view: "managed", serviceId: s.serviceId })),
      );
      const byId = new Map<string, TempShareRow>();
      for (const s of mine) byId.set(s.id, s);
      for (const list of managedLists) for (const s of list) byId.set(s.id, s);
      this.tempShares = { mine, managed: [...byId.values()] };
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  /** 是否能对该服务发起临时分享（属主或持有 svc:forward）。 */
  canTempForward(serviceId: string): boolean {
    if (this.services.find((s) => s.serviceId === serviceId)?.source === "owner") return true;
    const now = Date.now();
    return this.grants.held.some(
      (g) =>
        g.resource === `svc:${serviceId}` &&
        g.perm === "svc:forward" &&
        !g.revoked &&
        (g.kind === "acl" || g.exp > now),
    );
  }

  openTempShare(serviceId: string, name: string): void {
    this.tempFor = { serviceId, name };
    this.tempCreated = null;
    this.app.dialog = "temp";
  }

  async createTempShare(ttlSeconds: number): Promise<void> {
    const s = this.tempFor;
    if (!s || !this.app.svc) return;
    try {
      this.tempCreated = await this.app.svc.createTempShare(s.serviceId, ttlSeconds);
      await this.loadTempShares();
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  async revokeTempShare(id: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      const ok = await this.app.svc.revokeTempShare(id);
      await this.loadTempShares();
      if (!ok) this.app.error = "这条临时分享已经失效或被撤销。";
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  /** 关闭临时分享对话框：清掉内存里的 ticket/链接。 */
  clearTempShare(): void {
    this.tempCreated = null;
    this.tempFor = null;
  }

  async loadNodes(): Promise<void> {
    if (!this.app.svc) return;
    this.nodesLoading = true;
    try {
      this.nodes = await this.app.svc.listNodes();
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    } finally {
      this.nodesLoading = false;
    }
  }

  async revokeNode(id: string): Promise<boolean> {
    if (!this.app.svc) return false;
    try {
      await this.app.svc.revokeNode(id);
      await Promise.all([this.loadNodes(), this.loadServices(), this.loadSharesQuiet()]);
      this.app.notice = "已吊销节点并清理其服务与共享目录。";
      return true;
    } catch (e) {
      this.app.error = friendlyServiceError(e);
      return false;
    }
  }

  private async loadSharesQuiet(): Promise<void> {
    if (!this.app.svc) return;
    try {
      const shares = await this.app.svc.listShares();
      this.shares = shares.map((s) => ({
        id: s.id,
        nodeId: s.node_id,
        node: s.node ?? s.node_id,
        name: s.name || s.id.replace(/^share:[^:]*:/, ""),
        path: s.path ?? "",
        bindConv: s.bind_conv ?? "",
        online: Boolean(s.online),
        reason: (s.visible_reason ?? (s.bind_conv ? "bind_conv" : "public")) as "public" | "bind_conv" | "grant" | "owner",
        via: s.via ?? "",
      }));
    } catch {
      /* ignore */
    }
  }

  /** 服务控制面的一次性刷新(挂载/解绑后调):服务清单 + 目录 + 授权 + 节点。 */
  async loadServiceData(): Promise<void> {
    if (!this.app.svc) return;
    // loadAccount() 内部会刷 grants/nodes(设备/目录/授权/节点同批取),不再重复请求
    await Promise.all([this.loadServices(), this.loadAccount()]);
  }

  openShareDialog(target: ShareTarget): void {
    this.shareTarget = target;
    if (target.kind === "svc") {
      this.tempFor = { serviceId: target.id, name: target.name };
      this.grantFor = { serviceId: target.id, name: target.name };
      this.tempCreated = null;
    }
    this.app.dialog = "share";
    void this.loadGrants();
    if (target.kind === "svc") void this.loadTempShares();
  }

  closeShareDialog(): void {
    this.shareTarget = null;
    this.tempCreated = null;
    this.tempFor = null;
    this.grantFor = null;
    if (this.app.dialog === "share") this.app.dialog = null;
  }

  async shareDirectoryToTarget(shareId: string, target: string, kind: "user" | "conv"): Promise<boolean> {
    if (!this.app.svc) return false;
    try {
      await this.app.svc.shareDirectory({
        shareId,
        principal: kind === "conv" ? `conv:${target}` : target,
        perm: "dav:mount",
      });
      await Promise.all([this.loadGrants(), this.loadSharesQuiet()]);
      this.app.notice = "目录授权已生效。";
      return true;
    } catch (e) {
      this.app.error = friendlyServiceError(e);
      return false;
    }
  }

  /** 刷新壳内当前映射状态。 */
  async refreshEngineMappings(): Promise<void> {
    const shell = shellApp() as unknown as { EngineStatus?: () => Promise<{ running?: boolean; addrs?: Record<string, string> }> } | undefined;
    if (!shell?.EngineStatus) return;
    try {
      const st = await shell.EngineStatus();
      this.activeMappings = st?.running && st.addrs ? { ...st.addrs } : {};
    } catch {
      /* ignore */
    }
  }

  /** 确保本机转发引擎运行（首次缺口令时自动签发 L1 配对并启动）。 */
  async ensureEngineRunning(): Promise<boolean> {
    const shell = shellApp() as unknown as {
      EngineStatus?: () => Promise<{ running?: boolean }>;
      StartEngine?: (cloud: string, caMode: string, caPath: string, code: string, mappings: Record<string, string>) => Promise<unknown>;
    } | undefined;
    if (!shell?.EngineStatus || !shell?.StartEngine) {
      this.app.error = "请使用桌面端或 Android 客户端打开或连接服务。";
      return false;
    }
    const st = await shell.EngineStatus();
    if (st?.running) return true;
    let caMode = (globalThis as unknown as { __imtreeAndroid?: boolean }).__imtreeAndroid ? "self" : "public";
    let caPath = "";
    let cloud = localStorage.getItem("imtree.engineCloud") || this.engineCloud;
    const raw = localStorage.getItem("imtree.lastServer");
    if (raw) {
      try {
        const last = JSON.parse(raw) as { backend?: string; caMode?: string; caPath?: string };
        if (last.caMode === "public" || last.caMode === "self") caMode = last.caMode;
        if (typeof last.caPath === "string") caPath = last.caPath;
        if (!cloud && last.backend) cloud = deriveCloudAddr(last.backend);
      } catch {
        /* ignore */
      }
    }
    if (!cloud) {
      this.app.error = "尚未确定云端帧地址，请到「服务 → 本机设备」检查。";
      return false;
    }
    try {
      await shell.StartEngine(cloud, caMode, caPath, "", {});
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("缺少配对口令") && this.app.svc) {
        const pair = await this.app.svc.issuePairCode(900);
        await shell.StartEngine(cloud, caMode, caPath, pair.code, {});
        return true;
      }
      this.app.error = msg;
      return false;
    }
  }

  /** 就地一键打开（http/ws/webdav）或连接（tcp/udp）服务。 */
  async openOrConnectService(svc: { serviceId: string; proto: string; name?: string }): Promise<string | null> {
    const shell = shellApp() as unknown as {
      MapService?: (sid: string, port: number) => Promise<string>;
      OpenLocalMapping?: (port: number) => Promise<void>;
    } | undefined;
    if (!shell?.MapService) {
      this.app.error = "网页端无法直接映射本地端口，请在桌面端或 Android 客户端操作。";
      return null;
    }
    this.engineBusyId = svc.serviceId;
    try {
      const ok = await this.ensureEngineRunning();
      if (!ok) return null;
      let addr = this.activeMappings[svc.serviceId];
      if (!addr) {
        addr = await shell.MapService(svc.serviceId, 0);
        this.activeMappings = { ...this.activeMappings, [svc.serviceId]: addr };
      }
      const p = svc.proto.toLowerCase();
      if ((p === "http" || p === "ws" || p === "webdav") && shell.OpenLocalMapping) {
        const port = Number(addr.split(":").pop());
        if (Number.isFinite(port) && port > 0) await shell.OpenLocalMapping(port);
      } else {
        this.app.notice = `已映射 ${svc.name || svc.serviceId} → ${addr}`;
      }
      return addr;
    } catch (e) {
      this.app.error = e instanceof Error ? e.message : String(e);
      return null;
    } finally {
      this.engineBusyId = null;
    }
  }

  async stopServiceMapping(serviceId: string): Promise<void> {
    const shell = shellApp() as unknown as { UnmapService?: (sid: string) => Promise<void> } | undefined;
    if (!shell?.UnmapService) return;
    try {
      await shell.UnmapService(serviceId);
      const next = { ...this.activeMappings };
      delete next[serviceId];
      this.activeMappings = next;
    } catch (e) {
      this.app.error = e instanceof Error ? e.message : String(e);
    }
  }

  /** 分享服务:principal 不含冒号时按人处理(服务端也会补 `user:`)。
   *  到人 → 2 小时(服务端夹 ≤7200);到群 → 长期(exp_seconds=0)。 */
  async shareService(
    target: string,
    kind: "user" | "conv",
    perm: "svc:connect" | "svc:forward" = "svc:connect",
    serviceId?: string,
  ): Promise<boolean> {
    const sid = serviceId || this.shareTarget?.id || this.grantFor?.serviceId;
    if (!this.app.svc || !sid) return false;
    try {
      await this.app.svc.shareService({
        serviceId: sid,
        principal: kind === "conv" ? `conv:${target}` : target,
        perm,
        expSeconds: kind === "conv" ? 0 : 7200,
      });
      await Promise.all([this.loadGrants(), this.loadNodes()]);
      this.app.notice = perm === "svc:forward" ? "已授权连接并允许再临时转发。" : "授权已生效。";
      if (this.app.dialog === "grant") {
        this.app.dialog = null;
        this.grantFor = null;
      }
      return true;
    } catch (e) {
      this.app.error = friendlyServiceError(e);
      return false;
    }
  }

  async revokeGrant(id: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      const ok = await this.app.svc.revokeGrant(id);
      this.grants = {
        held: this.grants.held,
        issued: this.grants.issued.map((g) => (g.id === id ? { ...g, revoked: true } : g)),
      };
      if (!ok) this.app.error = "这条授权已经不在了(可能已撤销)。";
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  async loadAccount(): Promise<void> {
    if (!this.app.svc) return;
    try {
      const [devices, shares] = await Promise.all([this.app.svc.listDevices(), this.app.svc.listShares()]);
      // 同一 device_id 可能出现多行(多枚凭证/重复登记):按 id 合并,取最近一次活跃,
      // 任一行标了 current 就是本机 —— 否则 Svelte 的 keyed each 会直接抛 each_key_duplicate。
      const byId = new Map();
      for (const d of devices) {
        const id = d.device_id;
        const prev = byId.get(id);
        const next = {
          id,
          ua: d.ua || prev?.ua || "",
          lastSeen: Math.max(Number(d.last_seen ?? 0), prev?.lastSeen ?? 0),
          current: Boolean((d as { current?: boolean }).current) || Boolean(prev?.current),
        };
        byId.set(id, next);
      }
      this.devices = [...byId.values()].sort(
        (a, b) => Number(b.current) - Number(a.current) || b.lastSeen - a.lastSeen,
      );
      this.shares = shares.map((s) => ({
        id: s.id,
        nodeId: s.node_id,
        node: s.node ?? s.node_id,
        name: s.name || s.id.replace(/^share:[^:]*:/, ""),
        path: s.path ?? "",
        bindConv: s.bind_conv ?? "",
        online: Boolean(s.online),
        reason: (s.visible_reason ?? (s.bind_conv ? "bind_conv" : "public")) as "public" | "bind_conv" | "grant" | "owner",
        via: s.via ?? "",
      }));
      await Promise.all([this.loadGrants(), this.loadNodes()]);
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  async revokeDevice(id: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.revokeDevice(id);
      this.devices = this.devices.filter((d) => d.id !== id);
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  async changePassword(oldPwd: string, newPwd: string): Promise<boolean> {
    if (!this.app.svc) return false;
    try {
      await this.app.svc.changePassword(oldPwd, newPwd);
      return true;
    } catch (e) {
      this.app.error = friendlyServiceError(e);
      return false;
    }
  }

  async sendAccountEmailCode(
    purpose: "change_password" | "change_email_old" | "change_email_new" | "bind_email",
    newEmail?: string,
  ): Promise<number | null> {
    if (!this.app.svc) return null;
    try {
      const r = await this.app.svc.sendAccountEmailCode(purpose, newEmail);
      return r.cooldown_secs;
    } catch (e) {
      this.app.error = friendlyAccountError(e);
      return null;
    }
  }

  async changePasswordByEmailCode(emailCode: string, newPwd: string): Promise<boolean> {
    if (!this.app.svc) return false;
    try {
      await this.app.svc.changePasswordByEmailCode(emailCode, newPwd);
      return true;
    } catch (e) {
      this.app.error = friendlyAccountError(e);
      return false;
    }
  }

  async changeEmail(body: {
    new_email: string;
    new_email_code: string;
    password?: string;
    old_email_code?: string;
  }): Promise<{ ok: boolean; status?: "bound" | "changed"; revokedOthers?: boolean }> {
    if (!this.app.svc) return { ok: false };
    try {
      const res = await this.app.svc.changeEmail(body);
      this.app.meEmail = res.email;
      return { ok: true, status: res.status, revokedOthers: res.revoked_others };
    } catch (e) {
      this.app.error = friendlyAccountError(e);
      return { ok: false };
    }
  }

  /** 拉本会话资源(抽屉打开 / 切会话时调)。 */
  async loadConvResources(convId: string): Promise<void> {
    if (!this.app.svc) return;
    this.convRes = { ...this.convRes, convId, loading: true };
    try {
      const r = await this.app.svc.convResources(convId);
      this.convRes = {
        convId,
        loading: false,
        services: r.services.map((x) => ({
          id: x.service_id,
          name: x.name || x.service_id.replace(/^[^:]+:/, ""),
          proto: x.proto,
          nodeId: x.node_id,
          hint: x.direct_hint,
          via: x.via ?? (x.bind_conv ? `conv:${x.bind_conv}` : ""),
        })),
        shares: r.shares.map((x) => ({
          id: x.id,
          name: x.name || x.id.replace(/^share:[^:]*:/, ""),
          node: x.node ?? x.node_id,
          path: x.path ?? "",
          online: Boolean(x.online),
          reason: x.visible_reason ?? "",
          via: x.via ?? "",
        })),
      };
    } catch (e) {
      this.convRes = { convId, services: [], shares: [], loading: false };
      this.app.error = friendlyServiceError(e);
    }
  }

  /** 把目录挂到会话 / 解绑(仅属主或管理员;失败信息由后端给)。 */
  async bindShareToConv(shareId: string, convId: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.bindShare(shareId, convId);
      await this.loadServiceData();
      if (this.app.activeId === convId) await this.loadConvResources(convId);
      this.app.notice = "已挂到会话。";
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

  async unbindShare(shareId: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.unbindShare(shareId);
      await this.loadServiceData();
      if (this.app.activeId) await this.loadConvResources(this.app.activeId);
      this.app.notice = "已解绑(此后只按授权行可见)。";
    } catch (e) {
      this.app.error = friendlyServiceError(e);
    }
  }

}
