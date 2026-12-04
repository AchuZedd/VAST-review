import { handleHubRequest } from "../functions/_lib/hub.js";

export default async function handler(req, res) {
  const host = req.headers?.host || "localhost";
  const fullUrl = new URL(req.url || "/api/hub", `http://${host}`);
  const headers = { "content-type": "application/json" };
  if (req.headers?.authorization) headers.authorization = req.headers.authorization;
  if (req.headers?.cookie) headers.cookie = req.headers.cookie;

  const init = { method: req.method || "GET", headers };
  if (req.method === "POST") {
    init.body = JSON.stringify(req.body || {});
  }
  const webReq = new Request(fullUrl.toString(), init);
  const webResp = await handleHubRequest(webReq, process.env, null);
  const data = await webResp.json();
  return res.status(webResp.status).json(data);
}
