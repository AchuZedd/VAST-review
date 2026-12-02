// 纯 Web 标准实现（零 Node 专有依赖，直接兼容 Cloudflare Pages Functions 默认运行时）

function base64UrlEncodeBytes(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecodeBytes(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let cachedTenantToken = { token: "", expireAt: 0 };
let cachedAppToken = { token: "", expireAt: 0 };

export function detectGeoAreaFromCF(request) {
  const cf = request?.cf || {};
  const country = String(cf.country || "").toUpperCase();
  const regionCode = String(cf.regionCode || "").toUpperCase();
  const region = String(cf.region || "").toLowerCase();
  const city = String(cf.city || "").toLowerCase();

  if (regionCode === "ZJ" || regionCode === "33" || region.includes("zhejiang") || region.includes("浙江") || city.includes("hangzhou") || city.includes("杭州")) {
    return { geoArea: "hz", country };
  }
  if (regionCode === "SH" || regionCode === "31" || region.includes("shanghai") || region.includes("上海") || city.includes("shanghai")) {
    return { geoArea: "sh", country };
  }
  if (regionCode === "GD" || regionCode === "44" || region.includes("guangdong") || region.includes("广东") || city.includes("shenzhen") || city.includes("深圳")) {
    return { geoArea: "sz", country };
  }
  if (regionCode === "BJ" || regionCode === "11" || region.includes("beijing") || region.includes("北京") || city.includes("beijing")) {
    return { geoArea: "bj", country };
  }
  return { geoArea: null, country };
}

export function getConfig(env = {}) {
  const feishuBase = String(env.FEISHU_OPEN_BASE || "https://open.feishu.cn").replace(/\/+$/, "");
  return {
    feishuBase,
    appId: String(env.FEISHU_APP_ID || "").trim(),
    appSecret: String(env.FEISHU_APP_SECRET || "").trim(),
    bitableAppToken: String(env.BITABLE_APP_TOKEN || "").trim(),
    reviewsTableId: String(env.BITABLE_REVIEWS_TABLE_ID || "").trim(),
    shopsTableId: String(env.BITABLE_SHOPS_TABLE_ID || "").trim(),
    // 外卖榜单表（可选）：配置后 /api/reviews 返回 waimaiByArea，前端榜单页出现「外卖榜」
    wmTableId: String(env.BITABLE_WM_TABLE_ID || "").trim(),
    // 默认允许未走飞书 OAuth 的浏览器访客也能填写昵称把评价写入多维表格（全员可见）；如需强制实名可设 FORCE_FEISHU_LOGIN=true
    allowGuestReview: String(env.FORCE_FEISHU_LOGIN || "") !== "true",
  };
}

export function getMissingEnvVars(cfg) {
  const missing = [];
  if (!cfg.appId) missing.push("FEISHU_APP_ID");
  if (!cfg.appSecret) missing.push("FEISHU_APP_SECRET");
  if (!cfg.bitableAppToken) missing.push("BITABLE_APP_TOKEN");
  if (!cfg.reviewsTableId) missing.push("BITABLE_REVIEWS_TABLE_ID");
  return missing;
}

export function isCloudConfigured(cfg) {
  return Boolean(cfg.appId && cfg.appSecret && cfg.bitableAppToken && cfg.reviewsTableId);
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

export async function getTenantAccessToken(cfg) {
  const now = Date.now();
  if (cachedTenantToken.token && cachedTenantToken.expireAt - now > 120_000) {
    return cachedTenantToken.token;
  }
  const resp = await fetch(`${cfg.feishuBase}/open-apis/auth/v3/tenant_access_token/internal`, {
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

export async function getAppAccessToken(cfg) {
  const now = Date.now();
  if (cachedAppToken.token && cachedAppToken.expireAt - now > 120_000) {
    return cachedAppToken.token;
  }
  const resp = await fetch(`${cfg.feishuBase}/open-apis/auth/v3/app_access_token/internal`, {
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

export async function exchangeCodeForUser(code, cfg) {
  const appToken = await getAppAccessToken(cfg);
  let userAccessToken = "";
  let directProfile = null;

  const oidcResp = await fetch(`${cfg.feishuBase}/open-apis/authen/v1/oidc/access_token`, {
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
    const v1Resp = await fetch(`${cfg.feishuBase}/open-apis/authen/v1/access_token`, {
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

  const infoResp = await fetch(`${cfg.feishuBase}/open-apis/authen/v1/user_info`, {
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

async function hmacSign(message, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return base64UrlEncodeBytes(new Uint8Array(sig));
}

export async function signSession(user, secret) {
  const payload = {
    name: user.name,
    avatar: user.avatar || "",
    openId: user.openId || "",
    exp: Date.now() + 30 * 24 * 3600 * 1000,
  };
  const body = base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacSign(body, secret);
  return `${body}.${sig}`;
}

export async function verifySession(token, secret) {
  if (!token || !secret || typeof token !== "string" || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expected = await hmacSign(body, secret);
  if (sig !== expected) return null;
  try {
    const jsonStr = new TextDecoder().decode(base64UrlDecodeBytes(body));
    const payload = JSON.parse(jsonStr);
    if (!payload.exp || payload.exp < Date.now()) return null;
    return { name: payload.name, avatar: payload.avatar || "", openId: payload.openId || "" };
  } catch {
    return null;
  }
}

export async function signRecordToken(recordId, secret) {
  if (!recordId || !secret) return "";
  return hmacSign(`vastdp_rec:${recordId}`, secret);
}

export async function verifyRecordToken(recordId, token, secret) {
  if (!recordId || !token || !secret || typeof token !== "string") return false;
  const expected = await signRecordToken(recordId, secret);
  return Boolean(expected && token === expected);
}

export async function getRequestUser(request, cfg) {
  const authHeader = request.headers.get("authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    const u = await verifySession(authHeader.slice(7).trim(), cfg.appSecret);
    if (u) return u;
  }
  const cookieHeader = request.headers.get("cookie") || "";
  const match = cookieHeader.match(/(?:^|;\s*)vastdp_session=([^;]+)/);
  if (match) {
    const u = await verifySession(decodeURIComponent(match[1]), cfg.appSecret);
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

export async function listAllBitableRecords(appToken, tableId, tenantToken, feishuBase) {
  const items = [];
  let pageToken = "";
  for (let i = 0; i < 20; i++) {
    const qs = new URLSearchParams({ page_size: "500" });
    if (pageToken) qs.set("page_token", pageToken);
    const url = `${feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records?${qs}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${tenantToken}` },
    });
    const data = await resp.json();
    if (data.code !== 0) {
      throw new Error(`读取多维表格记录失败: ${data.msg || JSON.stringify(data)}`);
    }
    if (Array.isArray(data.data?.items)) items.push(...data.data.items);
    if (!data.data?.has_more || !data.data?.page_token) break;
    pageToken = data.data.page_token;
  }
  return items;
}

export async function uploadBase64ImageToBitable(dataUrl, index, appToken, tenantToken, feishuBase) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl || "");
  if (!m) return null;
  const mime = m[1];
  const bytes = base64ToBytes(m[2]);
  if (!bytes.length || bytes.length > 4 * 1024 * 1024) return null;

  const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
  const fileName = `review_${Date.now()}_${index}.${ext}`;

  const form = new FormData();
  form.append("file_name", fileName);
  form.append("parent_type", "bitable_image");
  form.append("parent_node", appToken);
  form.append("size", String(bytes.length));
  form.append("file", new Blob([bytes], { type: mime }), fileName);

  const resp = await fetch(`${feishuBase}/open-apis/drive/v1/medias/upload_all`, {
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
