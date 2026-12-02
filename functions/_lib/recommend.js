// 多人聚餐公平选点引擎（融合自 shaozhengmao/where-to-eat，MIT License）
// 针对 VAST 点评扩展：支持杭/沪/深/京/穗五城、服务端默认 Key + 用户自定义 Key、步行/骑行/地铁公交/驾车四模式、QPS 限流保护与人均消费解析。

const MAX_PARTICIPANTS = 6;
const MAX_CANDIDATES = 3;
const RESTAURANTS_PER_SEED = 5;
const MAX_RESTAURANT_CANDIDATES = 6;
const SUPPORTED_CITIES = new Set(["杭州", "上海", "深圳", "北京", "广州"]);
const SUPPORTED_MODES = new Set(["transit", "driving", "bicycle", "walking"]);
const CITY_ADCODE_PREFIX = {
  杭州: "3301",
  上海: "31",
  深圳: "4403",
  北京: "11",
  广州: "4401",
};
const STRATEGIES = new Set(["max", "spread", "average"]);

export async function handleRecommendation(request, env = {}) {
  let payload;
  try {
    if (Number(request.headers.get("content-length") || 0) > 25_000) {
      throw new Error("请求内容过大");
    }
    payload = await request.json();
    validatePayload(payload);
  } catch (error) {
    return json({ ok: false, error: "INVALID_REQUEST", message: error.message }, 400);
  }

  const userKey = typeof payload.amapKey === "string" ? payload.amapKey.trim() : "";
  const serverKey = typeof env.AMAP_API_KEY === "string" ? env.AMAP_API_KEY.trim() : "";
  const amapKey = userKey || serverKey;
  if (!amapKey) {
    return json(
      {
        ok: false,
        error: "AMAP_KEY_REQUIRED",
        message: "请展开下方「高德 Key 配置」填入高德 Web 服务 Key，或在部署环境变量中配置 AMAP_API_KEY。",
      },
      400
    );
  }

  try {
    const geocoded = await geocodeParticipants(payload, amapKey);
    const result = await buildRecommendation(payload, amapKey, geocoded);
    return json({ ok: true, ...result });
  } catch (error) {
    const status =
      error.code === "INVALID_LOCATION" || error.code === "ROUTE_UNAVAILABLE"
        ? 400
        : error.code === "AMAP_QUOTA_EXCEEDED"
        ? 429
        : 502;
    return json(
      { ok: false, error: error.code || "AMAP_REQUEST_FAILED", message: error.message || "路线计算失败，请稍后重试" },
      status
    );
  }
}

function validatePayload(payload) {
  if (!payload || typeof payload !== "object") throw new Error("请求参数格式错误");
  if (!SUPPORTED_CITIES.has(payload.city)) {
    throw new Error("当前支持城市：杭州、上海、深圳、北京、广州");
  }
  if (
    !Array.isArray(payload.participants) ||
    payload.participants.length < 2 ||
    payload.participants.length > MAX_PARTICIPANTS
  ) {
    throw new Error(`请填写 2–${MAX_PARTICIPANTS} 位参与者的出发地`);
  }
  if (!payload.participants.every((p) => p && typeof p.location === "string" && p.location.trim())) {
    throw new Error("每位参与者都需要填写出发地（如地铁站、大厦或小区）");
  }
  if (
    !Array.isArray(payload.modes) ||
    !payload.modes.length ||
    !payload.modes.every((m) => SUPPORTED_MODES.has(m))
  ) {
    throw new Error("请至少选择一种出行方式");
  }
  if (payload.strategy !== undefined && !STRATEGIES.has(payload.strategy)) {
    throw new Error("公平策略参数不合法");
  }
}

async function geocodeParticipants(payload, key) {
  return mapWithConcurrency(payload.participants, 2, async (person, idx) => ({
    name: String(person.name || `同事${idx + 1}`).trim() || `同事${idx + 1}`,
    location: person.location.trim(),
    point: await amapGeo(key, person.location.trim(), payload.city),
  }));
}

async function buildRecommendation(payload, key, geocoded) {
  const points = geocoded.map((person) => person.point);
  const seeds = dedupSeeds(makeCandidateSeeds(points, centroid(points))).slice(0, MAX_CANDIDATES);
  const food = String(payload.food || "").trim() || "美食";
  const restaurantCandidates = await findCandidateRestaurants(key, food, seeds);
  if (!restaurantCandidates.length) {
    throw codedError(
      "ROUTE_UNAVAILABLE",
      `在折中区域周边未找到「${food}」相关餐厅，建议换个品类关键词再试。`
    );
  }

  const candidates = await mapWithConcurrency(restaurantCandidates, 1, async (candidate) => {
    const routeResults = await mapWithConcurrency(geocoded, 2, (person) =>
      getRoutes(key, person.point, candidate.point, payload.city, payload.modes)
    );
    const routes = routeResults.map((r) => r.routes);
    const score = scoreCandidate(routes, payload.modes, geocoded.length, payload.strategy || "max");
    return {
      ...candidate,
      routes,
      score,
      routeErrors: routeResults.flatMap((r) => r.errors || []),
    };
  });

  const viable = candidates.filter((c) => c.score);
  if (!viable.length) {
    const upstreamError = candidates.flatMap((c) => c.routeErrors || []).find(Boolean);
    if (upstreamError) throw upstreamError;
    throw codedError(
      "ROUTE_UNAVAILABLE",
      "所选出行方式无法为所有参与者规划完整路线（例如步行/骑行距离过远），请勾选「地铁公交」或「驾车」重试。"
    );
  }

  viable.sort((a, b) => compareScore(a.score, b.score));
  const finalists = viable.slice(0, MAX_CANDIDATES);
  const selected = finalists[0];

  return {
    source: "amap",
    city: payload.city,
    food,
    meetingTime: payload.meetingTime || "",
    meetingPoint: selected.restaurant.name || "推荐餐厅",
    subtitle: `${payload.participants.length} 人 · ${food}${
      payload.meetingTime ? ` · ${payload.meetingTime} 到店` : ""
    }`,
    coordinates: selected.point,
    resolvedParticipants: geocoded.map((person) => ({
      name: person.name,
      input: person.location,
      resolved: person.point.label,
      lng: person.point.lng,
      lat: person.point.lat,
    })),
    recommendedMode: modeLabel(selected.score.mode),
    recommendedModeKey: selected.score.mode,
    strategy: payload.strategy || "max",
    plans: summarizeRoutes(selected.routes, payload.modes),
    candidates: finalists.map((candidate, index) => ({
      name: candidate.restaurant.name || `候选餐厅 ${index + 1}`,
      detail: candidate.restaurant.detail,
      address: candidate.restaurant.address || "",
      score: candidate.restaurant.score,
      cost: candidate.restaurant.cost,
      location: candidate.restaurant.location,
      recommendedMode: modeLabel(candidate.score.mode),
      recommendedModeKey: candidate.score.mode,
      spread: candidate.score.spread,
      max: candidate.score.max,
      avg: candidate.score.avg,
      variance: candidate.score.variance,
      selected: candidate === selected,
      amapUrl: amapPoiUrl(candidate.restaurant),
      routes: candidate.routes.map((route, personIndex) => ({
        name: geocoded[personIndex].name,
        modes: Object.fromEntries(
          Object.entries(route).map(([mode, value]) => [
            mode,
            value && {
              minutes: value.minutes,
              detail: value.detail,
              departure: suggestedDeparture(payload.meetingTime, value.minutes),
            },
          ])
        ),
      })),
    })),
  };
}

async function amapGeo(key, address, city) {
  const explicitPlaceType = /地铁|公交|站|小区|社区|大厦|园区|中心|研究院|商场|广场|银泰|万象|街道|路|号/.test(address);
  const stationQueries = explicitPlaceType ? [] : [`${address}地铁站`, `${address}公交站`];
  let geocode;
  for (const query of stationQueries) {
    const data = await amap("https://restapi.amap.com/v3/geocode/geo", key, { address: query, city });
    const candidate = data.geocodes?.[0];
    if (isTransitStop(candidate)) {
      geocode = candidate;
      break;
    }
  }
  if (!geocode) {
    const data = await amap("https://restapi.amap.com/v3/geocode/geo", key, { address, city });
    geocode = data.geocodes?.[0];
  }
  // 兜底：若地理编码未识别简称地标，用 POI 关键词搜索
  if (!geocode?.location) {
    const poiData = await amap("https://restapi.amap.com/v3/place/text", key, {
      keywords: address,
      city,
      citylimit: "true",
      offset: 1,
      page: 1,
    }).catch(() => null);
    const poi = poiData?.pois?.[0];
    if (poi?.location) {
      const [lng, lat] = poi.location.split(",").map(Number);
      return { lng, lat, label: `${poi.name}${poi.address ? "（" + poi.address + "）" : ""}` };
    }
  }
  const location = geocode?.location;
  if (!location) {
    throw codedError("INVALID_LOCATION", `无法定位「${address}」，请填写${city}内的具体地铁站、写字楼或商圈。`);
  }
  const adcode = String(geocode.adcode || "");
  if (adcode && !adcode.startsWith(CITY_ADCODE_PREFIX[city])) {
    throw codedError("INVALID_LOCATION", `「${address}」不在${city}范围内，请核对城市或出发地名称。`);
  }
  const [lng, lat] = location.split(",").map(Number);
  return { lng, lat, label: geocode.formatted_address || geocode.address || address };
}

function isTransitStop(geocode) {
  return Boolean(geocode?.location) && String(geocode.level || "").includes("公交地铁站点");
}

async function getRoutes(key, origin, destination, city, modes) {
  const results = {};
  const errors = [];
  const origStr = `${origin.lng},${origin.lat}`;
  const destStr = `${destination.lng},${destination.lat}`;

  if (modes.includes("transit")) {
    const r = await routeDuration(
      "https://restapi.amap.com/v3/direction/transit/integrated",
      key,
      { origin: origStr, destination: destStr, city, cityd: city, strategy: 0 },
      (data) => {
        const tr = data.route?.transits?.[0];
        if (tr) return { duration: tr.duration, detail: transitLines(data) };
        // 两点极近（同商圈/步行可达）时高德公交可能返回空 transits 但给 distance
        const distM = Number(data.route?.distance || 0);
        if (distM > 0 && distM <= 1200) {
          return { duration: Math.max(120, Math.round(distM / 1.25)), detail: `距离很近 · 直接步行 ${formatDistance(distM)}` };
        }
        return null;
      }
    );
    results.transit = r.value;
    if (r.error) errors.push(r.error);
  }

  if (modes.includes("driving")) {
    const r = await routeDuration(
      "https://restapi.amap.com/v3/direction/driving",
      key,
      { origin: origStr, destination: destStr, strategy: 0 },
      (data) => ({
        duration: data.route?.paths?.[0]?.duration,
        detail: drivingSummary(data),
      })
    );
    results.driving = r.value;
    if (r.error) errors.push(r.error);
  }

  if (modes.includes("bicycle")) {
    const r = await routeDuration(
      "https://restapi.amap.com/v5/direction/bicycling",
      key,
      { origin: origStr, destination: destStr, show_fields: "cost" },
      (data) => {
        const path = data.route?.paths?.[0];
        const dur = path?.cost?.duration ?? path?.duration ?? (path?.distance ? Math.round(Number(path.distance) / 4.0) : 0);
        return { duration: dur, detail: bicycleSummary(data) };
      }
    );
    results.bicycle = r.value;
    if (r.error) errors.push(r.error);
  }

  if (modes.includes("walking")) {
    const r = await routeDuration(
      "https://restapi.amap.com/v3/direction/walking",
      key,
      { origin: origStr, destination: destStr },
      (data) => {
        const path = data.route?.paths?.[0];
        return {
          duration: path?.duration,
          detail: `步行 · ${formatDistance(Number(path?.distance || 0))}`,
        };
      }
    );
    results.walking = r.value;
    if (r.error) errors.push(r.error);
  }

  return { routes: results, errors };
}

async function routeDuration(endpoint, key, params, readDuration) {
  try {
    const data = await amap(endpoint, key, params);
    const route = readDuration(data);
    const minutes = Number(route?.duration || 0) / 60;
    return {
      value: Number.isFinite(minutes) && minutes > 0 ? { minutes, detail: route.detail } : null,
    };
  } catch (error) {
    return { value: null, error };
  }
}

async function findCandidateRestaurants(key, food, seeds) {
  const isGeneric = !food || food === "不限" || food === "美食" || food === "餐厅";
  const rawLists = await mapWithConcurrency(seeds, 2, async (seed) => {
    const data = await amap("https://restapi.amap.com/v3/place/around", key, {
      keywords: isGeneric ? "" : food,
      types: isGeneric ? "050000" : "",
      location: `${seed.lng},${seed.lat}`,
      radius: 3000,
      offset: 12,
      page: 1,
      extensions: "all",
    });
    return (data.pois || [])
      .filter((poi) => poi?.id && poi.location && String(poi.type || "").includes("餐饮") && !/停车场|取餐柜|外卖柜|饮品|奶茶|咖啡/.test(`${poi.name} ${poi.type}`))
      .sort((a, b) => restaurantRank(b, seed) - restaurantRank(a, seed))
      .slice(0, RESTAURANTS_PER_SEED);
  });

  const seenNames = new Set();
  const uniquePois = [];
  for (const poi of rawLists.flat()) {
    const baseName = String(poi.name || "").replace(/\(.*?\)|（.*?）/g, "").trim();
    if (!baseName || seenNames.has(baseName) || seenNames.has(poi.id)) continue;
    seenNames.add(baseName);
    seenNames.add(poi.id);
    uniquePois.push(poi);
    if (uniquePois.length >= MAX_RESTAURANT_CANDIDATES) break;
  }

  return uniquePois.map((poi) => {
    const point = parsePoint(poi.location);
    return { point, restaurant: normalizeRestaurant(poi, food, point) };
  });
}

let lastCallAt = 0;
async function throttleQps() {
  const now = Date.now();
  const wait = Math.max(0, lastCallAt + 115 - now);
  lastCallAt = now + wait;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function amap(endpoint, key, params) {
  const cleanParams = { key };
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") cleanParams[k] = String(v);
  }
  const query = new URLSearchParams(cleanParams);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await throttleQps();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    let response;
    try {
      response = await fetch(`${endpoint}?${query}`, { signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw new Error(`高德接口 HTTP ${response.status}`);
    const data = await response.json();
    if (data.status === "1") return data;
    if ((data.infocode === "10021" || data.infocode === "10019") && attempt < 3) {
      await new Promise((r) => setTimeout(r, 380 * (attempt + 1)));
      continue;
    }
    const code = data.infocode === "10021" ? "AMAP_QUOTA_EXCEEDED" : "AMAP_REQUEST_FAILED";
    throw codedError(
      code,
      data.infocode === "10021"
        ? "高德接口并发调用较密集，请稍等 3 秒再点一次。"
        : `${data.info || "高德接口请求被拒绝"}（状态码 ${data.infocode || "未知"}）`
    );
  }
  throw codedError("AMAP_REQUEST_FAILED", "高德请求重试超时，请稍后再试。");
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function centroid(points) {
  return {
    lng: points.reduce((s, p) => s + p.lng, 0) / points.length,
    lat: points.reduce((s, p) => s + p.lat, 0) / points.length,
  };
}

function makeCandidateSeeds(points, center) {
  const midpoint = (a, b) => ({ lng: (a.lng + b.lng) / 2, lat: (a.lat + b.lat) / 2 });
  if (points.length === 2) return [center];
  return [center, midpoint(points[0], points[1]), midpoint(points[points.length - 1], points[0])];
}

function dedupSeeds(seeds) {
  const out = [];
  for (const s of seeds) {
    if (!out.some((o) => distanceKm(o, `${s.lng},${s.lat}`) < 0.65)) {
      out.push(s);
    }
  }
  return out;
}

function scoreCandidate(routes, modes, participantCount, strategy) {
  const scores = modes
    .map((mode) => {
      const values = routes.map((route) => route[mode]?.minutes);
      if (values.length !== participantCount || values.some((v) => !Number.isFinite(v))) return null;
      const avg = values.reduce((s, v) => s + v, 0) / values.length;
      const variance = values.reduce((s, v) => s + (v - avg) ** 2, 0) / values.length;
      const max = Math.max(...values);
      const spread = max - Math.min(...values);
      const metrics = { mode, max, avg, variance, spread };
      if (strategy === "max") return { ...metrics, primary: max, secondary: spread, tertiary: avg };
      if (strategy === "average") return { ...metrics, primary: avg, secondary: spread, tertiary: max };
      return { ...metrics, primary: spread, secondary: max, tertiary: avg };
    })
    .filter(Boolean);
  return scores.sort(compareScore)[0] || null;
}

function compareScore(a, b) {
  return a.primary - b.primary || a.secondary - b.secondary || a.tertiary - b.tertiary;
}

function summarizeRoutes(routes, modes) {
  return modes
    .map((mode) => {
      const values = routes.map((r) => r[mode]?.minutes);
      if (values.some((v) => !Number.isFinite(v))) return null;
      const avg = values.reduce((s, v) => s + v, 0) / values.length;
      const variance = values.reduce((s, v) => s + (v - avg) ** 2, 0) / values.length;
      return {
        mode: modeLabel(mode),
        modeKey: mode,
        avg,
        variance,
        max: Math.max(...values),
        spread: Math.max(...values) - Math.min(...values),
      };
    })
    .filter(Boolean);
}

function distanceKm(origin, location) {
  if (typeof location !== "string") return Infinity;
  const [lng, lat] = location.split(",").map(Number);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return Infinity;
  const rad = (v) => (v * Math.PI) / 180;
  const dLat = rad(lat - origin.lat);
  const dLng = rad(lng - origin.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(origin.lat)) * Math.cos(rad(lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function numericRating(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function modeLabel(mode) {
  if (mode === "transit") return "地铁公交";
  if (mode === "driving") return "驾车/打车";
  if (mode === "walking") return "步行";
  return "骑行";
}

function parsePoint(location) {
  const [lng, lat] = String(location).split(",").map(Number);
  return { lng, lat };
}

function transitLines(data) {
  const segments = data.route?.transits?.[0]?.segments || [];
  const rides = segments
    .flatMap((segment, segmentIndex) =>
      (segment.bus?.buslines || []).map((line) => ({ line, segmentIndex }))
    )
    .filter(({ line }) => line.departure_stop?.name && line.arrival_stop?.name);
  if (!rides.length) {
    const walkM = Number(data.route?.transits?.[0]?.walking_distance || data.route?.distance || 0);
    return walkM > 0 ? `步行 ${formatDistance(walkM)} 直达` : "地铁公交 · 点击高德查看详情";
  }
  const parts = rides.map(({ line }, index) =>
    `${index ? `在${stopName(line.departure_stop.name)}换乘` : `${stopName(line.departure_stop.name)}乘`}${shortLineName(
      line.name
    )}至${stopName(line.arrival_stop.name)}`
  );
  const lastRideSegment = rides[rides.length - 1].segmentIndex;
  const finalWalk = segments
    .slice(lastRideSegment + 1)
    .map((seg) => Number(seg.walking?.distance || 0))
    .reduce((tot, d) => tot + d, 0);
  const walkingSuffix = finalWalk >= 80 ? `，出站步行${formatDistance(finalWalk)}` : "";
  return `${parts.join("，")}${walkingSuffix}`;
}

function shortLineName(name) {
  return String(name || "公交").replace(/\([^)]*\)|（[^）]*）/g, "");
}
function stopName(name) {
  const base = String(name || "").replace(/\(地铁站\)|\(公交站\)|（地铁站）|（公交站）/g, "");
  return base.endsWith("站") ? base : base + "站";
}
function formatDistance(meters) {
  return meters >= 1000 ? `${Math.round(meters / 100) / 10}km` : `${Math.round(meters)}m`;
}
function drivingSummary(data) {
  const path = data.route?.paths?.[0];
  const distKm = Math.round(Number(path?.distance || 0) / 100) / 10;
  const roads = (path?.steps || []).map((s) => (typeof s.road === "string" ? s.road : "")).filter(Boolean);
  const uniq = [...new Set(roads)].slice(0, 3);
  return uniq.length ? `打车/驾车 ${distKm}km · 经${uniq.join("→")}` : `打车/驾车 · ${distKm}km`;
}
function bicycleSummary(data) {
  const path = data.route?.paths?.[0];
  return `骑行 · ${Math.round(Number(path?.distance || 0) / 100) / 10}km`;
}
function restaurantRank(poi, seed) {
  const rating = numericRating(poi.biz_ext?.rating || poi.business?.rating || poi.rating);
  const distance = distanceKm(seed, poi.location);
  return (rating || 4.0) * 10 - distance * 1.5;
}
function normalizeRestaurant(poi, food, point) {
  const rawScore = poi.biz_ext?.rating || poi.business?.rating || poi.rating;
  const score = numericRating(rawScore) ? numericRating(rawScore).toFixed(1) : null;
  const rawCost = poi.biz_ext?.cost || poi.business?.cost || poi.cost;
  const costNum = Number(rawCost);
  const cost = Number.isFinite(costNum) && costNum > 0 ? Math.round(costNum) : null;
  const rawType = String(poi.type || food).split(";").pop() || food;
  const addr = typeof poi.address === "string" ? poi.address : "附近";
  const parts = [rawType];
  if (cost) parts.push(`¥${cost}/人`);
  if (score) parts.push(`高德 ${score}分`);
  if (addr) parts.push(addr);
  return {
    name: poi.name,
    detail: parts.join(" · "),
    score,
    cost,
    address: addr,
    location: poi.location,
    distance: distanceKm(point, poi.location),
  };
}
function amapPoiUrl(restaurant) {
  return `https://uri.amap.com/marker?position=${encodeURIComponent(
    restaurant.location
  )}&name=${encodeURIComponent(restaurant.name || "推荐餐厅")}&callnative=1`;
}
function suggestedDeparture(meetingTime, duration) {
  if (!/^\d{2}:\d{2}$/.test(meetingTime || "")) return null;
  const [hours, minutes] = meetingTime.split(":").map(Number);
  const total = (hours * 60 + minutes - Math.ceil(duration) - 5 + 24 * 60) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}
