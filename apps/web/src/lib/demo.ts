/**
 * demo.ts:界面演示数据(没有后端时用;同时是布局与密度的样板)。
 *
 * 规矩:数字从行里算,不手写"未读 3";时间有序;内容是这个产品真会遇到的事
 * (自建服务、挂载、证书、断网补发),不是 lorem。
 */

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
  const chenMo: UiMessage[] = [
    msg(1, "u-chen", "文档我放共享目录了,/srv/imtree/docs 下面是编译好的。", now - 26 * hour, "read"),
    msg(2, "u-me", "拿到了,谢谢。那边机器是跑的 nightly 还是稳定版?", now - 25 * hour, "read"),
    msg(3, "u-chen", "稳定版,8443 那台。证书是上周换的,你手机不用装根证书就能开。", now - 3 * hour, "read"),
    msg(4, "u-chen", "顺带问一句,云盘那边 20MB 的那个包能传上去吗?我这边限速看着有点慢。", now - 8 * min, "read"),
    msg(5, "u-chen", "如果传不上去就先走共享目录,我这边直接读。", now - 2 * min + 40_000, "read"),
    msg(6, "u-me", "先试云盘,20MB 分三片应该没问题。传完我把 sha256 发你。", now - 90_000, "read"),
    msg(7, "u-chen", "好。另外提醒一句:你那边要是断网,发出去的消息会排队,重连后自己补发,不用重打。", now - 70_000, "read"),
    msg(8, "u-me", "知道,我刚在电梯里试过了,上来就补发了。", now - 50_000, "read"),
    // 断网时发的两条:留在队列里,界面上就是"待发"
    msg(9, "u-me", "那我先传 20MB 那个包,传完告诉你。", now - 40_000, "queued", { attempts: 1 }),
    msg(10, "u-me", "另一个 300MB 的走共享目录。", now - 30_000, "queued", { attempts: 0 }),
  ];

  const nas: UiMessage[] = [
    msg(1, "u-lin", "挂载点改到 127.0.0.1:28088 了,网页上那个一键打开现在能进。", now - 30 * hour, "read"),
    msg(2, "u-me", "看到服务清单里在线了。局域网那台呢?", now - 29 * hour, "read"),
    msg(3, "u-lin", "局域网要走桌面端或手机端直连,网页这边只走云端转发,慢一点但能用。", now - 28 * hour, "read"),
    msg(4, "u-me", "行,我先把大文件丢共享目录。", now - 27 * hour, "read"),
  ];

  const alert: UiMessage[] = [
    msg(1, "u-sys", "磁盘水位 82%,还剩 18.4 GB。", now - 9 * hour, "read"),
    msg(2, "u-me", "先清回收站,里面有两周前的构建产物。", now - 8 * hour, "read"),
    msg(3, "u-sys", "已清 6.2 GB,水位 61%。", now - 7 * hour, "read"),
    msg(4, "u-sys", "另外:8443 的证书还有 4 天到期,续期脚本会在到期前 3 天跑。", now - 6 * hour, "read"),
  ];

  return [
    { id: "c-chen", name: "陈墨", kind: "p2p", members: 2, memberIds: ["u-me", "u-chen"], myRole: "member", readSeq: 8, messages: chenMo },
    // 这一条刻意留 2 条未读:列表上要能看到未读的样子
    { id: "c-nas", name: "家里那台 NAS", kind: "grp", members: 4, memberIds: ["u-me", "u-lin", "u-chen", "u-sys"], membersRoles: { "u-me": "owner", "u-lin": "admin", "u-chen": "member", "u-sys": "member" }, myRole: "owner", readSeq: 2, messages: nas },
    { id: "c-alert", name: "服务器告警", kind: "grp", members: 2, memberIds: ["u-me", "u-sys"], membersRoles: { "u-me": "owner", "u-sys": "member" }, myRole: "owner", frozen: true, readSeq: 4, messages: alert },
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
    { id: "df-1", name: "imtree-release-notes.pdf", size: 2_411_520, mime: "application/pdf", state: "ready", pinned: true, createdAt: now - 3 * hour },
    { id: "df-2", name: "home-network-topology.png", size: 842_110, mime: "image/png", state: "ready", pinned: true, createdAt: now - 14 * hour },
    { id: "df-3", name: "caddy-config-backup.tar.gz", size: 18_350_080, mime: "application/gzip", state: "linked", pinned: false, createdAt: now - 28 * hour },
  ];
}

export function demoServices() {
  return [
    { serviceId: "nas-home:webdav", name: "家庭 NAS 文件", nodeId: "nas-home", proto: "webdav", nodeOnline: true, source: "owner", directHint: "lan", lan: "192.168.1.20:5005" },
    { serviceId: "nas-home:grafana", name: "家庭监控面板", nodeId: "nas-home", proto: "http", nodeOnline: true, source: "grant", directHint: "cloud" },
    { serviceId: "workstation:ssh", name: "工作站 SSH", nodeId: "workstation", proto: "tcp", nodeOnline: false, source: "owner", directHint: "lan", lan: "192.168.1.88:22" },
  ];
}

export function demoShares() {
  return [
    { id: "sh-demo-1", name: "文档共享", node: "nas-home", path: "/srv/imtree/docs", online: true, reason: "owner" },
    { id: "sh-demo-2", name: "家庭相册", node: "nas-home", path: "/srv/photos", online: true, reason: "bind_conv", bindConv: "c-nas" },
  ];
}
