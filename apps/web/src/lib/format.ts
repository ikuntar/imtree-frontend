/** format.ts:时间/文本的展示口径(与协议层的毫秒统一对齐)。 */

const DAY = 86_400_000;

function isSameDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate()
  );
}

/** 会话行右侧:今天的显示 14:32,昨天显示"昨天",更早显示 10-19。 */
export function shortTime(ts: number, now = Date.now()): string {
  if (isSameDay(ts, now)) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  if (isSameDay(ts, now - DAY)) return "昨天";
  const d = new Date(ts);
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 消息 meta 里的时刻。 */
export function clockTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 日分隔线:今天 / 昨天 / 2026-10-19。 */
export function dayLabel(ts: number, now = Date.now()): string {
  if (isSameDay(ts, now)) return "今天";
  if (isSameDay(ts, now - DAY)) return "昨天";
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 一行预览:换行折成空格,过长由 CSS 截断。 */
export function preview(body: string | undefined): string {
  if (!body) return "";
  return body.replace(/\s+/g, " ").trim();
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
