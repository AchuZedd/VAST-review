import { detectGeoAreaFromCF } from "./_lib/feishu.js";

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  const res = await context.next();

  // 仅对页面入口请求注入属地 Cookie，让首屏 0ms 直接命中对应工区
  if (request.method === "GET" && (url.pathname === "/" || url.pathname.endsWith(".html"))) {
    const { geoArea } = detectGeoAreaFromCF(request);
    const cookieVal = geoArea || "none";
    const newRes = new Response(res.body, res);
    newRes.headers.append("Set-Cookie", `vastdp_geo=${cookieVal}; Path=/; Max-Age=1800; SameSite=Lax`);
    return newRes;
  }

  return res;
}
