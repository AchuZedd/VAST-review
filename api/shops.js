import { handleShopsRequest } from "../functions/_lib/shops.js";

export default async function handler(req, res) {
  const host = req.headers?.host || "localhost";
  const fullUrl = new URL(req.url || "/api/shops", `http://${host}`);
  const init = {
    method: req.method || "GET",
    headers: { "content-type": "application/json" },
  };
  if (req.method === "POST") {
    init.body = JSON.stringify(req.body || {});
  }
  const webReq = new Request(fullUrl.toString(), init);
  const webResp = await handleShopsRequest(webReq, process.env, null);
  const data = await webResp.json();
  return res.status(webResp.status).json(data);
}
