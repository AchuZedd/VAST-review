import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import authHandler from "./api/auth.js";
import reviewsHandler from "./api/reviews.js";
import photoHandler from "./api/photo.js";
import jsapiConfigHandler from "./api/jsapi-config.js";
import recommendHandler from "./api/recommend.js";
import shopsHandler from "./api/shops.js";
import hubHandler from "./api/hub.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 自动读取本地 .env.local（方便本地联调或自有服务器部署）
const envLocalPath = path.join(__dirname, ".env.local");
if (fs.existsSync(envLocalPath)) {
  for (const line of fs.readFileSync(envLocalPath, "utf-8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const htmlPath = path.join(__dirname, "vast-dianping-h5.html");
const remoteApiBase = String(process.env.VASTDP_REMOTE_API_BASE || "https://vast-review.pages.dev").replace(/\/+$/, "");

// 本地预览默认与线上共用同一份多维表格：未配置完整飞书密钥时，将 API 读写转发到线上。
// 若在 .env.local 配齐线上同一组变量，则自动改走本地最新函数代码（适合联调尚未部署的新接口）。
function hasLocalCloudConfig() {
  return Boolean(
    process.env.FEISHU_APP_ID &&
      process.env.FEISHU_APP_SECRET &&
      process.env.BITABLE_APP_TOKEN &&
      process.env.BITABLE_REVIEWS_TABLE_ID
  );
}

function wrapRes(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (obj) => {
    if (!res.getHeader("Content-Type")) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify(obj));
    return res;
  };
  res.send = (buf) => {
    res.end(buf);
    return res;
  };
  return res;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

async function proxyRemoteApi(req, res, url) {
  const headers = {};
  for (const key of ["authorization", "cookie", "content-type"]) {
    if (req.headers[key]) headers[key] = req.headers[key];
  }

  const init = { method: req.method || "GET", headers };
  if (req.method !== "GET" && req.method !== "HEAD") {
    const body = req.body !== undefined ? req.body : await readJsonBody(req);
    headers["Content-Type"] = "application/json; charset=utf-8";
    init.body = JSON.stringify(body || {});
  }

  const upstream = await fetch(`${remoteApiBase}${url.pathname}${url.search}`, init);
  const contentType = upstream.headers.get("content-type");
  if (contentType) res.setHeader("Content-Type", contentType);
  // 本地预览始终向线上取最新结果，避免浏览器旧缓存造成“修改没同步”的错觉
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = upstream.status;
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  req.query = Object.fromEntries(url.searchParams.entries());
  wrapRes(res);

  try {
    const isApiRoute = ["/api/auth", "/api/reviews", "/api/photo", "/api/jsapi-config", "/api/recommend", "/api/shops", "/api/hub"].includes(url.pathname);
    if (isApiRoute && !hasLocalCloudConfig() && !((url.pathname === "/api/recommend" || url.pathname === "/api/shops") && process.env.AMAP_API_KEY)) {
      return await proxyRemoteApi(req, res, url);
    }

    if (url.pathname === "/api/auth") {
      if (req.method === "POST") req.body = await readJsonBody(req);
      return await authHandler(req, res);
    }
    if (url.pathname === "/api/reviews") {
      if (["POST", "PUT", "DELETE"].includes(req.method)) req.body = await readJsonBody(req);
      return await reviewsHandler(req, res);
    }
    if (url.pathname === "/api/photo") {
      return await photoHandler(req, res);
    }
    if (url.pathname === "/api/jsapi-config") {
      return await jsapiConfigHandler(req, res);
    }
    if (url.pathname === "/api/recommend") {
      if (req.method === "POST") req.body = await readJsonBody(req);
      return await recommendHandler(req, res);
    }
    if (url.pathname === "/api/shops") {
      if (req.method === "POST") req.body = await readJsonBody(req);
      return await shopsHandler(req, res);
    }
    if (url.pathname === "/api/hub") {
      if (req.method === "POST") req.body = await readJsonBody(req);
      return await hubHandler(req, res);
    }
    if (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/vast-dianping-h5.html") {
      const html = fs.readFileSync(htmlPath);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: err.message || "Internal Server Error" }));
  }
});

const PORT = Number(process.env.PORT) || 8080;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`VAST 点评服务已启动: http://localhost:${PORT}`);
  console.log(
    hasLocalCloudConfig()
      ? "数据模式：本地函数直连多维表格"
      : `数据模式：读写转发到线上 ${remoteApiBase}（与线上共用同一份多维表格）`
  );
});
