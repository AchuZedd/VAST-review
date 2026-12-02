import crypto from "node:crypto";

const FEISHU_BASE = (process.env.FEISHU_OPEN_BASE || "https://open.feishu.cn").replace(/\/+$/, "");

let cachedTenantToken = { token: "", expireAt: 0 };
let cachedAppToken = { token: "", expireAt: 0 };

export function detectGeoAreaFromReq(req) {
  const h = req?.headers || {};
  const country = String(h["x-vercel-ip-country"] || h["cf-ipcountry"] || "").toUpperCase();
  const regionCode = String(h["x-vercel-ip-country-region"] || "").toUpperCase();
  let city = "";
  try {
    city = decodeURIComponent(String(h["x-vercel-ip-city"] || "")).toLowerCase();
  } catch {
    city = String(h["x-vercel-ip-city"] || "").toLowerCase();
  }

  if (regionCode === "ZJ" || regionCode === "33" || city.includes("hangzhou") || city.includes("杭州")) {
    return { geoArea: "hz", country };
  }
  if (regionCode === "SH" || regionCode === "31" || city.includes("shanghai") || city.includes("上海")) {
    return { geoArea: "sh", country };
  }
  if (regionCode === "GD" || regionCode === "44" || city.includes("shenzhen") || city.includes("深圳") || city.includes("guangzhou")) {
    return { geoArea: "sz", country };
  }
  if (regionCode === "BJ" || regionCode === "11" || city.includes("beijing") || city.includes("北京")) {
    return { geoArea: "bj", country };
  }
  return { geoArea: null, country };
}

export function getConfig() {
  return {
    appId: (process.env.FEISHU_APP_ID || "").trim(),
    appSecret: (process.env.FEISHU_APP_SECRET || "").trim(),
    bitableAppToken: (process.env.BITABLE_APP_TOKEN || "").trim(),
    reviewsTableId: (process.env.BITABLE_REVIEWS_TABLE_ID || "").trim(),
    shopsTableId: (process.env.BITABLE_SHOPS_TABLE_ID || "").trim(),
    // 外卖榜单表（可选）：配置后 /api/reviews 返回 waimaiByArea，前端榜单页出现「外卖榜」
    wmTableId: (process.env.BITABLE_WM_TABLE_ID || "").trim(),
    allowGuestReview: process.env.FORCE_FEISHU_LOGIN !== "true",
  };
}

export function getMissingEnvVars(cfg = getConfig()) {
  const missing = [];
  if (!cfg.appId) missing.push("FEISHU_APP_ID");
  if (!cfg.appSecret) missing.push("FEISHU_APP_SECRET");
  if (!cfg.bitableAppToken) missing.push("BITABLE_APP_TOKEN");
  if (!cfg.reviewsTableId) missing.push("BITABLE_REVIEWS_TABLE_ID");
  return missing;
}

export function isCloudConfigured(cfg = getConfig()) {
  return Boolean(cfg.appId && cfg.appSecret && cfg.bitableAppToken && cfg.reviewsTableId);
}

export async function getTenantAccessToken(cfg = getConfig()) {
  const now = Date.now();
  if (cachedTenantToken.token && cachedTenantToken.expireAt - now > 120_000) {
    return cachedTenantToken.token;
  }
  const resp = await fetch(`${FEISHU_BASE}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
  });
  const data = await resp.json();
  if (data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`获取飞书 tenant_access_token 失败: ${data.msg || JSON.stringify(data)}`);
  }
  cachedTenantToken = {
    token: data.tenant_access_token,
    expireAt: now + (Number(data.expire) || 7200) * 1000,
  };
  return cachedTenantToken.token;
}

export async function getAppAccessToken(cfg = getConfig()) {
  const now = Date.now();
  if (cachedAppToken.token && cachedAppToken.expireAt - now > 120_000) {
    return cachedAppToken.token;
  }
  const resp = await fetch(`${FEISHU_BASE}/open-apis/auth/v3/app_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
  });
  const data = await resp.json();
  if (data.code !== 0 || !data.app_access_token) {
    throw new Error(`获取飞书 app_access_token 失败: ${data.msg || JSON.stringify(data)}`);
  }
  cachedAppToken = {
    token: data.app_access_token,
    expireAt: now + (Number(data.expire) || 7200) * 1000,
  };
  return cachedAppToken.token;
}

export async function exchangeCodeForUser(code, cfg = getConfig()) {
  const appToken = await getAppAccessToken(cfg);

  // 优先走 OIDC access_token，兼容回退 authen/v1/access_token
  let userAccessToken = "";
  let directProfile = null;

  const oidcResp = await fetch(`${FEISHU_BASE}/open-apis/authen/v1/oidc/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${appToken}`,
    },
    body: JSON.stringify({ grant_type: "authorization_code", code }),
  });
  const oidcData = await oidcResp.json();
  if (oidcData.code === 0 && oidcData.data?.access_token) {
    userAccessToken = oidcData.data.access_token;
  } else {
    const v1Resp = await fetch(`${FEISHU_BASE}/open-apis/authen/v1/access_token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${appToken}`,
      },
      body: JSON.stringify({ grant_type: "authorization_code", code }),
    });
    const v1Data = await v1Resp.json();
    if (v1Data.code !== 0 || !v1Data.data?.access_token) {
      throw new Error(`飞书授权码换取登录态失败: ${v1Data.msg || oidcData.msg || "invalid code"}`);
    }
    userAccessToken = v1Data.data.access_token;
    if (v1Data.data.name) directProfile = v1Data.data;
  }

  if (directProfile) {
    return {
      name: directProfile.name,
      avatar: directProfile.avatar_thumb || directProfile.avatar_url || "",
      openId: directProfile.open_id || "",
    };
  }

  const infoResp = await fetch(`${FEISHU_BASE}/open-apis/authen/v1/user_info`, {
    headers: { Authorization: `Bearer ${userAccessToken}` },
  });
  const infoData = await infoResp.json();
  if (infoData.code !== 0 || !infoData.data) {
    throw new Error(`获取飞书用户信息失败: ${infoData.msg || JSON.stringify(infoData)}`);
  }
  return {
    name: infoData.data.name || "飞书同事",
    avatar: infoData.data.avatar_thumb || infoData.data.avatar_url || "",
    openId: infoData.data.open_id || "",
  };
}

export function signSession(user, secret) {
  const payload = {
    name: user.name,
    avatar: user.avatar || "",
    openId: user.openId || "",
    exp: Date.now() + 30 * 24 * 3600 * 1000, // 30 天有效
  };
  const body = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifySession(token, secret) {
  if (!token || !secret || typeof token !== "string" || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf-8"));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return { name: payload.name, avatar: payload.avatar || "", openId: payload.openId || "" };
  } catch {
    return null;
  }
}

export function signRecordToken(recordId, secret) {
  if (!recordId || !secret) return "";
  return crypto.createHmac("sha256", secret).update(`vastdp_rec:${recordId}`).digest("base64url");
}

export function verifyRecordToken(recordId, token, secret) {
  if (!recordId || !token || !secret || typeof token !== "string") return false;
  const expected = signRecordToken(recordId, secret);
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function getRequestUser(req, cfg = getConfig()) {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    const u = verifySession(authHeader.slice(7).trim(), cfg.appSecret);
    if (u) return u;
  }
  const cookieHeader = req.headers.cookie || "";
  const match = cookieHeader.match(/(?:^|;\s*)vastdp_session=([^;]+)/);
  if (match) {
    const u = verifySession(decodeURIComponent(match[1]), cfg.appSecret);
    if (u) return u;
  }
  return null;
}

export function asText(val) {
  if (val == null) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    return val.map((item) => (typeof item === "string" ? item : item?.text || item?.name || "")).join("");
  }
  if (typeof val === "object") return val.text || val.name || "";
  return "";
}

export async function listAllBitableRecords(appToken, tableId, tenantToken) {
  const items = [];
  let pageToken = "";
  for (let i = 0; i < 20; i++) {
    const qs = new URLSearchParams({ page_size: "500" });
    if (pageToken) qs.set("page_token", pageToken);
    const url = `${FEISHU_BASE}/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records?${qs}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${tenantToken}` },
    });
    const data = await resp.json();
    if (data.code !== 0) {
      throw new Error(`读取多维表格记录失败: ${data.msg || JSON.stringify(data)}`);
    }
    if (Array.isArray(data.data?.items)) {
      items.push(...data.data.items);
    }
    if (!data.data?.has_more || !data.data?.page_token) break;
    pageToken = data.data.page_token;
  }
  return items;
}

export async function uploadBase64ImageToBitable(dataUrl, index, appToken, tenantToken) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl || "");
  if (!m) return null;
  const mime = m[1];
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length || buf.length > 4 * 1024 * 1024) return null;

  const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
  const fileName = `review_${Date.now()}_${index}.${ext}`;

  const form = new FormData();
  form.append("file_name", fileName);
  form.append("parent_type", "bitable_image");
  form.append("parent_node", appToken);
  form.append("size", String(buf.length));
  form.append("file", new Blob([buf], { type: mime }), fileName);

  const resp = await fetch(`${FEISHU_BASE}/open-apis/drive/v1/medias/upload_all`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tenantToken}` },
    body: form,
  });
  const data = await resp.json();
  if (data.code !== 0 || !data.data?.file_token) {
    throw new Error(`上传评价图片失败: ${data.msg || JSON.stringify(data)}`);
  }
  return data.data.file_token;
}

export { FEISHU_BASE };
