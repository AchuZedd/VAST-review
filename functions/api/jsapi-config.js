// 飞书 H5 JSAPI 鉴权参数：服务端获取 jsapi_ticket 并生成 sha1 签名
// 前端用于 h5sdk.config，鉴权成功后即可调用原生加速度计等客户端能力
import {
  getConfig,
  getTenantAccessToken,
  isCloudConfigured,
  jsonResponse,
} from "../_lib/feishu.js";

let cachedTicket = { ticket: "", expireAt: 0 };

async function getJsapiTicket(cfg) {
  const now = Date.now();
  if (cachedTicket.ticket && cachedTicket.expireAt - now > 120_000) {
    return cachedTicket.ticket;
  }
  const tenantToken = await getTenantAccessToken(cfg);
  const resp = await fetch(`${cfg.feishuBase}/open-apis/jssdk/ticket/get`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tenantToken}` },
  });
  const data = await resp.json();
  if (data.code !== 0 || !data.data?.ticket) {
    throw new Error(`获取 jsapi_ticket 失败: ${data.msg || JSON.stringify(data)}`);
  }
  cachedTicket = {
    ticket: data.data.ticket,
    expireAt: now + (Number(data.data.expire_in) || 7200) * 1000,
  };
  return cachedTicket.ticket;
}

function randomNonce() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += chars[b % chars.length];
  return out;
}

async function sha1Hex(str) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
  }
  const cfg = getConfig(env);
  if (!isCloudConfigured(cfg)) {
    return jsonResponse({ ok: false, enabled: false, error: "飞书应用未配置" });
  }
  const pageUrl = new URL(request.url).searchParams.get("url") || "";
  if (!/^https?:\/\//.test(pageUrl)) {
    return jsonResponse({ ok: false, error: "缺少合法 url 参数（当前页面完整地址，不含 #）" }, 400);
  }
  try {
    const ticket = await getJsapiTicket(cfg);
    const timestamp = Date.now();
    const noncestr = randomNonce();
    // 官方签名规则：jsapi_ticket、noncestr、timestamp、url 按字典序拼接（原始值，不转义）
    const verifyStr = `jsapi_ticket=${ticket}&noncestr=${noncestr}&timestamp=${timestamp}&url=${pageUrl}`;
    const signature = await sha1Hex(verifyStr);
    // 签名 10 分钟内有效且一次性，禁止任何缓存
    return jsonResponse(
      { ok: true, appId: cfg.appId, timestamp, nonceStr: noncestr, signature },
      200,
      { "Cache-Control": "no-store" }
    );
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || "生成 JSAPI 签名失败" }, 500);
  }
}
