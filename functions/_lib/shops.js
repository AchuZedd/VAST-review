// 自助补充新店（高德检索 + 自动分类算距 + 飞书多维表格『店铺库』去重写入）& 四工区实时天气服务
import {
  asText,
  getConfig,
  getTenantAccessToken,
  isCloudConfigured,
  jsonResponse,
  listAllBitableRecords,
} from "./feishu.js";

const OFFICES = {
  hz: { city: "杭州", district: "滨江区", adcode: "330108", center: [120.231075, 30.209885] },
  sh: { city: "上海", district: "静安区", adcode: "310106", center: [121.479786, 31.244369] },
  sz: { city: "深圳", district: "南山区", adcode: "440305", center: [113.942829, 22.528275] },
  bj: { city: "北京", district: "海淀区", adcode: "110108", center: [116.339066, 39.998914] },
};

const VALID_CATEGORIES = new Set([
  "粉面",
  "小吃快餐",
  "轻食",
  "川湘",
  "粤菜",
  "中餐地方菜",
  "日料",
  "韩餐",
  "火锅",
  "烧烤",
  "东北菜",
  "西餐东南亚",
  "饮品",
  "其他",
]);

const weatherMemCache = {}; // { [area]: { expireAt, data } }

function getEdgeCache() {
  try {
    if (typeof caches !== "undefined" && caches.default) return caches.default;
  } catch {}
  return null;
}

async function purgeReviewsEdgeCache(origin) {
  const cache = getEdgeCache();
  if (!cache || !origin) return;
  try {
    await Promise.allSettled([
      cache.delete(new Request(`${origin}/api/reviews?includeShops=1`)),
      cache.delete(new Request(`${origin}/api/reviews`)),
    ]);
  } catch {}
}

function cleanDisplayName(raw) {
  let name = String(raw || "").replace(/\u00a0/g, " ").trim();
  if (name.includes("(") && !name.includes(")")) name += ")";
  if (name.includes("（") && !name.includes("）")) name += "）";
  return name;
}

function normShopKey(name) {
  return String(name || "")
    .replace(/\s+|\u00a0/g, "")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .toLowerCase();
}

function haversineMeters(center, pt) {
  const rad = (v) => (v * Math.PI) / 180;
  const dLat = rad(pt[1] - center[1]);
  const dLng = rad(pt[0] - center[0]);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(center[1])) * Math.cos(rad(pt[1])) * Math.sin(dLng / 2) ** 2;
  return Math.round(6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export function classifyShopPoi(name, poiType = "", cost = null) {
  const hay = `${name} ${poiType}`;
  let cat = "中餐地方菜";
  if (/咖啡|coffee|茶饮|奶茶|星巴克|瑞幸|库迪|manner|喜茶|奈雪|霸王茶姬|古茗|茶百道|一点点|蜜雪冰城|柠檬茶/i.test(hay)) {
    cat = "饮品";
  } else if (/轻食|轻餐|沙拉|salad|蔬食|素食|wagas|沃歌斯|三明治|赛百味|subway|poke|波奇|减脂|健康餐|foodbowl|超级碗|能量碗|kpro|肯律/i.test(hay)) {
    cat = "轻食";
  } else if (/火锅|涮|海底捞|潮汕牛肉|羊蝎子|鱼头锅|蛙锅|椰子鸡|猪肚鸡/.test(hay)) {
    cat = "火锅";
  } else if (/烧烤|烤肉|铁板烧|烤串|炭火|烧鸟/.test(hay) && !hay.includes("拌饭")) {
    cat = "烧烤";
  } else if (/日本料理|日料|寿司|刺身|鮨|丼|寿喜烧|居酒屋|面屋|豚骨|鳗鱼/.test(hay)) {
    cat = "日料";
  } else if (/韩国料理|韩餐|韩式|石锅拌饭|豆腐煲|紫菜包饭|部队锅/.test(hay)) {
    cat = "韩餐";
  } else if (/东北菜|东北特色|饺子馆/.test(hay)) {
    cat = "东北菜";
  } else if (/川菜|湘菜|川湘|衢州|建德菜|江西|水煮鱼|酸菜鱼|太二|毛血旺|鸡公煲|浏阳蒸菜|费大厨|农耕记/.test(hay)) {
    cat = "川湘";
  } else if (/粤菜|港式|茶餐厅|冰室|潮汕|潮州|猪脚饭|烧鹅|烧腊|煲仔饭|点都德|顺德|客家/.test(hay)) {
    cat = "粤菜";
  } else if (/西餐|外国餐厅|牛排|披萨|比萨|意面|萨莉亚|新加坡|泰国|越南|东南亚|bistro/i.test(hay)) {
    cat = "西餐东南亚";
  } else if (/面|粉|米线|馄饨|云饺|水饺|汤包|抄手|胡辣汤/.test(hay)) {
    cat = "粉面";
  } else if (/快餐|小吃|汉堡|肯德基|麦当劳|汉堡王|麻辣烫|盖饭|拌饭|黄焖鸡|煎饼|肉夹馍|烧饼|包|粥|自选餐|老乡鸡|老娘舅|大米先生|沙县/.test(hay)) {
    cat = "小吃快餐";
  }

  const scenes = ["堂食"];
  if (cat === "轻食") scenes.unshift("轻食");
  if (["粉面", "小吃快餐", "轻食", "饮品"].includes(cat) || (cost != null && cost <= 45)) {
    if (!scenes.includes("外卖")) scenes.push("外卖");
  }

  const tags = [];
  if (/清真|兰州|牛肉拉面|新疆/.test(hay)) tags.push("清真");
  if (cat === "川湘" || /辣|螺蛳粉|重庆|衢州|江西/.test(hay)) tags.push("辣");
  if (cat === "轻食" || cat === "粤菜" || /粥|馄饨|蒸/.test(hay)) tags.push("清淡");
  if (["粉面", "小吃快餐", "轻食"].includes(cat) || (cost != null && cost <= 42)) {
    tags.push("适合一人食");
  } else if (["火锅", "烧烤"].includes(cat) || (cost != null && cost >= 75)) {
    tags.push("适合聚餐");
  }

  return { c: [cat], s: scenes, t: tags };
}

async function handleWeather(url, env, context) {
  const area = OFFICES[url.searchParams.get("area")] ? url.searchParams.get("area") : "hz";
  const office = OFFICES[area];
  const amapKey = String(env.AMAP_API_KEY || "").trim();
  if (!amapKey) {
    return jsonResponse({ ok: false, enabled: false });
  }

  const now = Date.now();
  const mem = weatherMemCache[area];
  if (mem && mem.expireAt > now) {
    return jsonResponse(mem.data, 200, { "Cache-Control": "public, max-age=600" });
  }

  const cache = getEdgeCache();
  const cacheKey = cache ? new Request(`${url.origin}/api/shops?action=weather&area=${area}`) : null;
  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return new Response(hit.body, hit);
    } catch {}
  }

  try {
    const qs = new URLSearchParams({ key: amapKey, city: office.adcode, extensions: "base" });
    const resp = await fetch(`https://restapi.amap.com/v3/weather/weatherInfo?${qs}`);
    const data = await resp.json();
    const live = data.lives?.[0];
    if (data.status !== "1" || !live) {
      return jsonResponse({ ok: false, error: "天气暂不可用" }, 200);
    }
    const payload = {
      ok: true,
      area,
      city: office.city,
      district: live.city || office.district,
      weather: String(live.weather || ""),
      temp: Number(live.temperature),
      humidity: String(live.humidity || ""),
      wind: String(live.winddirection || ""),
    };
    weatherMemCache[area] = { expireAt: now + 15 * 60_000, data: payload };
    const out = jsonResponse(payload, 200, { "Cache-Control": "public, max-age=900" });
    if (cache && cacheKey) {
      const store = out.clone();
      const p = cache.put(cacheKey, store).catch(() => {});
      if (context && typeof context.waitUntil === "function") context.waitUntil(p);
    }
    return out;
  } catch {
    return jsonResponse({ ok: false, error: "天气获取异常" }, 200);
  }
}

async function handlePoiSearch(url, env) {
  const area = OFFICES[url.searchParams.get("area")] ? url.searchParams.get("area") : "hz";
  const q = String(url.searchParams.get("q") || "").trim();
  if (!q) return jsonResponse({ ok: false, error: "请输入要搜索的店名关键词" }, 400);

  const amapKey = String(url.searchParams.get("amapKey") || env.AMAP_API_KEY || "").trim();
  if (!amapKey) {
    return jsonResponse({ ok: false, error: "未配置高德 Key，可直接下方手动填写店名添加" }, 400);
  }

  const office = OFFICES[area];
  const locStr = `${office.center[0]},${office.center[1]}`;
  try {
    const qs1 = new URLSearchParams({
      key: amapKey,
      location: locStr,
      radius: "5000",
      keywords: q,
      types: "050000",
      sortrule: "distance",
      offset: "8",
      page: "1",
      extensions: "all",
    });
    const r1 = await fetch(`https://restapi.amap.com/v3/place/around?${qs1}`);
    const d1 = await r1.json();
    let pois = Array.isArray(d1.pois) ? d1.pois : [];

    if (pois.length < 3) {
      const qs2 = new URLSearchParams({
        key: amapKey,
        keywords: q,
        city: office.city,
        citylimit: "true",
        types: "050000",
        offset: "6",
        page: "1",
        extensions: "all",
      });
      const r2 = await fetch(`https://restapi.amap.com/v3/place/text?${qs2}`);
      const d2 = await r2.json();
      const extra = Array.isArray(d2.pois) ? d2.pois : [];
      const seenIds = new Set(pois.map((p) => p.id));
      for (const ep of extra) {
        if (ep?.id && !seenIds.has(ep.id)) {
          seenIds.add(ep.id);
          pois.push(ep);
        }
      }
    }

    const items = [];
    const seenNames = new Set();
    for (const p of pois) {
      if (!p?.name || !p.location) continue;
      const name = cleanDisplayName(p.name);
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      const [lngS, latS] = String(p.location).split(",");
      const lng = Math.round(Number(lngS) * 1e6) / 1e6;
      const lat = Math.round(Number(latS) * 1e6) / 1e6;
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;

      const dist = String(p.distance || "").match(/^\d+$/)
        ? Number(p.distance)
        : haversineMeters(office.center, [lng, lat]);
      const rawCost = p.biz_ext?.cost;
      const costNum = Number(rawCost);
      const cost = Number.isFinite(costNum) && costNum > 0 ? Math.round(costNum) : null;
      const addr = Array.isArray(p.address) ? p.address.join("") : String(p.address || "");
      const cls = classifyShopPoi(name, String(p.type || ""), cost);

      items.push({
        n: name,
        address: addr,
        d: dist,
        a: cost,
        c: cls.c,
        s: cls.s,
        t: cls.t,
        l: [lng, lat],
      });
      if (items.length >= 6) break;
    }
    return jsonResponse({ ok: true, items });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || "高德搜索失败" }, 502);
  }
}

async function handleCreateShop(request, env, context) {
  let body = {};
  try {
    body = await request.json();
  } catch {}

  const area = OFFICES[body.area] ? body.area : "hz";
  const name = cleanDisplayName(body.name || "").slice(0, 60);
  if (name.length < 2) {
    return jsonResponse({ ok: false, error: "请填写有效的门店名称（至少 2 个字）" }, 400);
  }

  const category = VALID_CATEGORIES.has(body.category) ? body.category : "中餐地方菜";
  const rawScenes = Array.isArray(body.scenes) ? body.scenes : ["堂食"];
  const scenes = rawScenes.filter((s) => ["堂食", "外卖", "轻食"].includes(s));
  if (!scenes.length) scenes.push("堂食");

  const distVal = body.dist != null && body.dist !== "" && Number.isFinite(Number(body.dist))
    ? Math.max(0, Math.min(30000, Math.round(Number(body.dist))))
    : null;
  const costVal = body.cost != null && body.cost !== "" && Number.isFinite(Number(body.cost)) && Number(body.cost) > 0
    ? Math.max(1, Math.min(5000, Math.round(Number(body.cost))))
    : null;
  const rawTags = Array.isArray(body.tags) ? body.tags : [];
  const tags = rawTags.map((t) => String(t || "").trim()).filter(Boolean).slice(0, 5);
  const loc =
    Array.isArray(body.location) &&
    body.location.length === 2 &&
    Number.isFinite(Number(body.location[0])) &&
    Number.isFinite(Number(body.location[1]))
      ? [Math.round(Number(body.location[0]) * 1e6) / 1e6, Math.round(Number(body.location[1]) * 1e6) / 1e6]
      : null;

  const shopObj = {
    n: name,
    d: distVal,
    a: costVal,
    c: [category],
    s: scenes,
    t: tags,
    ...(loc ? { l: loc } : {}),
  };

  const cfg = getConfig(env);
  if (!isCloudConfigured(cfg) || !cfg.shopsTableId) {
    return jsonResponse({ ok: true, localOnly: true, shop: shopObj });
  }

  try {
    const tenantToken = await getTenantAccessToken(cfg);
    const existingRows = await listAllBitableRecords(
      cfg.bitableAppToken,
      cfg.shopsTableId,
      tenantToken,
      cfg.feishuBase
    );
    const targetNorm = normShopKey(name);
    for (const r of existingRows) {
      const f = r.fields || {};
      const rArea = asText(f["工区"]).trim().toLowerCase();
      const rName = asText(f["店名"]).trim();
      if (rArea === area && normShopKey(rName) === targetNorm) {
        return jsonResponse({
          ok: true,
          existed: true,
          message: `「${rName}」已经在当前工区店铺库里啦`,
          shop: {
            n: rName,
            d: f["距离米"] != null && f["距离米"] !== "" ? Number(f["距离米"]) : distVal,
            a: f["人均"] != null && f["人均"] !== "" ? Number(f["人均"]) : costVal,
            c: [asText(f["品类"]).trim() || category],
            s: scenes,
            t: tags,
            ...(loc ? { l: loc } : {}),
          },
        });
      }
    }

    // 注意：多维表格『店铺库』的 距离米 与 人均 字段均为文本类型，统一传字符串确保 100% 写入成功
    const fields = {
      工区: area,
      店名: name,
      品类: category,
      场景: scenes.join("、"),
      标签: tags.join("、"),
    };
    if (distVal != null) fields["距离米"] = String(distVal);
    if (costVal != null) fields["人均"] = String(costVal);

    const createUrl = `${cfg.feishuBase}/open-apis/bitable/v1/apps/${encodeURIComponent(
      cfg.bitableAppToken
    )}/tables/${encodeURIComponent(cfg.shopsTableId)}/records`;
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
      throw new Error(`写入多维表格店铺库失败: ${createData.msg || JSON.stringify(createData)}`);
    }

    const origin = new URL(request.url).origin;
    const p = purgeReviewsEdgeCache(origin);
    if (context && typeof context.waitUntil === "function") context.waitUntil(p);

    return jsonResponse({
      ok: true,
      existed: false,
      recordId: createData.data?.record?.record_id || "",
      shop: shopObj,
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || "添加新店失败" }, 500);
  }
}

export async function handleShopsRequest(request, env = {}, context = null) {
  const url = new URL(request.url);
  if (request.method === "GET") {
    const action = url.searchParams.get("action") || "search";
    if (action === "weather") return handleWeather(url, env, context);
    return handlePoiSearch(url, env);
  }
  if (request.method === "POST") {
    return handleCreateShop(request, env, context);
  }
  return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
}
