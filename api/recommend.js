import { handleRecommendation } from "../functions/_lib/recommend.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }
  const webReq = new Request("http://localhost/api/recommend", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req.body || {}),
  });
  const webResp = await handleRecommendation(webReq, process.env);
  const data = await webResp.json();
  return res.status(webResp.status).json(data);
}
