/**
 * stores/mappers.ts:协议存储形态 → 界面形态的映射(纯函数)。
 *
 * 从 state.svelte.ts 拆出:不持有状态,方便各领域 store 与测试复用。
 */
import type { ChatService, StoredMessage } from "@imtree/core/browser";
import type { MsgState, UiConv, UiMessage } from "../demo.ts";
import { preview } from "../format.ts";

/** 图片宽高(仅用于占位,失败就算了 —— 不因为解不出尺寸阻断上传)。 */
export async function imageMeta(file: File): Promise<Record<string, number> | undefined> {
  if (!file.type.startsWith("image/")) return undefined;
  try {
    const bmp = await createImageBitmap(file);
    const meta = { w: bmp.width, h: bmp.height };
    bmp.close();
    return meta;
  } catch {
    return undefined;
  }
}

/** 列表项 → 界面会话(消息留空,由 reloadActive 补拉填)。 */
export function toUiConvLite(item: {
  convId: string;
  type: string;
  name: string;
  members: string[];
  membersRoles?: Record<string, "owner" | "admin" | "member">;
  unread: number;
  myRole?: "owner" | "admin" | "member";
  frozen?: boolean;
  lastMessage?: StoredMessage;
}): UiConv {
  const last = item.lastMessage;
  return {
    id: item.convId,
    name: item.name || (last ? "" : item.convId),
    kind: item.type === "grp" ? "grp" : "p2p",
    members: item.members.length,
    memberIds: item.members,
    membersRoles: item.membersRoles,
    myRole: item.myRole,
    frozen: item.frozen,
    readSeq: Math.max(0, (last?.seq ?? 0) - item.unread),
    messages: last
      ? [
          {
            id: `${item.convId}-${last.seq}`,
            seq: last.seq,
            senderId: last.sender_id ?? "",
            mine: false,
            body: last.tombstone ? "这条消息已撤回" : preview(last.body),
            ts: last.msg_ts ?? 0,
            state: "sent",
          },
        ]
      : [],
  };
}

export function headMetaOf(m: StoredMessage): Pick<UiMessage, "reply" | "replySender" | "replySnippet" | "mentions"> {
  const head = m.head as Record<string, unknown> | undefined;
  if (!head || typeof head !== "object") return {};
  const reply = typeof head.reply === "number" && head.reply > 0 ? head.reply : undefined;
  const replySender = typeof head.reply_sender === "string" && head.reply_sender ? head.reply_sender : undefined;
  const replySnippet = typeof head.reply_snippet === "string" && head.reply_snippet ? head.reply_snippet : undefined;
  const mentions = Array.isArray(head.mentions)
    ? head.mentions.map((x) => String(x).replace(/^user:/, "")).filter(Boolean)
    : undefined;
  return {
    ...(reply ? { reply } : {}),
    ...(replySender ? { replySender } : {}),
    ...(replySnippet ? { replySnippet } : {}),
    ...(mentions && mentions.length > 0 ? { mentions } : {}),
  };
}

export function toUiMessage(m: StoredMessage, selfId: string): UiMessage {
  const mine = Boolean(selfId) && (m.sender_id ?? "").replace(/^user:/, "") === selfId;
  const state: MsgState = mine ? "sent" : "sent";
  return {
    id: `${m.conv_id}-${m.seq}`,
    seq: m.seq,
    senderId: m.sender_id ?? "",
    mine,
    body: m.tombstone ? "这条消息已撤回" : (m.body ?? ""),
    ts: m.msg_ts ?? Date.now(),
    state,
    tombstone: Boolean(m.tombstone),
    kind: m.kind,
    attachments: attachmentsOf(m),
    ...headMetaOf(m),
  };
}

/** 从 `head.attachments` 取出附件(容错:脏数据不炸界面)。 */
export function attachmentsOf(m: StoredMessage): UiMessage["attachments"] {
  const raw = (m.head as { attachments?: unknown } | undefined)?.attachments;
  if (!Array.isArray(raw)) return undefined;
  const out: NonNullable<UiMessage["attachments"]> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a.file_id !== "string") continue;
    out.push({
      file_id: a.file_id,
      kind: a.kind === undefined ? undefined : String(a.kind),
      name: a.name === undefined ? undefined : String(a.name),
      mime: a.mime === undefined ? undefined : String(a.mime),
      size: typeof a.size === "number" ? a.size : undefined,
      sha256: a.sha256 === undefined ? undefined : String(a.sha256),
      w: typeof a.w === "number" ? a.w : undefined,
      h: typeof a.h === "number" ? a.h : undefined,
    });
  }
  return out.length > 0 ? out : undefined;
}

export function toUiConv(
  item: {
    convId: string;
    type: string;
    name: string;
    members: string[];
    membersRoles?: Record<string, "owner" | "admin" | "member">;
    unread: number;
    myRole?: "owner" | "admin" | "member";
    frozen?: boolean;
    peerReadSeq?: number;
    lastMessage?: StoredMessage;
  },
  svc: ChatService | null,
  names: Record<string, string>,
): UiConv {
  const last = item.lastMessage;
  const selfId = (svc?.self?.userId ?? "").replace(/^user:/, "");
  const peer = item.members.find((m) => m !== svc?.self?.userId);
  const title = item.name || (peer ? (names[peer] ?? peer) : item.convId);
  const msgs: UiMessage[] = last
    ? [
        {
          id: `${item.convId}-${last.seq}`,
          seq: last.seq,
          senderId: last.sender_id ?? "",
          mine: Boolean(selfId) && (last.sender_id ?? "").replace(/^user:/, "") === selfId,
          body: last.tombstone ? "这条消息已撤回" : preview(last.body),
          ts: last.msg_ts ?? 0,
          state: "sent",
          tombstone: Boolean(last.tombstone),
          kind: last.kind,
          attachments: attachmentsOf(last),
          ...headMetaOf(last),
        },
      ]
    : [];
  return {
    id: item.convId,
    name: title,
    kind: item.type === "grp" ? "grp" : "p2p",
    members: item.members.length,
    memberIds: item.members,
    membersRoles: item.membersRoles,
    myRole: item.myRole,
    frozen: item.frozen,
    peerReadSeq: item.peerReadSeq,
    readSeq: Math.max(0, (last?.seq ?? 0) - item.unread),
    messages: msgs,
  };
}
