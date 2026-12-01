import { FEISHU_BASE, getConfig, getTenantAccessToken, isCloudConfigured } from "./_lib/feishu.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).end("Method Not Allowed");
  }
  const token = String(req.query?.token || "").trim();
  if (!/^[A-Za-z0-9_-]{10,128}$/.test(token)) {
    return res.status(400).end("Invalid file token");
  }
  const cfg = getConfig();
  if (!isCloudConfigured(cfg)) {
    return res.status(404).end("Cloud storage not configured");
  }

  try {
    const tenantToken = await getTenantAccessToken(cfg);
    const upstream = await fetch(
      `${FEISHU_BASE}/open-apis/drive/v1/medias/${encodeURIComponent(token)}/download`,
      { headers: { Authorization: `Bearer ${tenantToken}` } }
    );
    if (!upstream.ok) {
      return res.status(upstream.status).end("Failed to fetch image");
    }
    const contentType = upstream.headers.get("content-type") || "image/jpeg";
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    return res.status(200).send(buf);
  } catch {
    return res.status(500).end("Internal image proxy error");
  }
}
