import {
  asText,
  getConfig,
  getRequestUser,
  getTenantAccessToken,
  isCloudConfigured,
  jsonResponse,
  listAllBitableRecords,
  signRecordToken,
  verifyRecordToken,
} from "./feishu.js";

const VALID_AREAS = new Set(["hz", "sh", "sz", "bj"]);
const HUB_TABLE_NAME = "互动组局";

let cachedHubTableId = "";
const localMemHub = []; // 本地未配云端时的内存兜底

function getEdgeCache() {
  try {
    if (typeof caches !== "undefined" && caches.default) return caches.default;
  } catch {}
  return null;
}

function waitUntil(context, promise) {
  if (context && typeof context.waitUntil === "function") {
    context.waitUntil(promise.catch(() => {}));
  }
  return promise;
}

async function purgeHubCache(origin, area) {
  const cache = getEdgeCache();
  if (!cache) return;
  try {
    const areas = area ? [area] : ["hz", "sh", "sz", "bj"];
    await Promise.allSettled(
      areas.map((a) => cache.delete(new Request(`${origin}/api/hub?area=${a}`)))
    );
  } catch {}
}

function cleanVoterKey(user, clientId) {
  if (user?.openId) return `oid:${user.openId}`;
  const cid = String(clientId || "")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 40);
  return cid ? `cid:${cid}` : `anon:${Date.now()}`;
}

function cleanUserName(user, inputName, fallback = "热心同事") {
  if (user?.name) return String(user.name).trim().slice(0, 20);
  const s = String(inputName || "").trim().slice(0, 20);
  return s || fallback;
}

// 计算北京时间当天指定 HH:MM 的毫秒时间戳（用于饭搭子局自动在饭点后清零）
function computeCnCutoffTs(departTimeStr, nowMs) {
  const cnOffset = 8 * 3600 * 1000;
  const cnNow = new Date(nowMs + cnOffset);
  const y = cnNow.getUTCFullYear();
  const m = cnNow.getUTCMonth();
  const d = cnNow.getUTCDate();
  const hm = /^(\d{1,2}):(\d{2})$/.exec(String(departTimeStr || "").trim());
  const depHour = hm ? Number(hm[1]) : 12;
  // 午餐局默认 14:30 自动结束；晚餐/夜宵局默认 21:30 自动结束
  const endHour = depHour >= 15 ? 21 : 14;
  const endMin = 30;
  const targetMs = Date.UTC(y, m, d, endHour, endMin, 0) - cnOffset;
  return Math.max(nowMs + 75 * 60_000, targetMs);
}

async function ensureHubTable(cfg, env, tenantToken) {
  const envTid = String(env?.BITABLE_HUB_TABLE_ID || "").trim();
  if (envTid) return envTid;
  if (cachedHubTableId) return cachedHubTableId;

  const listUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
    cfg.bitableAppToken
  )}/tables?page_size=100`;
  const listResp = await fetch(listUrl, {
    headers: { Authorization: `Bearer ${tenantToken}` },
  });
  const listData = await listResp.json();
  if (listData.code !== 0) {
    throw new Error(`查询多维表格列表失败: ${listData.msg || JSON.stringify(listData)}`);
  }
  const existing = (listData.data?.items || []).find((t) => t.name === HUB_TABLE_NAME);
  if (existing?.table_id) {
    cachedHubTableId = existing.table_id;
    return cachedHubTableId;
  }

  const createUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
    cfg.bitableAppToken
  )}/tables`;
  const createResp = await fetch(createUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${tenantToken}`,
    },
    body: JSON.stringify({
      table: {
        name: HUB_TABLE_NAME,
        default_view_name: "进行中组局",
        fields: [
          { field_name: "标题", type: 1 },
          { field_name: "类型", type: 1 },
          { field_name: "工区", type: 1 },
          { field_name: "发起人", type: 1 },
          { field_name: "状态JSON", type: 1 },
          { field_name: "创建时间", type: 1 },
          { field_name: "过期时间", type: 1 },
        ],
      },
    }),
  });
  const createData = await createResp.json();
  if (createData.code !== 0 || !createData.data?.table_id) {
    throw new Error(`自动创建『${HUB_TABLE_NAME}』表失败: ${createData.msg || JSON.stringify(createData)}`);
  }
  cachedHubTableId = createData.data.table_id;
  return cachedHubTableId;
}

function rowToHubItem(row) {
  const f = row.fields || {};
  const type = asText(f["类型"]).trim();
  const area = asText(f["工区"]).trim().toLowerCase() || "hz";
  const createdAt = Number(asText(f["创建时间"])) || (row.created_time ? row.created_time * 1000 : Date.now());
  const expireAt = Number(asText(f["过期时间"])) || createdAt + 2 * 3600_000;
  let state = {};
  try {
    state = JSON.parse(asText(f["状态JSON"]) || "{}") || {};
  } catch {
    state = {};
  }
  return {
    id: row.record_id,
    type,
    area,
    title: asText(f["标题"]).trim(),
    hostName: asText(f["发起人"]).trim() || state.hostName || "同事",
    createdAt,
    expireAt,
    closed: Boolean(state.closed) || expireAt <= Date.now(),
    state,
  };
}

async function listAreaHubItems(cfg, env, area, targetId, context) {
  const now = Date.now();
  if (!isCloudConfigured(cfg)) {
    const list = localMemHub
      .filter((x) => (x.area === area && x.expireAt > now - 20 * 60_000) || (targetId && x.id === targetId))
      .map((x) => ({ ...x, closed: Boolean(x.state?.closed) || x.expireAt <= now }))
      .sort((a, b) => b.createdAt - a.createdAt);
    return list;
  }

  const tenantToken = await getTenantAccessToken(cfg);
  const tableId = await ensureHubTable(cfg, env, tenantToken);
  const rows = await listAllBitableRecords(cfg.bitableAppToken, tableId, tenantToken, cfg.feishuBase);

  const staleIds = [];
  const items = [];
  for (const r of rows) {
    const item = rowToHubItem(r);
    if (!item.type) continue;
    // 超过 18 小时已过期的历史组局自动后台清理，保持表格轻快
    if (now - item.expireAt > 18 * 3600_000 && item.id !== targetId) {
      if (staleIds.length < 6) staleIds.push(item.id);
      continue;
    }
    const isRecentEnough = item.expireAt > now - 20 * 60_000;
    if ((item.area === area && isRecentEnough) || (targetId && item.id === targetId)) {
      items.push(item);
    }
  }

  if (staleIds.length > 0) {
    const cleanup = Promise.allSettled(
      staleIds.map((rid) =>
        fetch(
          `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
            cfg.bitableAppToken
          )}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(rid)}`,
          { method: "DELETE", headers: { Authorization: `Bearer ${tenantToken}` } }
        )
      )
    );
    waitUntil(context, cleanup);
  }

  items.sort((a, b) => {
    if (a.closed !== b.closed) return a.closed ? 1 : -1;
    return b.createdAt - a.createdAt;
  });
  return items;
}

async function createHubRecord(cfg, env, recordPayload) {
  const now = Date.now();
  if (!isCloudConfigured(cfg)) {
    const id = `local_${now}_${Math.random().toString(36).slice(2, 6)}`;
    const item = {
      id,
      type: recordPayload.type,
      area: recordPayload.area,
      title: recordPayload.title,
      hostName: recordPayload.hostName,
      createdAt: now,
      expireAt: recordPayload.expireAt,
      closed: false,
      state: recordPayload.state,
    };
    localMemHub.unshift(item);
    return { item, manageToken: id };
  }

  const tenantToken = await getTenantAccessToken(cfg);
  const tableId = await ensureHubTable(cfg, env, tenantToken);
  const fields = {
    标题: recordPayload.title,
    类型: recordPayload.type,
    工区: recordPayload.area,
    发起人: recordPayload.hostName,
    状态JSON: JSON.stringify(recordPayload.state),
    创建时间: String(now),
    过期时间: String(recordPayload.expireAt),
  };

  const url = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
    cfg.bitableAppToken
  )}/tables/${encodeURIComponent(tableId)}/records`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${tenantToken}`,
    },
    body: JSON.stringify({ fields }),
  });
  const data = await resp.json();
  if (data.code !== 0 || !data.data?.record?.record_id) {
    throw new Error(`创建组局失败: ${data.msg || JSON.stringify(data)}`);
  }
  const id = data.data.record.record_id;
  const manageToken = await signRecordToken(id, cfg.appSecret);
  return {
    item: {
      id,
      type: recordPayload.type,
      area: recordPayload.area,
      title: recordPayload.title,
      hostName: recordPayload.hostName,
      createdAt: now,
      expireAt: recordPayload.expireAt,
      closed: false,
      state: recordPayload.state,
    },
    manageToken,
  };
}

async function mutateHubRecord(cfg, env, id, mutator) {
  const now = Date.now();
  if (!isCloudConfigured(cfg) || String(id).startsWith("local_")) {
    const idx = localMemHub.findIndex((x) => x.id === id);
    if (idx < 0) throw new Error("未找到该组局或已过期");
    const cur = localMemHub[idx];
    const res = await mutator(cur);
    if (res?.deleted) {
      localMemHub.splice(idx, 1);
      return { deleted: true, area: cur.area };
    }
    cur.state = res.state;
    if (res.expireAt) cur.expireAt = res.expireAt;
    cur.closed = Boolean(cur.state.closed) || cur.expireAt <= now;
    return { item: cur, area: cur.area };
  }

  if (!/^rec[A-Za-z0-9]+$/.test(id)) {
    throw new Error("无效的组局 ID");
  }

  const tenantToken = await getTenantAccessToken(cfg);
  const tableId = await ensureHubTable(cfg, env, tenantToken);
  const recUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
    cfg.bitableAppToken
  )}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(id)}`;

  const getResp = await fetch(recUrl, {
    headers: { Authorization: `Bearer ${tenantToken}` },
  });
  const getData = await getResp.json();
  if (getData.code !== 0 || !getData.data?.record) {
    throw new Error("未找到该组局或已过期清理");
  }
  const cur = rowToHubItem(getData.data.record);
  const res = await mutator(cur);

  if (res?.deleted) {
    await fetch(recUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tenantToken}` },
    });
    return { deleted: true, area: cur.area };
  }

  const nextExpire = res.expireAt || cur.expireAt;
  const putResp = await fetch(recUrl, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${tenantToken}`,
    },
    body: JSON.stringify({
      fields: {
        状态JSON: JSON.stringify(res.state),
        过期时间: String(nextExpire),
      },
    }),
  });
  const putData = await putResp.json();
  if (putData.code !== 0) {
    throw new Error(`同步组局状态失败: ${putData.msg || JSON.stringify(putData)}`);
  }
  const updated = {
    ...cur,
    expireAt: nextExpire,
    closed: Boolean(res.state.closed) || nextExpire <= now,
    state: res.state,
  };
  return { item: updated, area: cur.area };
}

export async function handleHubRequest(request, env = {}, context = null) {
  const cfg = getConfig(env);
  const url = new URL(request.url);

  if (request.method === "GET") {
    const areaRaw = String(url.searchParams.get("area") || "hz").toLowerCase();
    const area = VALID_AREAS.has(areaRaw) ? areaRaw : "hz";
    const targetId = String(url.searchParams.get("id") || "").trim();
    const bypass = url.searchParams.get("refresh") === "1" || Boolean(targetId);

    const cache = getEdgeCache();
    const cacheKey = cache ? new Request(`${url.origin}/api/hub?area=${area}`) : null;
    if (cache && cacheKey && !bypass) {
      try {
        const hit = await cache.match(cacheKey);
        if (hit) {
          const cachedAt = Number(hit.headers.get("x-vast-hub-at") || 0);
          if (Date.now() - cachedAt <= 8_000) {
            return new Response(hit.body, hit);
          }
        }
      } catch {}
    }

    try {
      const items = await listAreaHubItems(cfg, env, area, targetId, context);
      const payload = {
        ok: true,
        area,
        items,
        now: Date.now(),
      };
      const resp = jsonResponse(payload, 200, {
        "Cache-Control": "no-store",
        "x-vast-hub-at": String(Date.now()),
      });
      if (cache && cacheKey && !targetId) {
        const store = jsonResponse(payload, 200, {
          "Cache-Control": "public, max-age=15",
          "x-vast-hub-at": String(Date.now()),
        });
        waitUntil(context, cache.put(cacheKey, store));
      }
      return resp;
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "获取组局列表失败" }, 500);
    }
  }

  if (request.method === "POST") {
    const user = await getRequestUser(request, cfg);
    let body = {};
    try {
      body = await request.json();
    } catch {}

    const action = String(body.action || "").trim();
    const voterKey = cleanVoterKey(user, body.clientId);
    const now = Date.now();

    try {
      // 1. 发起「3选1 干饭轻投票」
      if (action === "create_poll") {
        const area = VALID_AREAS.has(body.area) ? body.area : "hz";
        const hostName = cleanUserName(user, body.hostName, "干饭主理人");
        const rawShops = Array.isArray(body.shops) ? body.shops : [];
        const options = rawShops
          .map((s) => ({
            n: String(s?.n || s || "").trim().slice(0, 50),
            c: String(s?.c || "餐饮").trim().slice(0, 16),
            d: s?.d != null && Number.isFinite(Number(s.d)) ? Math.round(Number(s.d)) : null,
            a: s?.a != null && Number.isFinite(Number(s.a)) ? Math.round(Number(s.a)) : null,
            avg: s?.avg != null && Number.isFinite(Number(s.avg)) ? Number(s.avg) : null,
          }))
          .filter((s) => s.n.length >= 1)
          .slice(0, 4);
        if (options.length < 2) {
          return jsonResponse({ ok: false, error: "请至少选择 2 家候选门店发起投票" }, 400);
        }
        const durMin = Math.min(240, Math.max(10, Number(body.durationMin) || 60));
        const title = String(body.title || `${hostName}发起的干饭投票`).trim().slice(0, 40);
        const state = {
          hostKey: voterKey,
          hostOpenId: user?.openId || "",
          hostName,
          options,
          votes: {
            [voterKey]: { idx: 0, name: hostName, ts: now },
          },
          closed: false,
        };
        const { item, manageToken } = await createHubRecord(cfg, env, {
          type: "poll",
          area,
          title,
          hostName,
          expireAt: now + durMin * 60_000,
          state,
        });
        waitUntil(context, purgeHubCache(url.origin, area));
        return jsonResponse({ ok: true, item, manageToken });
      }

      // 2. 参与「3选1 投票」
      if (action === "vote_poll") {
        const id = String(body.id || "").trim();
        const optIdx = Number(body.optionIdx);
        const voterName = cleanUserName(user, body.voterName, "热心同事");
        const { item, area } = await mutateHubRecord(cfg, env, id, (cur) => {
          if (cur.type !== "poll") throw new Error("组局类型不匹配");
          if (cur.closed) throw new Error("该投票已截止");
          const opts = cur.state?.options || [];
          if (!Number.isInteger(optIdx) || optIdx < 0 || optIdx >= opts.length) {
            throw new Error("无效的候选项");
          }
          const votes = { ...(cur.state.votes || {}) };
          if (votes[voterKey] && votes[voterKey].idx === optIdx) {
            delete votes[voterKey];
          } else {
            votes[voterKey] = { idx: optIdx, name: voterName, ts: now };
          }
          return { state: { ...cur.state, votes } };
        });
        waitUntil(context, purgeHubCache(url.origin, area));
        return jsonResponse({ ok: true, item });
      }

      // 3. 发起「今日饭搭子发车」
      if (action === "create_buddy") {
        const area = VALID_AREAS.has(body.area) ? body.area : "hz";
        const hostName = cleanUserName(user, body.hostName, "干饭队长");
        const shopName = String(body.shopName || "").trim().slice(0, 50);
        if (shopName.length < 2) {
          return jsonResponse({ ok: false, error: "请填写要去的门店名称" }, 400);
        }
        const departTime = String(body.departTime || "12:15").trim().slice(0, 10);
        const maxPeople = Math.min(10, Math.max(2, Math.round(Number(body.maxPeople) || 4)));
        const note = String(body.note || "").trim().slice(0, 50);
        const expireAt = computeCnCutoffTs(departTime, now);
        const state = {
          hostKey: voterKey,
          hostOpenId: user?.openId || "",
          hostName,
          shopName,
          departTime,
          maxPeople,
          note,
          members: [{ key: voterKey, name: hostName, ts: now }],
          closed: false,
        };
        const { item, manageToken } = await createHubRecord(cfg, env, {
          type: "buddy",
          area,
          title: `${departTime} ${shopName}`,
          hostName,
          expireAt,
          state,
        });
        waitUntil(context, purgeHubCache(url.origin, area));
        return jsonResponse({ ok: true, item, manageToken });
      }

      // 4. 饭搭子「上车 / 下车」
      if (action === "toggle_buddy") {
        const id = String(body.id || "").trim();
        const memberName = cleanUserName(user, body.memberName, "饭搭子");
        const { item, area } = await mutateHubRecord(cfg, env, id, (cur) => {
          if (cur.type !== "buddy") throw new Error("组局类型不匹配");
          if (cur.closed) throw new Error("该饭局已截止发车");
          const members = Array.isArray(cur.state?.members) ? [...cur.state.members] : [];
          const idx = members.findIndex((m) => m.key === voterKey);
          if (idx >= 0) {
            if (members[idx].key === cur.state.hostKey && members.length > 1) {
              throw new Error("发车队长不能中途下车，如需取消可点击结束发车");
            }
            members.splice(idx, 1);
          } else {
            if (members.length >= (cur.state.maxPeople || 4)) {
              throw new Error("这趟车已经满员啦！");
            }
            members.push({ key: voterKey, name: memberName, ts: now });
          }
          return { state: { ...cur.state, members } };
        });
        waitUntil(context, purgeHubCache(url.origin, area));
        return jsonResponse({ ok: true, item });
      }

      // 5. 发起「下午茶拼奶茶/拼咖啡」快闪接龙
      if (action === "create_tea") {
        const area = VALID_AREAS.has(body.area) ? body.area : "hz";
        const hostName = cleanUserName(user, body.hostName, "下午茶主理人");
        const brand = String(body.brand || "瑞幸咖啡").trim().slice(0, 30);
        const durMin = Math.min(120, Math.max(10, Math.round(Number(body.durationMin) || 20)));
        const note = String(body.note || "").trim().slice(0, 50);
        const state = {
          hostKey: voterKey,
          hostOpenId: user?.openId || "",
          hostName,
          brand,
          note,
          orders: [],
          closed: false,
        };
        const { item, manageToken } = await createHubRecord(cfg, env, {
          type: "tea",
          area,
          title: `拼${brand}`,
          hostName,
          expireAt: now + durMin * 60_000,
          state,
        });
        waitUntil(context, purgeHubCache(url.origin, area));
        return jsonResponse({ ok: true, item, manageToken });
      }

      // 6. 下午茶「加入一杯 / 撤回一杯」
      if (action === "add_tea_item") {
        const id = String(body.id || "").trim();
        const buyerName = cleanUserName(user, body.buyerName, "同事");
        const drink = String(body.drink || "").trim().slice(0, 30);
        if (!drink) return jsonResponse({ ok: false, error: "请填写饮品/餐品名称" }, 400);
        const cup = String(body.cup || "大杯").trim().slice(0, 10);
        const ice = String(body.ice || "少冰").trim().slice(0, 12);
        const sugar = String(body.sugar || "三分糖").trim().slice(0, 12);
        const priceNum = Number(body.price);
        const price = Number.isFinite(priceNum) && priceNum >= 0 ? Math.round(priceNum * 100) / 100 : 0;

        const { item, area } = await mutateHubRecord(cfg, env, id, (cur) => {
          if (cur.type !== "tea") throw new Error("组局类型不匹配");
          if (cur.closed) throw new Error("本次下午茶接龙已截单");
          const orders = Array.isArray(cur.state?.orders) ? [...cur.state.orders] : [];
          if (orders.length >= 40) throw new Error("单次接龙最多支持 40 杯");
          orders.push({
            itemId: `ti_${now}_${Math.random().toString(36).slice(2, 5)}`,
            key: voterKey,
            by: buyerName,
            drink,
            cup,
            ice,
            sugar,
            price,
            ts: now,
          });
          return { state: { ...cur.state, orders } };
        });
        waitUntil(context, purgeHubCache(url.origin, area));
        return jsonResponse({ ok: true, item });
      }

      if (action === "remove_tea_item") {
        const id = String(body.id || "").trim();
        const itemId = String(body.itemId || "").trim();
        const manageToken = String(body.manageToken || "").trim();
        const hasHostToken = await verifyRecordToken(id, manageToken, cfg.appSecret);
        const { item, area } = await mutateHubRecord(cfg, env, id, (cur) => {
          const orders = Array.isArray(cur.state?.orders) ? [...cur.state.orders] : [];
          const idx = orders.findIndex((o) => o.itemId === itemId);
          if (idx < 0) throw new Error("未找到该点单记录");
          const isHost =
            hasHostToken ||
            cur.state?.hostKey === voterKey ||
            Boolean(user?.openId && cur.state?.hostOpenId === user.openId);
          if (orders[idx].key !== voterKey && !isHost) {
            throw new Error("只能撤回自己点的饮品");
          }
          orders.splice(idx, 1);
          return { state: { ...cur.state, orders } };
        });
        waitUntil(context, purgeHubCache(url.origin, area));
        return jsonResponse({ ok: true, item });
      }

      // 7. 发起人提前截单 / 删除组局
      if (action === "close_hub" || action === "delete_hub") {
        const id = String(body.id || "").trim();
        const manageToken = String(body.manageToken || "").trim();
        const hasHostToken =
          String(id).startsWith("local_") || (await verifyRecordToken(id, manageToken, cfg.appSecret));
        const res = await mutateHubRecord(cfg, env, id, (cur) => {
          const isHost =
            hasHostToken ||
            cur.state?.hostKey === voterKey ||
            Boolean(user?.openId && cur.state?.hostOpenId === user.openId);
          if (!isHost) throw new Error("只有发起人可以结束或删除该组局");
          if (action === "delete_hub") return { deleted: true };
          return { state: { ...cur.state, closed: true }, expireAt: Math.min(cur.expireAt, now) };
        });
        waitUntil(context, purgeHubCache(url.origin, res.area));
        return jsonResponse({ ok: true, deleted: Boolean(res.deleted), item: res.item || null });
      }

      return jsonResponse({ ok: false, error: `未知操作: ${action}` }, 400);
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "组局操作失败" }, 400);
    }
  }

  return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
}
