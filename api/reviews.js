import { onRequest } from "../functions/api/reviews.js";

export default async function handler(req, res) {
  const host = req.headers?.host || "localhost";
  const fullUrl = new URL(req.url || "/api/reviews", `http://${host}`);
  const headers = { "content-type": "application/json" };
  if (req.headers?.authorization) headers.authorization = req.headers.authorization;
  if (req.headers?.cookie) headers.cookie = req.headers.cookie;

  const init = { method: req.method || "GET", headers };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = JSON.stringify(req.body || {});
  }
  const webReq = new Request(fullUrl.toString(), init);
  const webResp = await onRequest({ request: webReq, env: process.env });
  const data = await webResp.json();
  return res.status(webResp.status).json(data);
}
