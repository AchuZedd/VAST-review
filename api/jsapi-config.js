// 飞书 H5 JSAPI 鉴权参数（Vercel / 本地 Node 版），与 functions/api/jsapi-config.js 逻辑一致
import crypto from "node:crypto";
import { FEISHU_BASE, getConfig, getTenantAccessToken, isCloudConfigured } from "./_lib/feishu.js";

let cachedTicket = { ticket: "", expireAt: 0 };

async function getJsapiTicket(cfg) {
  const now = Date.now();
  if (cachedTicket.ticket && cachedTicket.expireAt - now > 120_000) {
    return cachedTicket.ticket;
  }
  const tenantToken = await getTenantAccessToken(cfg);
  const resp = await fetch(`${FEISHU_BASE}/open-apis/jssdk/ticket/get`, {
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

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }
  const cfg = getConfig();
  if (!isCloudConfigured(cfg)) {
    return res.status(200).json({ ok: false, enabled: false, error: "飞书应用未配置" });
  }
  const pageUrl = req.query?.url || "";
  if (!/^https?:\/\//.test(pageUrl)) {
    return res.status(400).json({ ok: false, error: "缺少合法 url 参数（当前页面完整地址，不含 #）" });
  }
  try {
    const ticket = await getJsapiTicket(cfg);
    const timestamp = Date.now();
    const noncestr = crypto.randomBytes(12).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 16);
    const verifyStr = `jsapi_ticket=${ticket}&noncestr=${noncestr}&timestamp=${timestamp}&url=${pageUrl}`;
    const signature = crypto.createHash("sha1").update(verifyStr, "utf8").digest("hex");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ ok: true, appId: cfg.appId, timestamp, nonceStr: noncestr, signature });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || "生成 JSAPI 签名失败" });
  }
}
