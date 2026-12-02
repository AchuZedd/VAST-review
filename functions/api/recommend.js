import { handleRecommendation } from "../_lib/recommend.js";

export async function onRequestPost(context) {
  return handleRecommendation(context.request, context.env || {});
}

export async function onRequest(context) {
  if (context.request.method === "POST") {
    return handleRecommendation(context.request, context.env || {});
  }
  return new Response(JSON.stringify({ ok: false, error: "Method Not Allowed" }), {
    status: 405,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
