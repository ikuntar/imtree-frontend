<script lang="ts">
  /**
   * AdminPane.svelte:管理台(DESIGN §12)。
   *
   * 只对 role=admin 渲染(入口本身在 Rail/TabBar 里按 isAdmin 决定)。
   * 三处护栏必须在前端置灰,不靠服务端 400 兜底:①不能对自己停用/降级;②
   * `meta.admin_count<=1` 时不能动最后一个管理员;③重置口令的明文只显示一次。
   */
  import { onDestroy } from "svelte";
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";
  import { clockTime, fileSize, shortTime } from "./format.ts";

  let tab = $state<"users" | "invites" | "convs" | "audit">("users");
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
    if (tab === "users") void app.loadAdminUsers();
    else if (tab === "invites") void app.loadInvites();
    else if (tab === "convs") void app.loadAdminConvs();
    else void app.loadAudit();
  });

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
    { value: "stream_open", label: "打开数据流" },
    { value: "rotate", label: "轮换密钥" },
    { value: "delete", label: "删除" },
    { value: "user_disable", label: "停用用户" },
    { value: "user_enable", label: "恢复用户" },
    { value: "user_password_reset", label: "重置用户口令" },
    { value: "user_password_change", label: "修改密码" },
    { value: "user_email_change", label: "修改邮箱" },
    { value: "email_code_send", label: "发送邮箱验证码" },
    { value: "user_role_change", label: "变更用户角色" },
    { value: "user_kick", label: "踢线" },
    { value: "conv_freeze", label: "冻结会话" },
    { value: "conv_unfreeze", label: "解冻会话" },
    { value: "conv_dissolve", label: "解散会话" },
  ];
  const AUDIT_ACTION_LABEL: Record<string, string> = Object.fromEntries(
    AUDIT_ACTIONS.map((a): [string, string] => [a.value, a.label]),
  );
</script>

<svelte:window onkeydown={onKeydown} />

<div class="admin">
  <div class="seg admin__tabs" role="tablist">
    <button class="seg__i" class:seg__i--on={tab === "users"} type="button" role="tab" aria-selected={tab === "users"} onclick={() => { tab = "users"; confirmAct = null; }}>用户</button>
    <button class="seg__i" class:seg__i--on={tab === "invites"} type="button" role="tab" aria-selected={tab === "invites"} onclick={() => { tab = "invites"; confirmAct = null; }}>邀请</button>
    <button class="seg__i" class:seg__i--on={tab === "convs"} type="button" role="tab" aria-selected={tab === "convs"} onclick={() => { tab = "convs"; confirmAct = null; }}>会话</button>
    <button class="seg__i" class:seg__i--on={tab === "audit"} type="button" role="tab" aria-selected={tab === "audit"} onclick={() => { tab = "audit"; confirmAct = null; }}>审计</button>
  </div>

  {#if tab === "users"}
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
      <p class="admin__hint">重名会被拒绝(用户名唯一且不含 @);邮箱唯一(选填);口令至少 8 位,以 argon2id 存储。</p>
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
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">存储(已用 / 配额)</span>
          <span class="frow__name">
            {#if d.storage}
              {fileSize(d.storage.used_bytes)} / {d.storage.quota_bytes > 0 ? fileSize(d.storage.quota_bytes) : "全局默认配额"}
            {:else}
              —
            {/if}
          </span>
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
  <Dialog title="邀请码(只显示这一次)" dismissOnBackdrop={false} onclose={() => app.clearInviteCode()}>
    <div class="pair__code" style="letter-spacing:.08em">{app.inviteCode.code}</div>
    <p class="dlg__foot">7 天有效,用一次作废。关掉就看不到了,现在复制给对方。</p>
    <div class="dlg__actions">
      <button class="btn btn--quiet" type="button" onclick={() => copy(app.inviteCode!.code, app.inviteCode!.id)}>
        {copied === app.inviteCode.id ? "已复制" : "复制"}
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
