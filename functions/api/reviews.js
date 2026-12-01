import {
  asText,
  getConfig,
  getRequestUser,
  getTenantAccessToken,
  isCloudConfigured,
  jsonResponse,
  listAllBitableRecords,
  uploadBase64ImageToBitable,
} from "../_lib/feishu.js";

const VALID_AREAS = new Set(["hz", "sh", "sz", "bj"]);

export async function onRequest(context) {
  const { request, env } = context;
  const cfg = getConfig(env);
  if (!isCloudConfigured(cfg)) {
    return jsonResponse({ ok: true, enabled: false, reviewsByArea: {} });
  }

  const url = new URL(request.url);

  if (request.method === "GET") {
    try {
      const tenantToken = await getTenantAccessToken(cfg);
      const rows = await listAllBitableRecords(cfg.bitableAppToken, cfg.reviewsTableId, tenantToken, cfg.feishuBase);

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
      if (url.searchParams.get("includeShops") === "1" && cfg.shopsTableId) {
        try {
          const shopRows = await listAllBitableRecords(cfg.bitableAppToken, cfg.shopsTableId, tenantToken, cfg.feishuBase);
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
        } catch {
          extraShopsByArea = null;
        }
      }

      return jsonResponse(
        { ok: true, enabled: true, reviewsByArea, extraShopsByArea },
        200,
        { "Cache-Control": "public, max-age=3, stale-while-revalidate=15" }
      );
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "读取多维表格失败" }, 500);
    }
  }

  if (request.method === "POST") {
    const user = await getRequestUser(request, cfg);
    if (!user && !cfg.allowGuestReview) {
      return jsonResponse({ ok: false, needLogin: true, error: "请先使用飞书登录再提交评价" }, 401);
    }

    let body = {};
    try {
      body = await request.json();
    } catch {}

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
      const fileTokens = [];
      for (let i = 0; i < rawPhotos.length; i++) {
        const ft = await uploadBase64ImageToBitable(rawPhotos[i], i + 1, cfg.bitableAppToken, tenantToken, cfg.feishuBase);
        if (ft) fileTokens.push(ft);
      }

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

      return jsonResponse({
        ok: true,
        review: {
          id: createData.data?.record?.record_id || String(now),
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
