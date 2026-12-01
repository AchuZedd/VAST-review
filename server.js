import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import authHandler from "./api/auth.js";
import reviewsHandler from "./api/reviews.js";
import photoHandler from "./api/photo.js";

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  req.query = Object.fromEntries(url.searchParams.entries());
  wrapRes(res);

  try {
    if (url.pathname === "/api/auth") {
      if (req.method === "POST") req.body = await readJsonBody(req);
      return await authHandler(req, res);
    }
    if (url.pathname === "/api/reviews") {
      if (req.method === "POST") req.body = await readJsonBody(req);
      return await reviewsHandler(req, res);
    }
    if (url.pathname === "/api/photo") {
      return await photoHandler(req, res);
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
});
