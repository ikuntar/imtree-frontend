/**
 * demo.ts:离线演示数据(没有后端时用;同时是布局与密度的样板)。
 *
 * 演示的重点是"用即时通讯的用户/群关系转发资源",所以示例内容围绕
 * 资源节点、服务授权、本机端口映射与临时分享展开;聊天只是授权与协作的载体。
 * 规矩:数字从行里算,不手写"未读 3";时间有序;内容是这个产品真会遇到的事。
 */
import type { GrantRow, TempShareRow } from "@imtree/core/browser";

export type MsgState = "sent" | "read" | "queued" | "failed";

export interface UiMessage {
  id: string;
  seq: number;
  /** 发送幂等键(仅本地待发/失败消息保留，供重试复用)。 */
  clientMsgId?: string;
  senderId: string;
  mine: boolean;
  body: string;
  ts: number;
  state: MsgState;
  /** 重试次数(仅 queued 时有意义)。 */
  attempts?: number;
  tombstone?: boolean;
  /** 消息类型(text/image/file/…):文字气泡与附件卡片的分支依据。 */
  kind?: string;
  /** 附件(≤8):服务端 `head.attachments` 原样透传。 */
  attachments?: Array<{
    file_id: string;
    kind?: string;
    name?: string;
    mime?: string;
    size?: number;
    sha256?: string;
    /** 图片原始宽高(发送方解出来带的):用来预留占位,避免列表跳动。 */
    w?: number;
    h?: number;
  }>;
  /** 引用回复(head.reply / reply_sender / reply_snippet)。 */
  reply?: number;
  replySender?: string;
  replySnippet?: string;
  /** @ 提醒的 user_id 列表(head.mentions)。 */
  mentions?: string[];
}

export interface UiConv {
  id: string;
  name: string;
  kind: "p2p" | "grp";
  members: number;
  /** 成员裸 id(群管理用;demo 数据里也给,便于看到真实排版)。 */
  memberIds?: string[];
  /** 成员角色映射(user_id → owner|admin|member)。 */
  membersRoles?: Record<string, "owner" | "admin" | "member">;
  /** 我在该会话的角色。 */
  myRole?: "owner" | "admin" | "member";
  /** 被管理员冻结(只读)。 */
  frozen?: boolean;
  /** 对端已读水位(p2p 才有)。 */
  peerReadSeq?: number;
  /** 已读水位序号;未读由消息里 seq > readSeq 且非自己的条数算出。 */
  readSeq: number;
  messages: UiMessage[];
}

const now = Date.now();
const min = 60_000;
const hour = 60 * min;

function msg(
  seq: number,
  senderId: string,
  body: string,
  at: number,
  state: MsgState,
  extra: Partial<UiMessage> = {},
): UiMessage {
  return {
    id: `m-${senderId}-${seq}-${at}`,
    seq,
    senderId,
    mine: senderId === "u-me",
    body,
    ts: at,
    state,
    ...extra,
  };
}

export const ME = { id: "u-me", name: "我" };

export function demoConvs(): UiConv[] {
  const homelab: UiMessage[] = [
    msg(1, "u-lin", "家里那台的 Jellyfin 已注册成服务：HTTP 8096，不占公网端口。", now - 5 * hour, "read"),
    msg(2, "u-me", "好，我把 Ollama 和 Home Assistant 也挂到同一个节点，资源归属我的账号。", now - 4.8 * hour, "read"),
    msg(3, "u-chen", "授权给「家庭实验室」这个群吧，群成员点连接就能用，退群自动失效。", now - 4.6 * hour, "read"),
    msg(4, "u-me", "已授权：Ollama 只给这个群；SSH 单独授给陈墨 2 小时。", now - 2 * hour, "read"),
    msg(5, "u-lin", "我在桌面端点连接，映射到 127.0.0.1:41080 了，直接 curl 就能调。", now - 9 * min, "read"),
    msg(6, "u-sys", "节点 homelab 已上线 · 已注册 8 个服务 · 云端转发可用", now - 3 * min, "read"),
  ];

  const chen: UiMessage[] = [
    msg(1, "u-chen", "我把家里 4090 那台的 Ollama 挂上来了，想让你试一下 Qwen。", now - 26 * hour, "read"),
    msg(2, "u-me", "直接授权到「家庭实验室」群就行，我这边点连接。", now - 25 * hour, "read"),
    msg(3, "u-chen", "好了：homelab:ollama → 127.0.0.1:41080，本地端口随你机器分配。", now - 3 * hour, "read"),
    msg(4, "u-me", "连上了，OpenAI 兼容接口直接通。你还把 SSH 临时分享给我了？", now - 40 * min, "read"),
    msg(5, "u-chen", "对，一次性链接 20 分钟有效，只对 homelab:ssh 有效；过期自动失效，不用给你建账号。", now - 38 * min, "read"),
    msg(6, "u-me", "收到，git pull 和日志都看完了，你可以停了。", now - 30 * min, "read"),
    msg(7, "u-chen", "已经停了，聊天和云盘那头完全没动。", now - 28 * min, "read"),
  ];

  const studio: UiMessage[] = [
    msg(1, "u-lin", "工作室那台 PostgreSQL 我授权给你 2 小时，5432 映射到你本机随机端口。", now - 8 * hour, "read"),
    msg(2, "u-me", "收到，本地连 127.0.0.1:45432 跑完备份就还你。", now - 7.8 * hour, "read"),
    msg(3, "u-sys", "节点 studio 离线超过 2 分钟：studio:postgres 暂停云端转发，同局域网可走 LAN 转发。", now - 16 * min, "read"),
  ];

  return [
    // 默认选中第一条:把资源授权与端口映射的讨论放在最显眼的位置
    {
      id: "c-homelab",
      name: "家庭实验室",
      kind: "grp",
      members: 4,
      memberIds: ["u-me", "u-chen", "u-lin", "u-sys"],
      membersRoles: { "u-me": "owner", "u-chen": "member", "u-lin": "admin", "u-sys": "member" },
      myRole: "owner",
      readSeq: 4,
      messages: homelab,
    },
    {
      id: "c-chen",
      name: "陈墨",
      kind: "p2p",
      members: 2,
      memberIds: ["u-me", "u-chen"],
      myRole: "member",
      readSeq: 7,
      messages: chen,
    },
    {
      id: "c-studio",
      name: "工作室值班",
      kind: "grp",
      members: 3,
      memberIds: ["u-me", "u-lin", "u-sys"],
      membersRoles: { "u-me": "member", "u-lin": "owner", "u-sys": "member" },
      myRole: "member",
      readSeq: 2,
      messages: studio,
    },
  ];
}

/** 未读 = 别人发的、seq 超过已读水位的条数(不是手写数字)。 */
export function unreadOf(c: UiConv): number {
  return c.messages.filter((m) => !m.mine && m.seq > c.readSeq).length;
}

export function lastOf(c: UiConv): UiMessage | undefined {
  return c.messages[c.messages.length - 1];
}

export interface DemoFileItem {
  id: string;
  name: string;
  size: number;
  mime: string;
  state: "ready" | "linked";
  pinned: boolean;
  createdAt: number;
}

export function demoCloudFiles(): DemoFileItem[] {
  return [
    { id: "df-1", name: "homelab-backup-2026-12.tar.gz", size: 18_350_080, mime: "application/gzip", state: "ready", pinned: true, createdAt: now - 3 * hour },
    { id: "df-2", name: "ollama-models.csv", size: 12_480, mime: "text/csv", state: "linked", pinned: false, createdAt: now - 14 * hour },
    { id: "df-3", name: "network-topology.png", size: 842_110, mime: "image/png", state: "ready", pinned: true, createdAt: now - 28 * hour },
  ];
}

export interface DemoService {
  serviceId: string;
  name: string;
  nodeId: string;
  proto: string;
  nodeOnline: boolean;
  source: "owner" | "grant" | "conv_share" | "share_acl";
  directHint: "lan" | "relay";
  lan: string;
  /** 演示用:点击「连接」后展示的本机映射端口(127.0.0.1:<demoPort>)。 */
  demoPort: number;
  /** 演示用:这条服务为什么对我可见(授权对象/分享状态)。 */
  via: string;
  /** 演示用:服务说明与协议端口。 */
  note: string;
}

export function demoServices(): DemoService[] {
  return [
    {
      serviceId: "homelab:ollama",
      name: "本地大模型 Ollama",
      nodeId: "homelab",
      proto: "http",
      nodeOnline: true,
      source: "owner",
      directHint: "lan",
      lan: "192.168.1.20:11434",
      demoPort: 41080,
      via: "已授权 → 群「家庭实验室」",
      note: "HTTP 11434 · OpenAI 兼容接口，群成员点「连接」即可调",
    },
    {
      serviceId: "homelab:ssh",
      name: "家里服务器 SSH",
      nodeId: "homelab",
      proto: "tcp",
      nodeOnline: true,
      source: "owner",
      directHint: "relay",
      lan: "",
      demoPort: 41022,
      via: "临时分享 → 陈墨（20 分钟有效）",
      note: "TCP 22 · 一次性 ticket，仅转发这一个服务",
    },
    {
      serviceId: "homelab:jellyfin",
      name: "家庭影音 Jellyfin",
      nodeId: "homelab",
      proto: "http",
      nodeOnline: true,
      source: "owner",
      directHint: "lan",
      lan: "192.168.1.20:8096",
      demoPort: 41096,
      via: "已授权 → 群「家庭实验室」",
      note: "HTTP 8096 · 不暴露公网端口，群成员点「打开」即用",
    },
    {
      serviceId: "homelab:homeassistant",
      name: "智能家居 Home Assistant",
      nodeId: "homelab",
      proto: "http",
      nodeOnline: true,
      source: "owner",
      directHint: "lan",
      lan: "192.168.1.20:8123",
      demoPort: 41023,
      via: "我的服务",
      note: "HTTP 8123 · 手机端同样走本机映射",
    },
    {
      serviceId: "homelab:bedrock",
      name: "Minecraft 基岩版",
      nodeId: "homelab",
      proto: "udp",
      nodeOnline: true,
      source: "conv_share",
      directHint: "relay",
      lan: "",
      demoPort: 41032,
      via: "群共享 · 家庭实验室",
      note: "UDP 19132 · 游戏客户端直接填 127.0.0.1:<映射端口>",
    },
    {
      serviceId: "studio:postgres",
      name: "开发数据库 PostgreSQL",
      nodeId: "studio",
      proto: "tcp",
      nodeOnline: true,
      source: "grant",
      directHint: "relay",
      lan: "",
      demoPort: 45432,
      via: "林一授权（个人 · 2 小时）",
      note: "TCP 5432 · 本机 psql 连 127.0.0.1:<映射端口>",
    },
    {
      serviceId: "nas-home:webdav",
      name: "共享目录 WebDAV",
      nodeId: "nas-home",
      proto: "tcp",
      nodeOnline: true,
      source: "share_acl",
      directHint: "lan",
      lan: "192.168.1.30:5105",
      demoPort: 45105,
      via: "群「家庭实验室」共享目录 ACL",
      note: "WebDAV 挂载为盘符或在应用内浏览 · 直读节点目录，不落云盘",
    },
    {
      serviceId: "workstation:rdp",
      name: "工作站远程桌面",
      nodeId: "workstation",
      proto: "tcp",
      nodeOnline: false,
      source: "owner",
      directHint: "relay",
      lan: "",
      demoPort: 43389,
      via: "我的服务",
      note: "TCP 3389 · 节点离线，云端转发暂停；恢复后自动重连",
    },
  ];
}

/** 演示用:我签发的连接授权与目录策略(只读示例)。exp 与界面其余时间一样用毫秒。 */
export function demoGrants(): GrantRow[] {
  const ms = Date.now();
  return [
    {
      id: "dg-1",
      kind: "token",
      resource: "svc:homelab:ollama",
      principal: "conv:c-homelab",
      perm: "svc:connect",
      exp: ms + 3650 * 86400_000,
      revoked: false,
      issued_by: "u-me",
      created_at: ms - 3600_000,
    },
    {
      id: "dg-2",
      kind: "token",
      resource: "svc:homelab:ssh",
      principal: "user:u-chen",
      perm: "svc:connect",
      exp: ms + 45 * 60_000,
      revoked: false,
      issued_by: "u-me",
      created_at: ms - 900_000,
    },
    {
      id: "dg-3",
      kind: "acl",
      resource: "share:sh-demo-2",
      principal: "conv:c-homelab",
      perm: "dav:mount",
      exp: 0,
      revoked: false,
      issued_by: "u-me",
      created_at: ms - 86400_000,
    },
  ];
}

/** 演示用:临时分享(扫码/一次性链接，到期自动失效)。 */
export function demoTempShares(): TempShareRow[] {
  const ms = Date.now();
  return [
    {
      id: "dt-1",
      issuer_user_id: "u-me",
      service_owner_user_id: "u-me",
      service_id: "homelab:ssh",
      mode: "app",
      expires_at: ms + 12 * 60_000,
      max_uses: 3,
      used_count: 1,
      revoked: false,
      created_at: ms - 8 * 60_000,
    },
    {
      id: "dt-2",
      issuer_user_id: "u-me",
      service_owner_user_id: "u-me",
      service_id: "homelab:jellyfin",
      mode: "both",
      expires_at: ms + 42 * 60_000,
      max_uses: 3,
      used_count: 0,
      revoked: false,
      created_at: ms - 18 * 60_000,
    },
  ];
}

export function demoShares() {
  return [
    { id: "sh-demo-1", name: "家庭媒体库", node: "nas-home", path: "/srv/media", online: true, reason: "owner" },
    { id: "sh-demo-2", name: "项目文档", node: "nas-home", path: "/srv/docs", online: true, reason: "bind_conv", bindConv: "c-homelab" },
  ];
}
