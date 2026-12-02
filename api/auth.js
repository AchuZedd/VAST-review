import {
  detectGeoAreaFromReq,
  exchangeCodeForUser,
  FEISHU_BASE,
  getConfig,
  getMissingEnvVars,
  getRequestUser,
  isCloudConfigured,
  signSession,
} from "./_lib/feishu.js";

export default async function handler(req, res) {
  const cfg = getConfig();
  const enabled = isCloudConfigured(cfg);
  const missingVars = getMissingEnvVars(cfg);

  if (req.method === "GET") {
    const user = enabled ? getRequestUser(req, cfg) : null;
    const { geoArea, country: geoCountry } = detectGeoAreaFromReq(req);
    return res.status(200).json({
      ok: true,
      enabled,
      missingVars,
      allowGuestReview: cfg.allowGuestReview,
      appId: cfg.appId || "",
      authorizeBase: `${FEISHU_BASE}/open-apis/authen/v1/authorize`,
      user,
      geoArea,
      geoCountry,
      hasAmapKey: Boolean(process.env.AMAP_API_KEY && String(process.env.AMAP_API_KEY).trim()),
    });
  }

  if (req.method === "POST") {
    if (!cfg.appId || !cfg.appSecret) {
      return res.status(400).json({ ok: false, error: "服务端尚未配置 FEISHU_APP_ID / FEISHU_APP_SECRET" });
    }
    const { code, action } = req.body || {};
    if (action === "logout") {
      res.setHeader("Set-Cookie", "vastdp_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
      return res.status(200).json({ ok: true });
    }
    if (!code || typeof code !== "string") {
      return res.status(400).json({ ok: false, error: "缺少飞书授权码 code" });
    }
    try {
      const user = await exchangeCodeForUser(code, cfg);
      const token = signSession(user, cfg.appSecret);
      const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
      res.setHeader(
        "Set-Cookie",
        `vastdp_session=${encodeURIComponent(token)}; Path=/; Max-Age=${30 * 24 * 3600}; HttpOnly; SameSite=Lax${secure}`
      );
      return res.status(200).json({ ok: true, user, token });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message || "飞书登录失败" });
    }
  }

  return res.status(405).json({ ok: false, error: "Method Not Allowed" });
}
