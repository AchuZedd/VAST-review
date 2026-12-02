import { getConfig, getTenantAccessToken, isCloudConfigured } from "../_lib/feishu.js";

// 评价实拍图代理：首次从飞书 drive 下载后写入 Cloudflare 边缘缓存（Cache API），
// 之后同 PoP 的同事直接命中边缘，不再逐张回源飞书。
// 注：Functions 响应默认不会被 CDN 缓存，仅靠 Cache-Control: immutable 达不到目的，必须显式用 Cache API。
function getEdgeCache() {
  try {
    if (typeof caches !== "undefined" && caches.default) return caches.default;
  } catch (e) {}
  return null;
}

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

  const cache = getEdgeCache();
  const cacheKey = cache ? new Request(request.url, { method: "GET" }) : null;
  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        return new Response(hit.body, hit);
      }
    } catch (e) {}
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
    const resp = new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
    if (cache && cacheKey) {
      const p = cache.put(cacheKey, resp.clone()).catch(() => {});
      if (typeof context.waitUntil === "function") context.waitUntil(p);
    }
    return resp;
  } catch {
    return new Response("Internal image proxy error", { status: 500 });
  }
}
