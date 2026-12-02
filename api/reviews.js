import {
  asText,
  FEISHU_BASE,
  getConfig,
  getRequestUser,
  getTenantAccessToken,
  isCloudConfigured,
  listAllBitableRecords,
  signRecordToken,
  uploadBase64ImageToBitable,
  verifyRecordToken,
} from "./_lib/feishu.js";

const VALID_AREAS = new Set(["hz", "sh", "sz", "bj"]);

// 并行读取三张多维表格并组装响应体（等待时间取决于最慢一张，而不是串行叠加）
async function buildReviewsPayload(cfg, includeShops) {
  const tenantToken = await getTenantAccessToken(cfg);
  const wantShops = includeShops && Boolean(cfg.shopsTableId);

  const [rows, shopRows, wmRows] = await Promise.all([
    listAllBitableRecords(cfg.bitableAppToken, cfg.reviewsTableId, tenantToken),
    wantShops
      ? listAllBitableRecords(cfg.bitableAppToken, cfg.shopsTableId, tenantToken).catch(() => null)
      : Promise.resolve(null),
    cfg.wmTableId
      ? listAllBitableRecords(cfg.bitableAppToken, cfg.wmTableId, tenantToken).catch(() => null)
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

  // 按评价时间倒序排列（最新评价在前）
  for (const area of Object.keys(reviewsByArea)) {
    for (const shop of Object.keys(reviewsByArea[area])) {
      reviewsByArea[area][shop].sort((a, b) => b.ts - a.ts);
    }
  }

  // 如果配置了多维表格店铺库，也把多维表格中新增/维护的门店合并返回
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

export default async function handler(req, res) {
  const cfg = getConfig();
  if (!isCloudConfigured(cfg)) {
    return res.status(200).json({ ok: true, enabled: false, reviewsByArea: {} });
  }

  if (req.method === "GET") {
    try {
      const includeShops = req.query?.includeShops === "1";
      const data = await buildReviewsPayload(cfg, includeShops);
      // 浏览器/CDN 短缓存：重复打开直接命中，不再反复全量读飞书
      res.setHeader("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
      return res.status(200).json(data);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message || "读取多维表格失败" });
    }
  }

  if (req.method === "POST" || req.method === "PUT" || req.method === "DELETE") {
    const user = await getRequestUser(req, cfg);
    const body = req.body || {};

    const action =
      req.method === "DELETE" || body.action === "delete"
        ? "delete"
        : req.method === "PUT" || body.action === "update"
        ? "update"
        : "create";

    if (action === "delete" || action === "update") {
      const recordId = String(body.recordId || "").trim();
      const editToken = String(body.editToken || "").trim();
      if (!/^rec[A-Za-z0-9]+$/.test(recordId)) {
        return res.status(400).json({ ok: false, error: "无效的评价记录 ID" });
      }
      try {
        const tenantToken = await getTenantAccessToken(cfg);
        const recUrl = `${FEISHU_BASE}/open-apis/bitable/v1/apps/${encodeURIComponent(cfg.bitableAppToken)}/tables/${encodeURIComponent(cfg.reviewsTableId)}/records/${encodeURIComponent(recordId)}`;
        const getResp = await fetch(recUrl, {
          headers: { Authorization: `Bearer ${tenantToken}` },
        });
        const getData = await getResp.json();
        if (getData.code !== 0 || !getData.data?.record) {
          return res.status(404).json({ ok: false, error: "未找到该条评价或已被删除" });
        }
        const existingFields = getData.data.record.fields || {};
        const ownerOpenId = asText(existingFields["评价人OpenID"]).trim();
        const isFeishuOwner = Boolean(user?.openId && ownerOpenId && user.openId === ownerOpenId);
        const hasValidToken = verifyRecordToken(recordId, editToken, cfg.appSecret);
        if (!isFeishuOwner && !hasValidToken) {
          return res.status(403).json({ ok: false, error: "只能修改或删除自己发布的评价" });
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
          return res.status(200).json({ ok: true, deletedId: recordId });
        }

        const taste = Math.min(5, Math.max(1, Number(body.taste) || 0));
        const value = Math.min(5, Math.max(1, Number(body.value) || 0));
        const speed = Math.min(5, Math.max(1, Number(body.speed) || 0));
        const envVal = Math.min(5, Math.max(1, Number(body.env) || 0));
        const again = Boolean(body.again);
        const text = String(body.text || "").trim();
        const rawPhotos = Array.isArray(body.photos) ? body.photos.slice(0, 3) : [];
        if (!taste || !value || !speed || !envVal || text.length < 8) {
          return res.status(400).json({ ok: false, error: "请打满四个维度且评语不少于 8 个字" });
        }

        const resolvedTokens = await Promise.all(
          rawPhotos.map(async (p, i) => {
            const s = String(p || "").trim();
            const existingMatch = /^\/api\/photo\?token=([A-Za-z0-9_-]{10,128})$/.exec(s);
            if (existingMatch) return existingMatch[1];
            return uploadBase64ImageToBitable(s, i + 1, cfg.bitableAppToken, tenantToken).catch(() => null);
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

        const nextEditToken = signRecordToken(recordId, cfg.appSecret);
        return res.status(200).json({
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
        return res.status(500).json({ ok: false, error: err.message || "操作评价失败" });
      }
    }

    if (!user && !cfg.allowGuestReview) {
      return res.status(401).json({ ok: false, needLogin: true, error: "请先使用飞书登录再提交评价" });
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
      return res.status(400).json({ ok: false, error: "请打满四个维度且评语不少于 8 个字" });
    }

    try {
      const tenantToken = await getTenantAccessToken(cfg);
      // 图片并行上传：带 3 张图时写入耗时从"三张相加"降为"最长一张"
      const uploadResults = await Promise.all(
        rawPhotos.map((p, i) =>
          uploadBase64ImageToBitable(p, i + 1, cfg.bitableAppToken, tenantToken).catch(() => null)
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

      const createUrl = `${FEISHU_BASE}/open-apis/bitable/v1/apps/${encodeURIComponent(cfg.bitableAppToken)}/tables/${encodeURIComponent(cfg.reviewsTableId)}/records`;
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

      const newRecordId = createData.data?.record?.record_id || String(now);
      const editToken = /^rec[A-Za-z0-9]+$/.test(newRecordId)
        ? signRecordToken(newRecordId, cfg.appSecret)
        : "";

      return res.status(200).json({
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
      return res.status(500).json({ ok: false, error: err.message || "提交评价失败" });
    }
  }

  return res.status(405).json({ ok: false, error: "Method Not Allowed" });
}
