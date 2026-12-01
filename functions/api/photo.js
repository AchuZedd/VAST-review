import { getConfig, getTenantAccessToken, isCloudConfigured } from "../_lib/feishu.js";

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  const token = String(new URL(request.url).searchParams.get("token") || "").trim();
  if (!/^[A-Za-z0-9_-]{10,128}$/.test(token)) {
    return new Response("Invalid file token", { status: 400 });
  }
  const cfg = getConfig(env);
  if (!isCloudConfigured(cfg)) {
    return new Response("Cloud storage not configured", { status: 404 });
  }

  try {
    const tenantToken = await getTenantAccessToken(cfg);
    const upstream = await fetch(
      `${cfg.feishuBase}/open-apis/drive/v1/medias/${encodeURIComponent(token)}/download`,
      { headers: { Authorization: `Bearer ${tenantToken}` } }
    );
    if (!upstream.ok) {
      return new Response("Failed to fetch image", { status: upstream.status });
    }
    const contentType = upstream.headers.get("content-type") || "image/jpeg";
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch {
    return new Response("Internal image proxy error", { status: 500 });
  }
}
