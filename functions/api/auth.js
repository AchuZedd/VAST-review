import {
  detectGeoAreaFromCF,
  exchangeCodeForUser,
  getConfig,
  getMissingEnvVars,
  getRequestUser,
  isCloudConfigured,
  jsonResponse,
  signSession,
} from "../_lib/feishu.js";

export async function onRequest(context) {
  const { request, env } = context;
  const cfg = getConfig(env);
  const enabled = isCloudConfigured(cfg);
  const missingVars = getMissingEnvVars(cfg);

  if (request.method === "GET") {
    const user = enabled ? await getRequestUser(request, cfg) : null;
    const { geoArea, country: geoCountry } = detectGeoAreaFromCF(request);
    return jsonResponse({
      ok: true,
      enabled,
      missingVars,
      allowGuestReview: cfg.allowGuestReview,
      appId: cfg.appId || "",
      authorizeBase: `${cfg.feishuBase}/open-apis/authen/v1/authorize`,
      user,
      geoArea,
      geoCountry,
      hasAmapKey: Boolean(env.AMAP_API_KEY && String(env.AMAP_API_KEY).trim()),
    });
  }

  if (request.method === "POST") {
    if (!cfg.appId || !cfg.appSecret) {
      return jsonResponse({ ok: false, error: "服务端尚未配置 FEISHU_APP_ID / FEISHU_APP_SECRET" }, 400);
    }
    let body = {};
    try {
      body = await request.json();
    } catch {}
    if (body.action === "logout") {
      return jsonResponse(
        { ok: true },
        200,
        { "Set-Cookie": "vastdp_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" }
      );
    }
    const code = body.code;
    if (!code || typeof code !== "string") {
      return jsonResponse({ ok: false, error: "缺少飞书授权码 code" }, 400);
    }
    try {
      const user = await exchangeCodeForUser(code, cfg);
      const token = await signSession(user, cfg.appSecret);
      const isHttps = new URL(request.url).protocol === "https:";
      const cookie = `vastdp_session=${encodeURIComponent(token)}; Path=/; Max-Age=${30 * 24 * 3600}; HttpOnly; SameSite=Lax${isHttps ? "; Secure" : ""}`;
      return jsonResponse({ ok: true, user, token }, 200, { "Set-Cookie": cookie });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "飞书登录失败" }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
}
