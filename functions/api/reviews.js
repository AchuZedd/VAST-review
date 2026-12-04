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
const EXTRA_REVIEW_FIELDS = ["必点菜", "慎点菜", "排队情况", "点赞记录"];
let ensuredReviewFieldsSet = null;

// —— 性能：边缘缓存 + 并行读取 ——
const EDGE_FRESH_MS = 60_000;
const EDGE_STALE_MS = 10 * 60_000;
const BROWSER_CACHE = "public, max-age=30, stale-while-revalidate=60";
const EDGE_STORE_CACHE = "public, max-age=86400";

function getEdgeCache() {
  try {
    if (typeof caches !== "undefined" && caches.default) return caches.default;
  } catch (e) {}
  return null;
}

function makeCacheKey(requestUrl) {
  const u = new URL(requestUrl);
  u.searchParams.delete("refresh");
  return new Request(u.toString(), { method: "GET" });
}

function waitUntil(context, promise) {
  if (context && typeof context.waitUntil === "function") {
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

function parseDishTags(raw) {
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(
        raw
          .map((x) => asText(x).trim().slice(0, 18))
          .filter(Boolean)
      )
    ).slice(0, 5);
  }
  const s = asText(raw).trim();
  if (!s) return [];
  return Array.from(
    new Set(
      s
        .split(/[,，、/|\n;；]+/)
        .map((x) => x.trim().slice(0, 18))
        .filter(Boolean)
    )
  ).slice(0, 5);
}

function parseLikeKeys(raw) {
  const s = asText(raw).trim();
  if (!s) return [];
  return Array.from(
    new Set(
      s
        .split(/[,|\n\s]+/)
        .map((x) => x.trim())
        .filter((x) => x.length >= 4 && x.length <= 80)
    )
  );
}

function cleanQueueTag(raw) {
  const s = asText(raw).trim().slice(0, 20);
  if (!s) return "";
  if (s.includes("免排")) return "⚡ 免排队";
  if (s.includes("小排") || s.includes("12:10") || s.includes("12:15")) return "⏱️ 12:15后小排";
  if (s.includes("长队") || s.includes("必排") || s.includes("排队久")) return "🔥 饭点排队久";
  return s;
}

async function ensureReviewExtraFields(cfg, tenantToken) {
  if (ensuredReviewFieldsSet && EXTRA_REVIEW_FIELDS.every((f) => ensuredReviewFieldsSet.has(f))) {
    return ensuredReviewFieldsSet;
  }
  const fieldsUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
    cfg.bitableAppToken
  )}/tables/${encodeURIComponent(cfg.reviewsTableId)}/fields?page_size=100`;
  const found = new Set();
  try {
    const r = await fetch(fieldsUrl, {
      headers: { Authorization: `Bearer ${tenantToken}` },
    });
    const d = await r.json();
    if (d.code === 0 && Array.isArray(d.data?.items)) {
      for (const item of d.data.items) {
        if (item?.field_name) found.add(item.field_name);
      }
    }
    for (const fname of EXTRA_REVIEW_FIELDS) {
      if (!found.has(fname)) {
        const cr = await fetch(fieldsUrl.split("?")[0], {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Authorization: `Bearer ${tenantToken}`,
          },
          body: JSON.stringify({ field_name: fname, type: 1 }),
        });
        const cd = await cr.json();
        if (cd.code === 0 || String(cd.msg || "").includes("exist")) {
          found.add(fname);
        }
      }
    }
    ensuredReviewFieldsSet = found;
  } catch (e) {
    if (!ensuredReviewFieldsSet) ensuredReviewFieldsSet = found;
  }
  return ensuredReviewFieldsSet;
}

// 并行读取三张多维表格并组装响应体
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
      mustTry: parseDishTags(f["必点菜"]),
      avoidDish: parseDishTags(f["慎点菜"]),
      queue: cleanQueueTag(f["排队情况"]),
      likes: parseLikeKeys(f["点赞记录"]),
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
          if (age > EDGE_FRESH_MS) {
            waitUntil(context, rebuildAndCache(context, cfg, includeShops, cache, cacheKey));
          }
          return resp;
        }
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
      body.action === "like"
        ? "like"
        : request.method === "DELETE" || body.action === "delete"
        ? "delete"
        : request.method === "PUT" || body.action === "update"
        ? "update"
        : "create";

    // —— 分支 0：给靠谱评价点「有用 👍」 ——
    if (action === "like") {
      const recordId = String(body.recordId || "").trim();
      if (!/^rec[A-Za-z0-9]+$/.test(recordId)) {
        return jsonResponse({ ok: false, error: "无效的评价 ID" }, 400);
      }
      const rawCid = String(body.clientId || "")
        .replace(/[^A-Za-z0-9_-]/g, "")
        .slice(0, 40);
      const voterKey = user?.openId
        ? `oid:${user.openId}`
        : rawCid
        ? `cid:${rawCid}`
        : "";
      if (!voterKey) {
        return jsonResponse({ ok: false, error: "缺少点赞标识" }, 400);
      }

      try {
        const tenantToken = await getTenantAccessToken(cfg);
        const extraSet = await ensureReviewExtraFields(cfg, tenantToken);
        if (!extraSet.has("点赞记录")) {
          return jsonResponse({ ok: false, error: "点赞字段尚未初始化" }, 500);
        }
        const recUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
          cfg.bitableAppToken
        )}/tables/${encodeURIComponent(cfg.reviewsTableId)}/records/${encodeURIComponent(recordId)}`;
        const getResp = await fetch(recUrl, {
          headers: { Authorization: `Bearer ${tenantToken}` },
        });
        const getData = await getResp.json();
        if (getData.code !== 0 || !getData.data?.record) {
          return jsonResponse({ ok: false, error: "未找到该评价" }, 404);
        }
        const curLikes = parseLikeKeys(getData.data.record.fields?.["点赞记录"]);
        const idx = curLikes.indexOf(voterKey);
        let liked = false;
        if (idx >= 0) {
          curLikes.splice(idx, 1);
          liked = false;
        } else {
          curLikes.push(voterKey);
          liked = true;
        }
        const putResp = await fetch(recUrl, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Authorization: `Bearer ${tenantToken}`,
          },
          body: JSON.stringify({ fields: { 点赞记录: curLikes.join(",") } }),
        });
        const putData = await putResp.json();
        if (putData.code !== 0) {
          throw new Error(`点赞同步失败: ${putData.msg || JSON.stringify(putData)}`);
        }
        waitUntil(context, purgeReviewsCache(url.origin));
        return jsonResponse({ ok: true, recordId, liked, likes: curLikes });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "点赞失败" }, 500);
      }
    }

    if (action === "delete" || action === "update") {
      const recordId = String(body.recordId || "").trim();
      const editToken = String(body.editToken || "").trim();
      if (!/^rec[A-Za-z0-9]+$/.test(recordId)) {
        return jsonResponse({ ok: false, error: "无效的评价记录 ID" }, 400);
      }

      try {
        const tenantToken = await getTenantAccessToken(cfg);
        const recUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
          cfg.bitableAppToken
        )}/tables/${encodeURIComponent(cfg.reviewsTableId)}/records/${encodeURIComponent(recordId)}`;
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
        const mustTry = parseDishTags(body.mustTry);
        const avoidDish = parseDishTags(body.avoidDish);
        const queue = cleanQueueTag(body.queue);
        if (!taste || !value || !speed || !envVal || text.length < 8) {
          return jsonResponse({ ok: false, error: "请打满四个维度且评语不少于 8 个字" }, 400);
        }

        const [resolvedTokens, extraSet] = await Promise.all([
          Promise.all(
            rawPhotos.map(async (p, i) => {
              const s = String(p || "").trim();
              const existingMatch = /^\/api\/photo\?token=([A-Za-z0-9_-]{10,128})$/.exec(s);
              if (existingMatch) return existingMatch[1];
              return uploadBase64ImageToBitable(s, i + 1, cfg.bitableAppToken, tenantToken, cfg.feishuBase).catch(
                () => null
              );
            })
          ),
          ensureReviewExtraFields(cfg, tenantToken),
        ]);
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
        if (extraSet.has("必点菜")) updateFields["必点菜"] = mustTry.join("、");
        if (extraSet.has("慎点菜")) updateFields["慎点菜"] = avoidDish.join("、");
        if (extraSet.has("排队情况")) updateFields["排队情况"] = queue;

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
            mustTry,
            avoidDish,
            queue,
            likes: parseLikeKeys(existingFields["点赞记录"]),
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
    const mustTry = parseDishTags(body.mustTry);
    const avoidDish = parseDishTags(body.avoidDish);
    const queue = cleanQueueTag(body.queue);

    if (!shop || !taste || !value || !speed || !envVal || text.length < 8) {
      return jsonResponse({ ok: false, error: "请打满四个维度且评语不少于 8 个字" }, 400);
    }

    try {
      const tenantToken = await getTenantAccessToken(cfg);
      const [uploadResults, extraSet] = await Promise.all([
        Promise.all(
          rawPhotos.map((p, i) =>
            uploadBase64ImageToBitable(p, i + 1, cfg.bitableAppToken, tenantToken, cfg.feishuBase).catch(() => null)
          )
        ),
        ensureReviewExtraFields(cfg, tenantToken),
      ]);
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
      if (mustTry.length > 0 && extraSet.has("必点菜")) fields["必点菜"] = mustTry.join("、");
      if (avoidDish.length > 0 && extraSet.has("慎点菜")) fields["慎点菜"] = avoidDish.join("、");
      if (queue && extraSet.has("排队情况")) fields["排队情况"] = queue;

      const createUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
        cfg.bitableAppToken
      )}/tables/${encodeURIComponent(cfg.reviewsTableId)}/records`;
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
          mustTry,
          avoidDish,
          queue,
          likes: [],
        },
      });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "提交评价失败" }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
}
