<script lang="ts">
  /**
   * AdminPane.svelte:管理台(DESIGN §12)。
   *
   * 只对 role=admin 渲染(入口本身在 Rail/TabBar 里按 isAdmin 决定)。
   * 三处护栏必须在前端置灰,不靠服务端 400 兜底:①不能对自己停用/降级;②
   * `meta.admin_count<=1` 时不能动最后一个管理员;③重置口令的明文只显示一次。
   */
  import { onDestroy } from "svelte";
  import { isReservedUserIdName } from "@imtree/core/browser";
  import type { AdminMailConfig, AdminMailPut } from "@imtree/core/browser";
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";
  import { clockTime, fileSize, shortTime } from "./format.ts";

  let tab = $state<"overview" | "users" | "invites" | "convs" | "nodes" | "audit" | "mail">("overview");
  let quotaInputMB = $state("");
  let quotaBusy = $state(false);
  let query = $state("");
  let userStatus = $state<"all" | "active" | "disabled">("all");
  let userRole = $state<"all" | "admin" | "member">("all");
  let newName = $state("");
  let newEmail = $state("");
  let newPwd = $state("");
  let newRole = $state<"member" | "admin">("member");
  let note = $state("");
  let busy = $state(false);
  let copied = $state<string | null>(null);
  let showCreate = $state(false);
  /** 破坏性操作两步确认(点第一次变成"确认?",再点才执行)。 */
  let confirmAct = $state<string | null>(null);
  let searchTimer: ReturnType<typeof setTimeout> | null = null;

  // ---- 邮件配置(管理面热配,GET/PUT/DELETE /v1/admin/mail) ----
  let mailProvider = $state<"" | "smtp" | "log">("");
  let mailHost = $state("");
  let mailPort = $state(465);
  let mailTls = $state<"" | "implicit" | "starttls" | "none">("implicit");
  let mailUser = $state("");
  let mailPassword = $state("");
  let mailClearPassword = $state(false);
  let mailFrom = $state("");
  let mailFromName = $state("");
  let mailTimeout = $state(10);
  let mailDailyLimit = $state(0);
  let mailSoftPct = $state(0);
  let mailPerEmail = $state(0);
  let mailPerInvite = $state(0);
  let mailMxCheck = $state(true);
  let mailLoginCode = $state(true);
  let mailTestTo = $state("");

  onDestroy(() => {
    if (searchTimer) clearTimeout(searchTimer);
  });

  function onKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape" && !document.querySelector("dialog[open]")) confirmAct = null;
  }

  function onQueryInput(): void {
    app.adminQuery = query;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      void app.loadAdminUsers();
    }, 220);
  }

  function runConfirmed(key: string, fn: () => unknown): void {
    if (confirmAct !== key) {
      confirmAct = key;
      return;
    }
    confirmAct = null;
    void fn();
  }

  function diskLevelLabel(level: string | undefined): string {
    switch (level) {
      case "ok":
        return "正常";
      case "warn":
        return "提示（≥75%）";
      case "predict_alert":
        return "预测告警（≥85%）";
      case "write_protect":
        return "写保护（≥90%）";
      case "emergency":
        return "紧急只读（≥96%）";
      default:
        return level || "未知";
    }
  }

  const meId = $derived(app.meId);
  const filteredUsers = $derived(
    app.adminUsers.filter((u) => {
      if (userStatus === "active" && u.disabled) return false;
      if (userStatus === "disabled" && !u.disabled) return false;
      if (userRole !== "all" && u.role !== userRole) return false;
      return true;
    }),
  );

  $effect(() => {
    if (!app.isAdmin) return;
    if (tab === "overview") void app.loadAdminOverview();
    else if (tab === "users") void app.loadAdminUsers();
    else if (tab === "invites") void app.loadInvites();
    else if (tab === "convs") void app.loadAdminConvs();
    else if (tab === "nodes") void app.loadAdminNodes();
    else if (tab === "audit") void app.loadAudit();
    else void refreshMail();
  });

  $effect(() => {
    const d = app.adminUserDetail;
    if (d?.storage?.quota_is_custom) {
      quotaInputMB = String(Math.round(d.storage.effective_quota_bytes ?? d.storage.quota_bytes) / (1024 * 1024));
    } else {
      quotaInputMB = "";
    }
  });

  async function saveUserQuota(id: string, resetToDefault = false): Promise<void> {
    quotaBusy = true;
    try {
      if (resetToDefault) {
        await app.setAdminUserQuota(id, null);
        quotaInputMB = "";
        return;
      }
      const mb = Number(quotaInputMB.trim());
      if (!Number.isFinite(mb) || mb < 0) {
        app.error = "配额必须是大于等于 0 的 MB 数字。";
        return;
      }
      await app.setAdminUserQuota(id, Math.round(mb * 1024 * 1024));
    } finally {
      quotaBusy = false;
    }
  }

  function fillMailForm(m: AdminMailConfig): void {
    mailProvider = m.provider === "smtp" || m.provider === "log" ? m.provider : "";
    mailHost = m.host ?? "";
    mailPort = Number(m.port) || 465;
    mailTls =
      m.tls_mode === "implicit" || m.tls_mode === "starttls" || m.tls_mode === "none" || m.tls_mode === ""
        ? m.tls_mode
        : "";
    mailUser = m.username ?? "";
    mailPassword = "";
    mailClearPassword = false;
    mailFrom = m.from ?? "";
    mailFromName = m.from_name ?? "";
    mailTimeout = Number(m.timeout_secs) || 0;
    mailDailyLimit = Number(m.daily_limit ?? 0);
    mailSoftPct = Number(m.daily_soft_ratio_pct ?? 0);
    mailPerEmail = Number(m.per_email_daily_limit ?? 0);
    mailPerInvite = Number(m.per_invite_send_limit ?? 0);
    mailMxCheck = m.mx_check !== false;
    mailLoginCode = m.login_code_enabled !== false;
  }

  /** 读配置并填表;服务端回包才是真相,失败时 leave adminMail=null 让用户重试。 */
  async function refreshMail(): Promise<void> {
    await app.loadAdminMail();
    if (app.adminMail) fillMailForm(app.adminMail);
  }

  const MAIL_SOURCE_LABEL: Record<string, string> = {
    db: "数据库动态配置",
    env: "环境变量",
    config: "config.json",
    default: "默认值",
    disabled: "未启用(默认)",
  };

  /** 保存前做客户端校验(服务端仍会全量校验并返回错误)。 */
  function validateMail(): string | null {
    if (mailProvider === "smtp") {
      if (!mailHost.trim()) return "SMTP 主机必填。";
      if (!Number.isInteger(Number(mailPort)) || Number(mailPort) < 1 || Number(mailPort) > 65535)
        return "端口需是 1–65535 的整数。";
      if (!mailFrom.trim()) return "发件人地址(from)必填。";
    }
    if (mailPassword && mailClearPassword) return "新密码与「清除已保存密码」互斥,请二选一。";
    if (Number(mailTimeout) < 0 || Number(mailTimeout) > 60) return "超时需在 0–60 秒之间(0 表示默认 10 秒)。";
    if (Number(mailSoftPct) < 0 || Number(mailSoftPct) > 100) return "软降级比例需在 0–100 之间。";
    if (Number(mailDailyLimit) < 0) return "每日上限不能为负数(0=不限)。";
    if (Number(mailPerEmail) < 0) return "单邮箱日限不能为负数(0=不限)。";
    if (Number(mailPerInvite) < 0) return "单邀请码上限不能为负数(0=不限)。";
    return null;
  }

  async function saveMail(): Promise<void> {
    const bad = validateMail();
    if (bad) {
      app.error = bad;
      return;
    }
    const body: AdminMailPut = {
      provider: mailProvider,
      host: mailHost.trim(),
      port: Number(mailPort),
      tls_mode: mailTls,
      username: mailUser.trim(),
      from: mailFrom.trim(),
      from_name: mailFromName.trim(),
      timeout_secs: Number(mailTimeout),
      daily_limit: Number(mailDailyLimit),
      daily_soft_ratio_pct: Number(mailSoftPct),
      per_email_daily_limit: Number(mailPerEmail),
      per_invite_send_limit: Number(mailPerInvite),
      mx_check: mailMxCheck,
      login_code_enabled: mailLoginCode,
    };
    if (mailPassword) body.password = mailPassword;
    else if (mailClearPassword) body.clear_password = true;
    const ok = await app.saveAdminMail(body);
    if (ok && app.adminMail) fillMailForm(app.adminMail);
  }

  async function resetMail(): Promise<void> {
    confirmAct = null;
    const ok = await app.resetAdminMail();
    if (ok && app.adminMail) fillMailForm(app.adminMail);
  }

  async function sendTestMail(): Promise<void> {
    await app.testAdminMail(mailTestTo.trim());
  }

  /** 停用/降级都禁用的两种情形。 */
  function guard(u: { id: string; role: string; disabled: boolean }): string | null {
    if (u.id === meId) return "不能对自己做这个操作";
    if (u.role === "admin" && !u.disabled && app.adminAdminCount <= 1) return "这是最后一个管理员";
    return null;
  }

  async function copy(text: string, key: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copied = key;
      setTimeout(() => (copied = null), 2000);
    } catch {
      app.error = "浏览器不让复制:请手动选中。";
    }
  }

  async function createUser(): Promise<void> {
    if (newName.trim().includes("@")) {
      app.error = "用户名不能包含 @ 字符。";
      return;
    }
    if (isReservedUserIdName(newName)) {
      app.error = "用户名不能是 32 位十六进制字符(保留给用户 ID)，请换一个。";
      return;
    }
    if ([...newPwd].length < 8) {
      app.error = "初始口令至少需要 8 位字符。";
      return;
    }
    busy = true;
    const ok = await app.adminCreateUser(newName.trim(), newPwd, newRole, newEmail.trim() || undefined);
    busy = false;
    if (ok) {
      newName = "";
      newEmail = "";
      newPwd = "";
      newRole = "member";
      showCreate = false;
    }
  }

  async function issueInvite(): Promise<void> {
    busy = true;
    await app.createInvite(note.trim());
    busy = false;
    note = "";
  }

  const STATUS_LABEL: Record<string, string> = {
    pending: "待使用",
    redeemed: "已核销",
    expired: "已过期",
    revoked: "已撤销",
  };

  /** 审计动作词表(与后端 internal/audit/audit.go 的常量逐一对应)。 */
  const AUDIT_ACTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { value: "login_fail", label: "登录失败" },
    { value: "grant_issue", label: "签发授权" },
    { value: "grant_revoke", label: "撤销授权" },
    { value: "grant_revoke_bulk", label: "批量撤销授权" },
    { value: "share_bind", label: "绑定分享" },
    { value: "share_unbind", label: "解除分享绑定" },
    { value: "invite_redeem", label: "核销邀请码" },
    { value: "invite_denied", label: "邀请被拒" },
    { value: "admin_op", label: "管理操作" },
    { value: "conv_create", label: "创建会话" },
    { value: "conv_rename", label: "会话改名" },
    { value: "logout", label: "登出" },
    { value: "l1_issue", label: "签发配对口令" },
    { value: "node_register", label: "节点注册" },
    { value: "node_remove", label: "节点移除" },
    { value: "node_enroll", label: "节点自助注册" },
    { value: "node_renew", label: "节点证书续期" },
    { value: "node_revoke", label: "节点吊销" },
    { value: "lan_relay", label: "局域网转发" },
    { value: "stream_open", label: "打开数据流" },
    { value: "rotate", label: "轮换密钥" },
    { value: "delete", label: "删除" },
    { value: "user_disable", label: "停用用户" },
    { value: "user_enable", label: "恢复用户" },
    { value: "user_password_reset", label: "重置用户口令" },
    { value: "user_password_change", label: "修改密码" },
    { value: "user_password_reset_self", label: "自助重置口令" },
    { value: "user_email_change", label: "修改邮箱" },
    { value: "email_code_send", label: "发送邮箱验证码" },
    { value: "user_role_change", label: "变更用户角色" },
    { value: "user_kick", label: "踢线" },
    { value: "user_quota_set", label: "调整存储配额" },
    { value: "mail_config_update", label: "邮件配置变更" },
    { value: "mail_test", label: "发送测试邮件" },
    { value: "conv_freeze", label: "冻结会话" },
    { value: "conv_unfreeze", label: "解冻会话" },
    { value: "conv_dissolve", label: "解散会话" },
    { value: "conv_role_change", label: "变更群角色" },
    { value: "conv_transfer", label: "转让群主" },
    { value: "qr_login_approve", label: "批准扫码登录" },
    { value: "qr_login_redeem", label: "核销扫码登录" },
    { value: "qr_login_denied", label: "拒绝扫码登录" },
  ];
  const AUDIT_ACTION_LABEL: Record<string, string> = Object.fromEntries(
    AUDIT_ACTIONS.map((a): [string, string] => [a.value, a.label]),
  );
</script>

<svelte:window onkeydown={onKeydown} />

<div class="admin">
  <div class="seg admin__tabs" role="tablist">
    <button class="seg__i" class:seg__i--on={tab === "overview"} type="button" role="tab" aria-selected={tab === "overview"} onclick={() => { tab = "overview"; confirmAct = null; }}>概览</button>
    <button class="seg__i" class:seg__i--on={tab === "users"} type="button" role="tab" aria-selected={tab === "users"} onclick={() => { tab = "users"; confirmAct = null; }}>用户</button>
    <button class="seg__i" class:seg__i--on={tab === "invites"} type="button" role="tab" aria-selected={tab === "invites"} onclick={() => { tab = "invites"; confirmAct = null; }}>邀请</button>
    <button class="seg__i" class:seg__i--on={tab === "convs"} type="button" role="tab" aria-selected={tab === "convs"} onclick={() => { tab = "convs"; confirmAct = null; }}>会话</button>
    <button class="seg__i" class:seg__i--on={tab === "nodes"} type="button" role="tab" aria-selected={tab === "nodes"} onclick={() => { tab = "nodes"; confirmAct = null; }}>节点</button>
    <button class="seg__i" class:seg__i--on={tab === "audit"} type="button" role="tab" aria-selected={tab === "audit"} onclick={() => { tab = "audit"; confirmAct = null; }}>审计</button>
    <button class="seg__i" class:seg__i--on={tab === "mail"} type="button" role="tab" aria-selected={tab === "mail"} onclick={() => { tab = "mail"; confirmAct = null; }}>邮件</button>
  </div>

  {#if tab === "overview"}
    {@const ov = app.adminOverview}
    <div class="admin__bar">
      <span class="frow__sub">
        {#if ov}
          运行 {Math.floor(ov.uptime_secs / 3600)}h {Math.floor((ov.uptime_secs % 3600) / 60)}m · Schema v{ov.schema_version}
        {:else}
          正在加载系统概览…
        {/if}
      </span>
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => void app.loadAdminOverview()}>刷新</button>
    </div>
    {#if ov}
      <ul class="flist">
        <li class="frow">
          <div class="frow__meta">
            <span class="frow__sub">当前在线（用户 / 节点 / 代理）</span>
            <span class="frow__name num">{ov.online.users} / {ov.online.nodes} / {ov.online.agents}</span>
          </div>
        </li>
        <li class="frow">
          <div class="frow__meta">
            <span class="frow__sub">账号与消息</span>
            <span class="frow__name num">
              用户 {ov.counts.users_total}（停用 {ov.counts.users_disabled}）· 会话 {ov.counts.convs_total} · 消息 {ov.counts.messages_total}
            </span>
          </div>
        </li>
        <li class="frow">
          <div class="frow__meta">
            <span class="frow__sub">云盘文件与存储</span>
            <span class="frow__name num">
              {ov.counts.files_ready} 个文件（常驻 {ov.counts.files_pinned}）· 占用 {fileSize(ov.counts.blob_bytes)}
              {#if ov.disk?.level}
                · 磁盘水位 <span style={ov.disk.level !== "ok" ? "color:var(--negative)" : ""}>{diskLevelLabel(ov.disk.level)}</span>
              {/if}
            </span>
          </div>
        </li>
        <li class="frow">
          <div class="frow__meta">
            <span class="frow__sub">冷备快照</span>
            <span class="frow__name">
              {#if ov.backup?.snapshots}
                共 {ov.backup.snapshots} 份 · 最新 {ov.backup.latest_snapshot_unix ? shortTime(ov.backup.latest_snapshot_unix * 1000) : "—"}
              {:else}
                暂无冷备
              {/if}
            </span>
          </div>
        </li>
        <li class="frow">
          <div class="frow__meta">
            <span class="frow__sub">当日邮件与离线推送</span>
            <span class="frow__name">
              邮件 {ov.mail?.enabled ? `已发 ${ov.mail.sent_today ?? 0}${ov.mail.daily_limit ? ` / ${ov.mail.daily_limit}` : ""}` : "未启用"}
              · 离线推送 {ov.push.enabled ? `已启用（${ov.push.active_subscriptions} 订阅）` : "未启用"}
            </span>
          </div>
        </li>
        <li class="frow">
          <div class="frow__meta">
            <span class="frow__sub">临时分享与近 24h 审计</span>
            <span class="frow__name num">活跃临时分享 {ov.counts.temp_shares_active} · 近 24h 审计 {ov.counts.audit_last_24h}</span>
          </div>
        </li>
      </ul>
    {/if}
  {:else if tab === "users"}
    <div class="admin__bar">
      <input
        class="input"
        bind:value={query}
        placeholder="按名字或邮箱前缀搜索"
        aria-label="搜索用户"
        oninput={onQueryInput}
      />
      <select
        class="input"
        aria-label="按状态筛选用户"
        value={userStatus}
        onchange={(e) => (userStatus = (e.currentTarget as HTMLSelectElement).value as "all" | "active" | "disabled")}
      >
        <option value="all">全部状态</option>
        <option value="active">正常</option>
        <option value="disabled">已停用</option>
      </select>
      <select
        class="input"
        aria-label="按角色筛选用户"
        value={userRole}
        onchange={(e) => (userRole = (e.currentTarget as HTMLSelectElement).value as "all" | "admin" | "member")}
      >
        <option value="all">全部角色</option>
        <option value="admin">管理员</option>
        <option value="member">成员</option>
      </select>
      <button class="btn btn--sm" type="button" onclick={() => (showCreate = !showCreate)}>
        {showCreate ? "收起" : "建号"}
      </button>
    </div>

    {#if showCreate}
      <form class="acct__block" onsubmit={(e) => { e.preventDefault(); void createUser(); }}>
        <div class="acct__fields">
          <input class="input" bind:value={newName} placeholder="用户名（不含 @）" aria-label="新用户名" />
          <input class="input" type="email" bind:value={newEmail} placeholder="邮箱（选填）" aria-label="邮箱" />
          <input class="input" type="password" bind:value={newPwd} placeholder="初始口令" aria-label="初始口令" />
        </div>
        <div class="acct__form">
          <div class="seg">
            <button class="seg__i" class:seg__i--on={newRole === "member"} type="button" onclick={() => (newRole = "member")}>成员</button>
            <button class="seg__i" class:seg__i--on={newRole === "admin"} type="button" onclick={() => (newRole = "admin")}>管理员</button>
          </div>
          <button class="btn btn--sm" type="submit" disabled={busy || !newName.trim() || !newPwd}>创建</button>
        </div>
      </form>
      <p class="admin__hint">重名会被拒绝(用户名唯一,不含 @,不能是 32 位十六进制);邮箱唯一(选填);口令至少 8 位,以 argon2id 存储。</p>
    {/if}

    <ul class="flist">
      {#each filteredUsers as u (u.id)}
        {@const why = guard(u)}
        <li class="frow" class:frow--dim={u.disabled}>
          <div class="frow__meta">
            <span class="frow__name">
              {u.name}
              {#if u.role === "admin"}<span class="badge badge--own">管理员</span>{/if}
              {#if u.disabled}<span class="badge">已停用</span>{/if}
              {#if u.id === meId}<span class="badge">我</span>{/if}
            </span>
            <span class="frow__sub">
              {#if u.email}{u.email} · {/if}{u.device_count} 台设备 · {u.last_seen ? `最后活跃 ${shortTime(u.last_seen)}` : "从未活跃"}
            </span>
          </div>
          <div class="frow__act">
            <button class="link" type="button" onclick={() => void app.loadAdminUserDetail(u.id)}>详情</button>
            <button class="link" type="button" title={why ?? ""} disabled={Boolean(why) || u.id === meId} onclick={() => runConfirmed(`reset:${u.id}`, () => app.adminResetUserPassword(u))}>
              {confirmAct === `reset:${u.id}` ? "确认?" : "重置口令"}
            </button>
            {#if confirmAct === `reset:${u.id}`}
              <button class="link" type="button" onclick={() => (confirmAct = null)}>取消</button>
            {/if}
            <button class="link" type="button" title={why ?? ""} disabled={Boolean(why)} onclick={() => runConfirmed(`role:${u.id}`, () => app.adminToggleRole(u))}>
              {confirmAct === `role:${u.id}` ? "确认?" : u.role === "admin" ? "降为成员" : "设为管理员"}
            </button>
            {#if confirmAct === `role:${u.id}`}
              <button class="link" type="button" onclick={() => (confirmAct = null)}>取消</button>
            {/if}
            <button class="link" type="button" disabled={u.id === meId} onclick={() => runConfirmed(`kick:${u.id}`, () => app.adminKickUser(u))}>
              {confirmAct === `kick:${u.id}` ? "确认?" : "踢线"}
            </button>
            {#if confirmAct === `kick:${u.id}`}
              <button class="link" type="button" onclick={() => (confirmAct = null)}>取消</button>
            {/if}
            <button
              class="link"
              class:link--danger={!u.disabled}
              type="button"
              title={why ?? ""}
              disabled={Boolean(why) || u.id === meId || busy}
              onclick={() => (u.disabled ? void app.adminToggleDisabled(u) : runConfirmed(`disable:${u.id}`, () => app.adminToggleDisabled(u)))}
            >{u.disabled ? "恢复" : confirmAct === `disable:${u.id}` ? "确认?" : "停用"}</button>
            {#if !u.disabled && confirmAct === `disable:${u.id}`}
              <button class="link" type="button" onclick={() => (confirmAct = null)}>取消</button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if filteredUsers.length === 0}
      <p class="admin__hint">没搜到用户。</p>
    {/if}
  {:else if tab === "invites"}
    <div class="admin__form">
      <input class="input" bind:value={note} placeholder="备注(可空,例如:给 bob)" aria-label="邀请备注" />
      <button class="btn btn--sm" type="button" disabled={busy} onclick={issueInvite}>签发邀请码</button>
    </div>
    <p class="admin__hint">7 天有效,用一次作废;明文只显示这一次。</p>

    <ul class="flist">
      {#each app.adminInvites as inv (inv.id)}
        <li class="frow" class:frow--dim={inv.status !== "pending"}>
          <div class="frow__meta">
            <span class="frow__name">
              {inv.note || "（无备注）"}
              <span class="badge">{STATUS_LABEL[inv.status] ?? inv.status}</span>
            </span>
            <span class="frow__sub">
              {inv.issuer} · 签发 {shortTime(inv.created_at)} ·
              {inv.status === "redeemed" ? `核销于 ${shortTime(inv.redeemed_at ?? 0)}` : `到期 ${shortTime(inv.expires_at)}`}
            </span>
          </div>
          <div class="frow__act">
            {#if inv.status === "pending"}
              <button class="link link--danger" type="button" onclick={() => runConfirmed(`invite:${inv.id}`, () => app.revokeInvite(inv.id))}>
                {confirmAct === `invite:${inv.id}` ? "确认?" : "吊销"}
              </button>
              {#if confirmAct === `invite:${inv.id}`}
                <button class="link" type="button" onclick={() => (confirmAct = null)}>取消</button>
              {/if}
            {:else}
              <span class="frow__sub">不可吊销</span>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if app.adminInvites.length === 0}
      <p class="admin__hint">还没有签发过邀请码。</p>
    {/if}
  {:else if tab === "convs"}
    <div class="admin__bar">
      <div class="seg">
        <button class="seg__i" class:seg__i--on={app.adminConvType === "all"} type="button" onclick={() => { app.adminConvType = "all"; app.loadAdminConvs(); }}>全部</button>
        <button class="seg__i" class:seg__i--on={app.adminConvType === "grp"} type="button" onclick={() => { app.adminConvType = "grp"; app.loadAdminConvs(); }}>群</button>
        <button class="seg__i" class:seg__i--on={app.adminConvType === "p2p"} type="button" onclick={() => { app.adminConvType = "p2p"; app.loadAdminConvs(); }}>单聊</button>
      </div>
    </div>
    <ul class="flist">
      {#each app.adminConvs as c (c.conv_id)}
        <li class="frow" class:frow--dim={Boolean(c.dissolved_at)}>
          <div class="frow__meta">
            <span class="frow__name">
              {c.name || "未命名群"}
              <span class="badge">{c.type === "grp" ? "群" : "单聊"}</span>
              {#if c.frozen}<span class="badge badge--warn">已冻结</span>{/if}
              {#if c.dissolved_at}<span class="badge">已解散</span>{/if}
            </span>
            <span class="frow__sub">
              owner {c.owner || "—"} · {c.member_count} 人 · max_seq {c.max_seq} · {shortTime(c.updated_ts)}
            </span>
          </div>
          <div class="frow__act">
            {#if c.type === "grp" && !c.dissolved_at}
              {#if c.frozen}
                <button class="link" type="button" onclick={() => app.freezeConv(c.conv_id, false)}>解冻</button>
              {:else}
                <button class="link" type="button" onclick={() => runConfirmed(`freeze:${c.conv_id}`, () => app.freezeConv(c.conv_id, true))}>
                  {confirmAct === `freeze:${c.conv_id}` ? "确认?" : "冻结"}
                </button>
                {#if confirmAct === `freeze:${c.conv_id}`}
                  <button class="link" type="button" onclick={() => (confirmAct = null)}>取消</button>
                {/if}
              {/if}
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if app.adminConvHasMore}
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => app.loadMoreAdminConvs()}>加载更多</button>
    {/if}
    <p class="admin__hint">这里只读 + 冻结/解冻;解散是群主的事,管理员不解散别人的群。</p>
  {:else if tab === "nodes"}
    <div class="admin__bar">
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => app.loadAdminNodes()}>刷新</button>
    </div>
    <ul class="flist">
      {#each app.adminNodes as n (n.id)}
        <li class="frow" class:frow--dim={!n.online}>
          <div class="frow__meta">
            <span class="frow__name">
              {n.name || n.id}
              <span class="badge">{n.online ? "在线" : "离线"}</span>
            </span>
            <span class="frow__sub">
              <span class="mono">{n.id}</span> · 属主 {n.owner.replace(/^user:/, "")}
              · {n.last_seen ? `最后活跃 ${shortTime(n.last_seen)}` : "从未活跃"}
              · 证书到期 {n.cert_expires_at ? shortTime(n.cert_expires_at) : "—"}
              {#if n.lan_cert_expires_at}· LAN 证书到期 {shortTime(n.lan_cert_expires_at)}{/if}
            </span>
          </div>
          <div class="frow__act">
            <button class="link link--danger" type="button" onclick={() => runConfirmed(`node:${n.id}`, () => app.adminRevokeNode(n.id))}>
              {confirmAct === `node:${n.id}` ? "确认?" : "吊销"}
            </button>
            {#if confirmAct === `node:${n.id}`}
              <button class="link" type="button" onclick={() => (confirmAct = null)}>取消</button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if app.adminNodes.length === 0}
      <p class="admin__hint">当前没有活跃的自助注册节点。</p>
    {/if}
  {:else if tab === "mail"}
    {#if app.adminMail}
      {@const m = app.adminMail}
      <div class="acct__block">
        <h2>当前生效配置</h2>
        <p class="acct__hint">
          来源:{MAIL_SOURCE_LABEL[m.source] ?? m.source} · 通道:{m.enabled
            ? m.provider === "smtp"
              ? "SMTP"
              : m.provider === "log"
                ? "log(只写日志)"
                : m.provider
            : "未启用"} · 邮箱验证码登录:{m.login_code_enabled ? "开" : "关"}
        </p>
        {#if m.password_decrypt_error}
          <p class="acct__msg acct__msg--err">已保存的 SMTP 密码解不开(settings.key 丢失或损坏),请在下面重新填写密码并保存。</p>
        {:else if m.provider === "smtp" && !m.password_set}
          <p class="acct__msg acct__msg--err">还没有可用的 SMTP 密码,发信会失败。</p>
        {/if}
        {#if m.usage}
          <p class="acct__hint">
            {m.usage.day_utc}(UTC) 今日已发 {m.usage.sent_today} · 失败 {m.usage.failed_today} ·
            {m.usage.daily_limit > 0 ? `剩余 ${m.usage.remaining_today} / ${m.usage.daily_limit}` : "不限量"}
            {m.usage.soft_degraded ? " · 已触发软降级" : ""}
          </p>
        {/if}
        {#if m.updated_by || m.updated_at}
          <p class="acct__hint">最近更新:{m.updated_by ?? "—"} {m.updated_at ? shortTime(m.updated_at * 1000) : ""}</p>
        {/if}
      </div>

      <form class="acct__block" onsubmit={(e) => { e.preventDefault(); void saveMail(); }}>
        <h2>邮件服务(SMTP / log,保存即热生效)</h2>
        <div class="acct__fields">
          <label class="field">
            <span>通道</span>
            <select class="input" bind:value={mailProvider}>
              <option value="">关闭</option>
              <option value="smtp">smtp(真实发信)</option>
              <option value="log">log(开发:只写日志)</option>
            </select>
          </label>
          <label class="field">
            <span>SMTP 主机</span>
            <input class="input" bind:value={mailHost} placeholder="smtp.example.com" autocomplete="off" />
          </label>
          <label class="field">
            <span>端口</span>
            <input class="input" type="number" min="1" max="65535" bind:value={mailPort} />
          </label>
          <label class="field">
            <span>加密方式</span>
            <select class="input" bind:value={mailTls}>
              <option value="">默认(按端口自动)</option>
              <option value="implicit">implicit(465)</option>
              <option value="starttls">starttls(587)</option>
              <option value="none">none(仅回环)</option>
            </select>
          </label>
          <label class="field">
            <span>用户名</span>
            <input class="input" bind:value={mailUser} placeholder="noreply@example.com" autocomplete="off" />
          </label>
          <label class="field">
            <span>密码</span>
            <input
              class="input"
              type="password"
              bind:value={mailPassword}
              placeholder={m.password_set ? "留空 = 保留当前密码" : "请输入 SMTP 密码"}
              autocomplete="new-password"
            />
          </label>
          <label class="field">
            <span>发件人 from</span>
            <input class="input" bind:value={mailFrom} placeholder="noreply@example.com" autocomplete="off" />
          </label>
          <label class="field">
            <span>发件人名称</span>
            <input class="input" bind:value={mailFromName} placeholder="imtree" />
          </label>
          <label class="field">
            <span>超时(秒,0=10)</span>
            <input class="input" type="number" min="0" max="60" bind:value={mailTimeout} />
          </label>
          <label class="field">
            <span>每日上限(0=不限)</span>
            <input class="input" type="number" min="0" bind:value={mailDailyLimit} />
          </label>
          <label class="field">
            <span>软降级阈值 %(0=不降级)</span>
            <input class="input" type="number" min="0" max="100" bind:value={mailSoftPct} />
          </label>
          <label class="field">
            <span>单邮箱日限(0=不限)</span>
            <input class="input" type="number" min="0" bind:value={mailPerEmail} />
          </label>
          <label class="field">
            <span>单邀请码上限(0=不限)</span>
            <input class="input" type="number" min="0" bind:value={mailPerInvite} />
          </label>
        </div>
        <label class="admin__check">
          <input type="checkbox" bind:checked={mailClearPassword} disabled={mailPassword !== ""} />
          清除已保存的 SMTP 密码
        </label>
        <label class="admin__check">
          <input type="checkbox" bind:checked={mailMxCheck} />
          注册/绑定邮箱前做 MX 预检(域名无 MX/A 记录直接拒)
        </label>
        <label class="admin__check">
          <input type="checkbox" bind:checked={mailLoginCode} />
          允许邮箱验证码登录(关闭只影响登录,注册/改密/绑定邮箱仍可用)
        </label>
        <p class="acct__hint">密码只写不回显;留空保留当前生效密码。保存后立即热生效(无需重启);动态配置优先于环境变量与 config.json。</p>
        <div class="acct__form">
          <button class="btn btn--sm" type="submit" disabled={app.adminMailBusy}>保存并热生效</button>
          <button class="btn btn--sm btn--quiet" type="button" disabled={app.adminMailBusy} onclick={() => runConfirmed("mail-reset", resetMail)}>
            {confirmAct === "mail-reset" ? "确认恢复?" : "恢复启动配置"}
          </button>
          {#if confirmAct === "mail-reset"}
            <button class="btn btn--sm btn--text" type="button" onclick={() => (confirmAct = null)}>取消</button>
          {/if}
        </div>
      </form>

      <div class="acct__block">
        <h2>测试发信</h2>
        <div class="admin__form">
          <input
            class="input"
            type="email"
            bind:value={mailTestTo}
            placeholder="收件邮箱(留空 = 当前管理员绑定邮箱)"
            aria-label="测试收件邮箱"
          />
          <button class="btn btn--sm" type="button" disabled={app.adminMailBusy} onclick={() => void sendTestMail()}>发送测试邮件</button>
        </div>
        {#if app.adminMailTest}
          {@const t = app.adminMailTest}
          {#if t.ok}
            <p class="acct__msg">已发送到 {t.to} · {t.provider} · 耗时 {t.elapsed_ms}ms</p>
          {:else}
            <p class="acct__msg acct__msg--err">
              发送失败到 {t.to || "—"} · {t.provider || "—"} · 阶段 {t.stage || "unknown"} · 耗时 {t.elapsed_ms}ms{#if t.error}: {t.error}{/if}
            </p>
          {/if}
        {/if}
        <p class="acct__hint">测试信绕过日配额/冷却,但限速 10 次/小时;失败会返回 stage,便于定位是连接、TLS、认证还是收件人被拒。</p>
      </div>
    {:else}
      <p class="admin__hint">还没读到邮件配置(失败原因见页面顶部提示)。</p>
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => void refreshMail()}>重试</button>
    {/if}
  {:else}
    <div class="admin__bar">
      <div class="seg">
        {#each [1, 7, 30] as d (d)}
          <button class="seg__i" class:seg__i--on={app.adminAuditDays === d} type="button" onclick={() => { app.adminAuditDays = d; app.loadAudit(); }}>
            {d === 1 ? "24 小时" : `${d} 天`}
          </button>
        {/each}
      </div>
      <select
        class="input"
        aria-label="按动作筛选审计记录"
        value={app.adminAuditAction}
        onchange={(e) => {
          app.adminAuditAction = (e.currentTarget as HTMLSelectElement).value;
          void app.loadAudit();
        }}
      >
        <option value="">全部动作</option>
        {#each AUDIT_ACTIONS as a (a.value)}
          <option value={a.value}>{a.label}({a.value})</option>
        {/each}
      </select>
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => app.loadAudit()}>刷新</button>
    </div>

    {#if app.adminAudit}
      <div class="chain" class:chain--bad={!app.adminAudit.chain_ok}>
        {#if app.adminAudit.chain_ok}
          哈希链完整({app.adminAudit.entries.length} 条在这个窗口里)
        {:else}
          链在 seq {app.adminAudit.chain_broken_at} 断裂:{app.adminAudit.chain_reason || "未知原因"}
        {/if}
      </div>
      <ul class="flist">
        {#each app.adminAudit.entries as e (e.seq)}
          <li class="frow">
            <div class="frow__meta">
              <span class="frow__name">
                #{e.seq} {AUDIT_ACTION_LABEL[e.action] ?? e.action}
                <span class="frow__sub mono">{e.action}</span>
                {#if e.is_security_event}<span class="badge badge--warn">安全事件</span>{/if}
              </span>
              <span class="frow__sub">{clockTime(e.ts)} · {e.actor.replace(/^user:/, "")} → {e.target || "—"}</span>
            </div>
          </li>
        {/each}
      </ul>
      {#if app.adminAudit.entries.length === 0}
        <p class="admin__hint">这个时间窗里没有记录。</p>
      {/if}
    {/if}
  {/if}
</div>

{#if app.adminUserDetail}
  {@const d = app.adminUserDetail}
  <Dialog title="用户详情" onclose={() => app.clearAdminUserDetail()}>
    <ul class="flist">
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">账号</span>
          <span class="frow__name">{d.name} · {d.id}</span>
        </div>
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">邮箱</span>
          <span class="frow__name">{d.email || "未绑定"}</span>
        </div>
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">角色</span>
          <span class="frow__name">
            {d.role === "admin" ? "管理员" : "成员"}
            {#if d.disabled}<span class="badge">已停用</span>{/if}
          </span>
        </div>
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">停用时间</span>
          <span class="frow__name">{d.disabled ? (d.disabled_at ? shortTime(d.disabled_at) : "已停用(无时间记录)") : "未停用"}</span>
        </div>
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">会话数</span>
          <span class="frow__name">{d.conv_count}</span>
        </div>
      </li>
      <li class="frow" style="flex-wrap:wrap;gap:8px">
        <div class="frow__meta">
          <span class="frow__sub">存储(已用 / 配额)</span>
          <span class="frow__name">
            {#if d.storage}
              {fileSize(d.storage.used_bytes)} /
              {#if d.storage.quota_is_custom}
                {fileSize(d.storage.effective_quota_bytes ?? d.storage.quota_bytes)}（独立配额）
              {:else}
                {d.storage.effective_quota_bytes ? fileSize(d.storage.effective_quota_bytes) : (d.storage.quota_bytes > 0 ? fileSize(d.storage.quota_bytes) : "全局默认")}（系统默认）
              {/if}
            {:else}
              —
            {/if}
          </span>
        </div>
        <div class="frow__act" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          <input
            class="input"
            style="width:100px"
            type="number"
            min="0"
            step="1"
            bind:value={quotaInputMB}
            placeholder="MB"
            aria-label="独立配额(MB)"
          />
          <button class="btn btn--sm" type="button" disabled={quotaBusy || quotaInputMB.trim() === ""} onclick={() => void saveUserQuota(d.id, false)}>
            保存配额
          </button>
          {#if d.storage?.quota_is_custom}
            <button class="btn btn--sm btn--quiet" type="button" disabled={quotaBusy} onclick={() => void saveUserQuota(d.id, true)}>
              恢复系统默认
            </button>
          {/if}
        </div>
      </li>
    </ul>

    <p class="admin__hint" style="margin:12px 0 6px">设备({d.devices.length})</p>
    {#if d.devices.length > 0}
      <ul class="flist">
        {#each d.devices as dev (dev.id)}
          <li class="frow" class:frow--dim={dev.revoked}>
            <div class="frow__meta">
              <span class="frow__name">{dev.ua || dev.id}</span>
              <span class="frow__sub">
                {dev.id} · {dev.last_seen ? `最后活跃 ${shortTime(dev.last_seen)}` : "从未活跃"}
              </span>
            </div>
            {#if dev.revoked}<span class="badge">已撤销</span>{/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="admin__hint">没有设备记录。</p>
    {/if}
  </Dialog>
{/if}

{#if app.inviteCode}
  {@const inviteLink = (() => {
    let origin = location.origin;
    try {
      const raw = localStorage.getItem("imtree.lastServer");
      if (raw) {
        const last = JSON.parse(raw) as { backend?: string };
        if (last.backend && /^https?:\/\//i.test(last.backend)) origin = last.backend.replace(/\/+$/, "");
      }
    } catch { /* ignore */ }
    return `${origin}/#invite=${encodeURIComponent(app.inviteCode!.code)}`;
  })()}
  <Dialog title="邀请码（只显示这一次）" dismissOnBackdrop={false} onclose={() => app.clearInviteCode()}>
    <div class="pair__code" style="letter-spacing:.08em">{app.inviteCode.code}</div>
    <p class="dlg__foot">7 天有效，用一次作废。关闭后不再显示，现在复制邀请码或一键注册链接发给对方。</p>
    <div class="dlg__actions">
      <button class="btn btn--quiet" type="button" onclick={() => copy(app.inviteCode!.code, app.inviteCode!.id)}>
        {copied === app.inviteCode.id ? "已复制" : "复制邀请码"}
      </button>
      <button class="btn" type="button" onclick={() => copy(inviteLink, `${app.inviteCode!.id}:link`)}>
        {copied === `${app.inviteCode.id}:link` ? "已复制链接" : "复制邀请链接"}
      </button>
      <button class="btn btn--text" type="button" onclick={() => app.clearInviteCode()}>关闭</button>
    </div>
  </Dialog>
{/if}

{#if app.resetPwd}
  <Dialog title={`${app.resetPwd.name} 的新口令`} dismissOnBackdrop={false} onclose={() => app.clearResetPassword()}>
    <div class="pair__code">{app.resetPwd.password}</div>
    <p class="dlg__foot">
      {#if app.resetPwd.generated}这是系统生成的临时口令{:else}口令已设为上面这串{/if},
      只显示这一次;对方所有会话已强制重新登录。
    </p>
    <div class="dlg__actions">
      <button class="btn btn--quiet" type="button" onclick={() => copy(app.resetPwd!.password, app.resetPwd!.id)}>
        {copied === app.resetPwd.id ? "已复制" : "复制"}
      </button>
      <button class="btn btn--text" type="button" onclick={() => app.clearResetPassword()}>关闭</button>
    </div>
  </Dialog>
{/if}
