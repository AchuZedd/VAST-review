import {
  asText,
  getConfig,
  getRequestUser,
  getTenantAccessToken,
  isCloudConfigured,
  jsonResponse,
  listAllBitableRecords,
  signRecordToken,
  uploadBase64ImageToBitable,
  verifyRecordToken,
} from "../_lib/feishu.js";

const VALID_AREAS = new Set(["hz", "sh", "sz", "bj"]);

// —— 性能：边缘缓存 + 并行读取 ——
// Cloudflare Pages Functions 的响应默认不被 CDN 缓存（原 Cache-Control: max-age=3 实际是摆设），
// 每次打开都要串行跑完 5 个飞书 API 往返（4~60 秒）。这里改用 Workers Cache API 手动做边缘缓存：
//   1) 首次请求读飞书后写入边缘缓存；之后 EDGE_FRESH_MS 内直接回缓存；
//   2) 超过新鲜期但未过期时先回旧数据，同时 waitUntil 后台刷新（SWR，用户不等待）；
//   3) 提交评价成功后主动清除缓存，下一个打开的同事立刻看到新评价；
//   4) 飞书接口出错时若有过期缓存则降级返回旧数据，避免整站长时间白屏。
const EDGE_FRESH_MS = 60_000; // 命中后直接回的新鲜期
const EDGE_STALE_MS = 10 * 60_000; // 过期上限，超过则同步重建
const BROWSER_CACHE = "public, max-age=30, stale-while-revalidate=60"; // 回给浏览器的缓存策略
const EDGE_STORE_CACHE = "public, max-age=86400"; // 存入边缘缓存的副本（实际新鲜度由上面的时间窗控制）

function getEdgeCache() {
  try {
    if (typeof caches !== "undefined" && caches.default) return caches.default;
  } catch (e) {}
  return null;
}

function makeCacheKey(requestUrl) {
  const u = new URL(requestUrl);
  u.searchParams.delete("refresh"); // refresh=1 用于人工绕过缓存排查问题
  return new Request(u.toString(), { method: "GET" });
}

function waitUntil(context, promise) {
  if (typeof context.waitUntil === "function") {
    context.waitUntil(promise.catch(() => {}));
  }
  return promise;
}

async function purgeReviewsCache(origin) {
  const cache = getEdgeCache();
  if (!cache) return;
  try {
    await Promise.allSettled([
      cache.delete(new Request(`${origin}/api/reviews?includeShops=1`)),
      cache.delete(new Request(`${origin}/api/reviews`)),
    ]);
  } catch (e) {}
}

// 并行读取三张多维表格并组装响应体（等待时间取决于最慢一张，而不是串行叠加）
async function buildReviewsPayload(cfg, includeShops) {
  const tenantToken = await getTenantAccessToken(cfg);
  const wantShops = includeShops && Boolean(cfg.shopsTableId);

  const [rows, shopRows, wmRows] = await Promise.all([
    listAllBitableRecords(cfg.bitableAppToken, cfg.reviewsTableId, tenantToken, cfg.feishuBase),
    wantShops
      ? listAllBitableRecords(cfg.bitableAppToken, cfg.shopsTableId, tenantToken, cfg.feishuBase).catch(() => null)
      : Promise.resolve(null),
    cfg.wmTableId
      ? listAllBitableRecords(cfg.bitableAppToken, cfg.wmTableId, tenantToken, cfg.feishuBase).catch(() => null)
      : Promise.resolve(null),
  ]);

  const reviewsByArea = { hz: {}, sh: {}, sz: {}, bj: {} };
  for (const row of rows) {
    const f = row.fields || {};
    const areaRaw = asText(f["工区"]).trim().toLowerCase();
    const area = VALID_AREAS.has(areaRaw)
      ? areaRaw
      : areaRaw.includes("上海")
      ? "sh"
      : areaRaw.includes("深圳")
      ? "sz"
      : areaRaw.includes("北京")
      ? "bj"
      : "hz";
    const shop = asText(f["店名"]).trim();
    if (!shop) continue;

    const attachments = Array.isArray(f["实拍图"]) ? f["实拍图"] : [];
    const photos = attachments
      .map((a) => a?.file_token)
      .filter(Boolean)
      .map((t) => `/api/photo?token=${encodeURIComponent(t)}`);

    const entry = {
      id: row.record_id,
      taste: Number(f["口味"]) || 4,
      value: Number(f["性价比"]) || 4,
      speed: Number(f["出餐速度"]) || 4,
      env: Number(f["环境"]) || 4,
      again: Boolean(f["还会再来"]),
      text: asText(f["一句话评价"]),
      by: asText(f["评价人"]) || "同事",
      openId: asText(f["评价人OpenID"]) || "",
      ts: Number(f["评价时间"]) || (row.created_time ? row.created_time * 1000 : Date.now()),
      photos,
    };

    if (!reviewsByArea[area][shop]) reviewsByArea[area][shop] = [];
    reviewsByArea[area][shop].push(entry);
  }

  for (const area of Object.keys(reviewsByArea)) {
    for (const shop of Object.keys(reviewsByArea[area])) {
      reviewsByArea[area][shop].sort((a, b) => b.ts - a.ts);
    }
  }

  let extraShopsByArea = null;
  if (shopRows) {
    extraShopsByArea = { hz: [], sh: [], sz: [], bj: [] };
    for (const sr of shopRows) {
      const sf = sr.fields || {};
      const n = asText(sf["店名"]).trim();
      if (!n) continue;
      const aRaw = asText(sf["工区"]).trim().toLowerCase();
      const aCode = VALID_AREAS.has(aRaw)
        ? aRaw
        : aRaw.includes("上海")
        ? "sh"
        : aRaw.includes("深圳")
        ? "sz"
        : aRaw.includes("北京")
        ? "bj"
        : "hz";
      const splitTags = (v) =>
        Array.isArray(v)
          ? v.map((x) => asText(x).trim()).filter(Boolean)
          : asText(v)
              .split(/[,，、\s]+/)
              .map((x) => x.trim())
              .filter(Boolean);
      extraShopsByArea[aCode].push({
        n,
        d: sf["距离米"] != null && sf["距离米"] !== "" ? Number(sf["距离米"]) : null,
        a: sf["人均"] != null && sf["人均"] !== "" ? Number(sf["人均"]) : null,
        c: splitTags(sf["品类"]).length ? splitTags(sf["品类"]) : ["中餐地方菜"],
        s: splitTags(sf["场景"]).length ? splitTags(sf["场景"]) : ["堂食"],
        t: splitTags(sf["标签"]),
      });
    }
  }

  // 如果配置了外卖榜单表（BITABLE_WM_TABLE_ID），按工区返回外卖推荐榜
  let waimaiByArea = null;
  if (wmRows) {
    waimaiByArea = { hz: [], sh: [], sz: [], bj: [] };
    for (const wr of wmRows) {
      const wf = wr.fields || {};
      const wmName = asText(wf["店名"]).trim();
      if (!wmName) continue;
      const wmAreaRaw = (Array.isArray(wf["工区"]) ? asText(wf["工区"][0]) : asText(wf["工区"])).trim().toLowerCase();
      const wmArea = VALID_AREAS.has(wmAreaRaw)
        ? wmAreaRaw
        : wmAreaRaw.includes("上海")
        ? "sh"
        : wmAreaRaw.includes("深圳")
        ? "sz"
        : wmAreaRaw.includes("北京")
        ? "bj"
        : "hz";
      waimaiByArea[wmArea].push({
        n: wmName,
        score: wf["推荐评分"] != null && wf["推荐评分"] !== "" ? Number(wf["推荐评分"]) : null,
        c: asText(wf["品类"]).trim(),
        s: asText(wf["场景"]).trim(),
        t: asText(wf["标签"]).trim(),
        a: wf["人均"] != null && wf["人均"] !== "" ? Number(wf["人均"]) : null,
        basis: asText(wf["评分依据"]).trim(),
      });
    }
    for (const area of Object.keys(waimaiByArea)) {
      waimaiByArea[area].sort((x, y) => (y.score == null ? -1 : y.score) - (x.score == null ? -1 : x.score));
    }
  }

  return { ok: true, enabled: true, reviewsByArea, extraShopsByArea, waimaiByArea };
}

// 后台重建并更新边缘缓存（SWR 的 revalidate 部分）
async function rebuildAndCache(context, cfg, includeShops, cache, cacheKey) {
  const data = await buildReviewsPayload(cfg, includeShops);
  const store = jsonResponse(data, 200, {
    "Cache-Control": EDGE_STORE_CACHE,
    "x-vast-cached-at": String(Date.now()),
  });
  await cache.put(cacheKey, store);
}

export async function onRequest(context) {
  const { request, env } = context;
  const cfg = getConfig(env);
  if (!isCloudConfigured(cfg)) {
    return jsonResponse({ ok: true, enabled: false, reviewsByArea: {} });
  }

  const url = new URL(request.url);

  if (request.method === "GET") {
    const includeShops = url.searchParams.get("includeShops") === "1";
    const bypass = url.searchParams.get("refresh") === "1";
    const cache = getEdgeCache();
    const cacheKey = cache ? makeCacheKey(request.url) : null;
    let cachedHit = null;

    if (cache && cacheKey && !bypass) {
      try {
        cachedHit = await cache.match(cacheKey);
      } catch (e) {}
      if (cachedHit) {
        const cachedAt = Number(cachedHit.headers.get("x-vast-cached-at") || 0);
        const age = Date.now() - cachedAt;
        if (age <= EDGE_STALE_MS) {
          const resp = new Response(cachedHit.body, cachedHit);
          resp.headers.set("Cache-Control", BROWSER_CACHE);
          resp.headers.set("x-vast-cache", age <= EDGE_FRESH_MS ? "hit-fresh" : "hit-stale");
          // 过了新鲜期但还可接受：先回旧数据，同时后台刷新，用户不等待
          if (age > EDGE_FRESH_MS) {
            waitUntil(
              context,
              rebuildAndCache(context, cfg, includeShops, cache, cacheKey)
            );
          }
          return resp;
        }
        // 缓存太旧（超过 EDGE_STALE_MS）：不直接用，走下面同步重建
      }
    }

    try {
      const data = await buildReviewsPayload(cfg, includeShops);
      const resp = jsonResponse(data, 200, {
        "Cache-Control": BROWSER_CACHE,
        "x-vast-cached-at": String(Date.now()),
        "x-vast-cache": "miss",
      });
      if (cache && cacheKey) {
        const store = resp.clone();
        store.headers.set("Cache-Control", EDGE_STORE_CACHE);
        waitUntil(context, cache.put(cacheKey, store));
      }
      return resp;
    } catch (err) {
      // 飞书读取失败：若还有旧缓存（哪怕很旧）就降级返回，避免白屏
      if (cachedHit) {
        try {
          const resp = new Response(cachedHit.body, cachedHit);
          resp.headers.set("Cache-Control", BROWSER_CACHE);
          resp.headers.set("x-vast-cache", "stale-fallback");
          return resp;
        } catch (e) {}
      }
      return jsonResponse({ ok: false, error: err.message || "读取多维表格失败" }, 500);
    }
  }

  if (request.method === "POST" || request.method === "PUT" || request.method === "DELETE") {
    const user = await getRequestUser(request, cfg);
    let body = {};
    try {
      body = await request.json();
    } catch {}

    const action =
      request.method === "DELETE" || body.action === "delete"
        ? "delete"
        : request.method === "PUT" || body.action === "update"
        ? "update"
        : "create";

    if (action === "delete" || action === "update") {
      const recordId = String(body.recordId || "").trim();
      const editToken = String(body.editToken || "").trim();
      if (!/^rec[A-Za-z0-9]+$/.test(recordId)) {
        return jsonResponse({ ok: false, error: "无效的评价记录 ID" }, 400);
      }

      try {
        const tenantToken = await getTenantAccessToken(cfg);
        const recUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(cfg.bitableAppToken)}/tables/${encodeURIComponent(cfg.reviewsTableId)}/records/${encodeURIComponent(recordId)}`;
        const getResp = await fetch(recUrl, {
          headers: { Authorization: `Bearer ${tenantToken}` },
        });
        const getData = await getResp.json();
        if (getData.code !== 0 || !getData.data?.record) {
          return jsonResponse({ ok: false, error: "未找到该条评价或已被删除" }, 404);
        }

        const existingFields = getData.data.record.fields || {};
        const ownerOpenId = asText(existingFields["评价人OpenID"]).trim();
        const isFeishuOwner = Boolean(user?.openId && ownerOpenId && user.openId === ownerOpenId);
        const hasValidToken = await verifyRecordToken(recordId, editToken, cfg.appSecret);
        if (!isFeishuOwner && !hasValidToken) {
          return jsonResponse({ ok: false, error: "只能修改或删除自己发布的评价" }, 403);
        }

        if (action === "delete") {
          const delResp = await fetch(recUrl, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${tenantToken}` },
          });
          const delData = await delResp.json();
          if (delData.code !== 0) {
            throw new Error(`删除评价失败: ${delData.msg || JSON.stringify(delData)}`);
          }
          waitUntil(context, purgeReviewsCache(url.origin));
          return jsonResponse({ ok: true, deletedId: recordId });
        }

        // action === "update"
        const taste = Math.min(5, Math.max(1, Number(body.taste) || 0));
        const value = Math.min(5, Math.max(1, Number(body.value) || 0));
        const speed = Math.min(5, Math.max(1, Number(body.speed) || 0));
        const envVal = Math.min(5, Math.max(1, Number(body.env) || 0));
        const again = Boolean(body.again);
        const text = String(body.text || "").trim();
        const rawPhotos = Array.isArray(body.photos) ? body.photos.slice(0, 3) : [];
        if (!taste || !value || !speed || !envVal || text.length < 8) {
          return jsonResponse({ ok: false, error: "请打满四个维度且评语不少于 8 个字" }, 400);
        }

        const resolvedTokens = await Promise.all(
          rawPhotos.map(async (p, i) => {
            const s = String(p || "").trim();
            const existingMatch = /^\/api\/photo\?token=([A-Za-z0-9_-]{10,128})$/.exec(s);
            if (existingMatch) return existingMatch[1];
            return uploadBase64ImageToBitable(s, i + 1, cfg.bitableAppToken, tenantToken, cfg.feishuBase).catch(() => null);
          })
        );
        const fileTokens = resolvedTokens.filter(Boolean);
        const avg = Math.round(((taste + value + speed + envVal) / 4) * 10) / 10;
        const now = Date.now();
        const authorName = user?.name || asText(existingFields["评价人"]).trim() || "同事";

        const updateFields = {
          综合分: avg,
          口味: taste,
          性价比: value,
          出餐速度: speed,
          环境: envVal,
          还会再来: again,
          一句话评价: text,
          评价时间: now,
          实拍图: fileTokens.map((t) => ({ file_token: t })),
        };

        const putResp = await fetch(recUrl, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Authorization: `Bearer ${tenantToken}`,
          },
          body: JSON.stringify({ fields: updateFields }),
        });
        const putData = await putResp.json();
        if (putData.code !== 0) {
          throw new Error(`更新评价失败: ${putData.msg || JSON.stringify(putData)}`);
        }

        waitUntil(context, purgeReviewsCache(url.origin));
        const nextEditToken = await signRecordToken(recordId, cfg.appSecret);
        return jsonResponse({
          ok: true,
          editToken: nextEditToken,
          review: {
            id: recordId,
            taste,
            value,
            speed,
            env: envVal,
            again,
            text,
            by: authorName,
            openId: ownerOpenId,
            ts: now,
            photos: fileTokens.map((t) => `/api/photo?token=${encodeURIComponent(t)}`),
          },
        });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "操作评价失败" }, 500);
      }
    }

    // action === "create"
    if (!user && !cfg.allowGuestReview) {
      return jsonResponse({ ok: false, needLogin: true, error: "请先使用飞书登录再提交评价" }, 401);
    }

    const area = VALID_AREAS.has(body.area) ? body.area : "hz";
    const shop = String(body.shop || "").trim();
    const taste = Math.min(5, Math.max(1, Number(body.taste) || 0));
    const value = Math.min(5, Math.max(1, Number(body.value) || 0));
    const speed = Math.min(5, Math.max(1, Number(body.speed) || 0));
    const envVal = Math.min(5, Math.max(1, Number(body.env) || 0));
    const again = Boolean(body.again);
    const text = String(body.text || "").trim();
    const rawPhotos = Array.isArray(body.photos) ? body.photos.slice(0, 3) : [];

    if (!shop || !taste || !value || !speed || !envVal || text.length < 8) {
      return jsonResponse({ ok: false, error: "请打满四个维度且评语不少于 8 个字" }, 400);
    }

    try {
      const tenantToken = await getTenantAccessToken(cfg);
      // 图片并行上传：带 3 张图时写入耗时从"三张相加"降为"最长一张"
      const uploadResults = await Promise.all(
        rawPhotos.map((p, i) =>
          uploadBase64ImageToBitable(p, i + 1, cfg.bitableAppToken, tenantToken, cfg.feishuBase).catch(() => null)
        )
      );
      const fileTokens = uploadResults.filter(Boolean);

      const avg = Math.round(((taste + value + speed + envVal) / 4) * 10) / 10;
      const now = Date.now();
      const authorName = user?.name || String(body.guestName || "匿名同事").trim().slice(0, 20);
      const authorOpenId = user?.openId || "";

      const fields = {
        工区: area,
        店名: shop,
        综合分: avg,
        口味: taste,
        性价比: value,
        出餐速度: speed,
        环境: envVal,
        还会再来: again,
        一句话评价: text,
        评价人: authorName,
        评价人OpenID: authorOpenId,
        评价时间: now,
      };
      if (fileTokens.length > 0) {
        fields["实拍图"] = fileTokens.map((t) => ({ file_token: t }));
      }

      const createUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(cfg.bitableAppToken)}/tables/${encodeURIComponent(cfg.reviewsTableId)}/records`;
      const createResp = await fetch(createUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${tenantToken}`,
        },
        body: JSON.stringify({ fields }),
      });
      const createData = await createResp.json();
      if (createData.code !== 0) {
        throw new Error(`写入多维表格失败: ${createData.msg || JSON.stringify(createData)}`);
      }

      // 提交成功后清除边缘缓存，让下一个打开的同事立刻看到这条新评价
      waitUntil(context, purgeReviewsCache(url.origin));

      const newRecordId = createData.data?.record?.record_id || String(now);
      const editToken = /^rec[A-Za-z0-9]+$/.test(newRecordId)
        ? await signRecordToken(newRecordId, cfg.appSecret)
        : "";

      return jsonResponse({
        ok: true,
        editToken,
        review: {
          id: newRecordId,
          taste,
          value,
          speed,
          env: envVal,
          again,
          text,
          by: authorName,
          openId: authorOpenId,
          ts: now,
          photos: fileTokens.map((t) => `/api/photo?token=${encodeURIComponent(t)}`),
        },
      });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "提交评价失败" }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
}
