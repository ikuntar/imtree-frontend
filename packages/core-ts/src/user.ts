/**
 * user.ts:主体标识归一。
 *
 * 契约里的两种写法(PROTOCOL §3/§4):
 *  - **principal**:`user:<id>` / `agent:<id>` —— AUTH_OK.user_id、MSG.sender_id;
 *  - **裸 id**:`u-…` —— 会话成员列表、`/v1/users?ids=`。
 * 同一个人的两种写法混在同一族载荷里,渲染/取名时必须归一再比对。
 */

/** 取裸 id:去掉 `user:` / `agent:` 前缀;无前缀原样返回。 */
export function bareUserId(idOrPrincipal: string | undefined): string {
  if (!idOrPrincipal) return "";
  const i = idOrPrincipal.indexOf(":");
  if (i < 0) return idOrPrincipal;
  const ns = idOrPrincipal.slice(0, i);
  return ns === "user" || ns === "agent" ? idOrPrincipal.slice(i + 1) : idOrPrincipal;
}

/** 转 principal 形态(发给服务端做 principal 匹配时用)。 */
export function asPrincipal(id: string, kind: "user" | "agent" = "user"): string {
  return id.includes(":") ? id : `${kind}:${id}`;
}

/** 两个标识是否指同一个人(比较前归一)。 */
export function sameUser(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a) && bareUserId(a) === bareUserId(b);
}
