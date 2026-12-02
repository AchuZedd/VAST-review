#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
VAST 点评 · 四工区（杭州 / 上海 / 深圳 / 北京）周边餐饮 POI 抓取与 H5 自动注入脚本
用法：
  # 抓取单个工区并自动更新 HTML
  python3 fetch_poi.py --key "高德Web服务Key" --area hz
  # 一次抓取多个工区
  python3 fetch_poi.py --key "高德Web服务Key" --area sh,sz
  # 从本地已有 JSON 重新清洗分类并写入 HTML（无需联网）
  python3 fetch_poi.py --area hz --from-json shops-poi-hz.json
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

BASE_URL = "https://restapi.amap.com/v3"

OFFICE_PRESETS = {
    "hz": {
        "var": "SHOPS_HZ",
        "label": "杭州 · 联慧科创",
        "city": "杭州",
        "address": "浙江省杭州市滨江区西兴街道联慧街88号 联慧科创中心",
        "out": "shops-poi-hz.json",
    },
    "sh": {
        "var": "SHOPS_SH",
        "label": "上海 · 静安中心",
        "city": "上海",
        "address": "上海市静安区山西北路259弄 鄂尔多斯静安中心",
        "out": "shops-poi-sh.json",
    },
    "sz": {
        "var": "SHOPS_SZ",
        "label": "深圳 · 清华研究院",
        "city": "深圳",
        "address": "深圳市南山区高新南九道39号 深圳清华大学研究院新大楼",
        "out": "shops-poi-sz.json",
    },
    "bj": {
        "var": "SHOPS_BJ",
        "label": "北京 · 清华同方",
        "city": "北京",
        "address": "北京市海淀区五道口王庄路1号 清华同方科技广场",
        "out": "shops-poi-bj.json",
    },
}

# 过滤非正餐/非堂食外卖门店的干扰 POI（奶茶咖啡饮品甜品、取餐柜、棋牌室、塔罗、餐饮管理公司等）
EXCLUDE_KEYWORDS = [
    "取餐点", "取餐柜", "外卖柜", "外卖架", "棋牌", "塔罗", "玄占", "餐饮管理", "有限公司",
    "专卖店", "茅粉", "茶空间", "茶院", "茶吧", "茶局", "茶愈", "大益茶", "老年食堂", "集团食堂",
    "私人影院", "网咖", "台球", "办公室", "觅光", "美妍", "Market", "TOWER2", "THE BVLGARI BAR",
]
EXCLUDE_TYPES = ["公司企业", "茶艺馆", "咖啡厅", "冷饮店", "糕饼店", "甜品店"]


def is_excluded_poi(name: str, poi_type: str) -> bool:
    if any(t in poi_type for t in EXCLUDE_TYPES):
        return True
    if any(kw in name for kw in EXCLUDE_KEYWORDS):
        return True
    cat, _, _ = classify_shop(name, poi_type, None)
    if cat[0] in ("饮品", "烘焙甜品"):
        return True
    return False


def get_json(url: str) -> dict:
    time.sleep(0.32)  # 控制请求频率，避免触发 QPS 限制
    req = urllib.request.Request(url, headers={"User-Agent": "vast-dianping-poi-fetcher/2.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if str(data.get("status")) != "1":
        raise RuntimeError(f"高德 API 返回错误: {data.get('info')} (infocode={data.get('infocode')})")
    return data


CANONICAL_BRAND_PATTERNS = [
    ("瑞幸咖啡", r"瑞幸|luckin"),
    ("星巴克", r"星巴克|starbucks"),
    ("库迪咖啡", r"库迪|cotti"),
    ("manner", r"manner"),
    ("蜜雪冰城", r"蜜雪冰城"),
    ("喜茶", r"喜茶|heytea"),
    ("奈雪的茶", r"奈雪"),
    ("霸王茶姬", r"霸王茶姬|chagee"),
    ("茶百道", r"茶百道"),
    ("古茗", r"古茗"),
    ("一点点", r"一点点|1点点"),
    ("coco都可", r"coco都可"),
    ("赛百味", r"赛百味|subway"),
    ("wagas", r"wagas|沃歌斯"),
    ("kpro", r"kpro|肯律"),
    ("foodbowl超级碗", r"foodbowl|超级碗"),
    ("肯德基", r"肯德基|kfc"),
    ("麦当劳", r"麦当劳"),
    ("汉堡王", r"汉堡王"),
    ("必胜客", r"必胜客"),
    ("达美乐", r"达美乐"),
    ("萨莉亚", r"萨莉亚"),
    ("老乡鸡", r"老乡鸡"),
    ("老娘舅", r"老娘舅"),
    ("大米先生", r"大米先生"),
    ("永和大王", r"永和大王"),
    ("真功夫", r"真功夫"),
    ("和府捞面", r"和府捞面"),
    ("陈香贵", r"陈香贵"),
    ("袁记云饺", r"袁记云饺"),
    ("小杨生煎", r"小杨生煎"),
    ("杨国福", r"杨国福"),
    ("张亮麻辣烫", r"张亮麻辣烫"),
    ("刘文祥", r"刘文祥"),
    ("夸父炸串", r"夸父炸串"),
    ("海底捞", r"海底捞"),
    ("呷哺呷哺", r"呷哺呷哺"),
    ("沙县小吃", r"沙县小吃"),
    ("巴比馒头", r"巴比馒头"),
    ("早阳肉包", r"早阳肉包"),
    ("三津汤包", r"三津汤包"),
    ("周黑鸭", r"周黑鸭"),
    ("西北楼", r"西北楼"),
    ("金百味", r"金百味"),
    ("丰和智慧食堂", r"丰和智慧食堂"),
    ("研饕荟", r"研饕荟"),
    ("老开封", r"老开封"),
]


def normalize_dedup_key(name: str) -> str:
    no_paren = re.sub(r"\(.*?\)|（.*?）", "", name).strip()
    compact = re.sub(r"[·•\-\s_\xa0]+", "", no_paren)
    low = (name + " " + compact).lower()
    for canon, pat in CANONICAL_BRAND_PATTERNS:
        if re.search(pat, low):
            return "brand:" + canon
    return compact.lower()


def clean_display_name(name: str) -> str:
    """修复个别高德 POI 缺失右括号的情况"""
    if "(" in name and ")" not in name:
        return name + ")"
    if "（" in name and "）" not in name:
        return name + "）"
    return name


def classify_shop(name: str, poi_type: str, cost: int | None) -> tuple[list[str], list[str], list[str]]:
    """根据店名与高德分类映射 VAST 点评所需的 c(品类), s(场景), t(标签)"""
    hay = f"{name} {poi_type}"

    # 1. 品类 c
    if any(k in hay for k in [
        "咖啡", "COFFEE", "Coffee", "coffee", "茶饮", "冷饮", "奶茶", "星巴克", "瑞幸",
        "库迪", "Manner", "MANNER", "M Stand", "Seesaw", "Peet", "喜茶", "奈雪", "霸王茶姬",
        "古茗", "茶百道", "一点点", "1点点", "益禾堂", "茶集", "仙笙", "柠檬", "蜜雪冰城",
        "琉璃鲸", "果蔬茶", "调茶", "沪上阿姨", "大堂吧",
    ]):
        cat = "饮品"
    elif any(k in hay for k in [
        "轻食", "轻餐", "沙拉", "蔬食", "素食", "Guac", "遇食季", "Wagas", "WAGAS", "沃歌斯", "gaga",
        "Baker", "三明治", "Wandwich", "赛百味", "Subway", "SUBWAY", "Poke", "波奇", "减脂",
        "健康餐", "健康碗", "Freshbowl", "FOODBOWL", "超级碗", "能量碗", "KPRO", "肯律", "JOYMEAL", "新元素",
    ]):
        cat = "轻食"
    elif any(k in hay for k in ["火锅", "涮", "海底捞", "黄牛馆", "牛肉店", "潮汕牛肉", "羊蝎子", "鱼头锅", "蛙锅", "椰子鸡", "猪肚鸡"]):
        cat = "火锅"
    elif any(k in hay for k in ["烧烤", "烤肉", "铁板烧", "烤串", "炭火", "木屋烧烤", "丰茂"]) and "拌饭" not in hay:
        cat = "烧烤"
    elif any(k in hay for k in ["日本料理", "日料", "寿司", "刺身", "鮨", "丼", "寿喜烧", "居酒屋", "面屋", "豚骨", "天妇罗", "鳗鱼", "鸟剑", "烧鸟"]):
        cat = "日料"
    elif any(k in hay for k in ["韩国料理", "韩餐", "韩式", "石锅拌饭", "豆腐煲", "紫菜包饭", "部队锅"]):
        cat = "韩餐"
    elif any(k in hay for k in ["东北菜", "东北特色", "饺子馆"]):
        cat = "东北菜"
    elif any(k in hay for k in [
        "川菜", "湘菜", "川湘", "潇湘", "衢州", "建德菜", "江西", "水煮鱼", "酸菜鱼", "太二",
        "毛血旺", "江湖菜", "重庆鸡公煲", "仔姜", "浏阳蒸菜", "蒸浏记", "湘式", "谷湘情", "费大厨", "农耕记", "蛙来哒",
    ]):
        cat = "川湘"
    elif any(k in hay for k in [
        "粤菜", "港式", "港粤", "茶餐厅", "冰室", "潮汕", "潮州", "潮庭", "猪脚饭", "烧鹅", "烧腊",
        "煲仔饭", "点都德", "蔡澜", "克茗", "敏华", "顺德", "客家",
    ]):
        cat = "粤菜"
    elif any(k in hay for k in [
        "西餐", "外国餐厅", "牛排", "披萨", "比萨", "意面", "萨莉亚", "新加坡", "泰国", "越南", "PHO",
        "东南亚", "墨西哥", "LOKAL", "Bistro", "bistro",
    ]) and "船面" not in hay:
        cat = "西餐东南亚"
    elif any(k in hay for k in [
        "面", "粉", "米线", "螺蛳粉", "馄饨", "云吞", "云饺", "水饺", "饺子", "粉丝", "羊肉汤", "牛肉汤", "胡辣汤", "抄手",
    ]) and "面包" not in hay:
        cat = "粉面"
    elif any(k in hay for k in ["面包", "BREAD", "Bakery", "烘焙", "甜品", "糕饼", "蛋糕", "糕点", "泡芙", "蝴蝶酥", "Gelato", "糖水"]):
        cat = "烘焙甜品"
    elif any(k in hay for k in [
        "快餐", "小吃", "麻辣烫", "沙县", "黄焖鸡", "老乡鸡", "老娘舅", "大米先生", "真功夫", "永和大王", "每厨",
        "自选餐厅", "包子", "肉包", "汤包", "豆腐包", "馒头", "煎包", "生煎", "小杨生煎", "锅贴", "烧麦", "烧饼",
        "千层饼", "馅饼", "煎饼", "蛋饼", "酱香饼", "肉夹馍", "烤冷面", "炸串", "炸鸡", "汉堡", "肯德基", "麦当劳",
        "汉堡王", "赛百味", "周黑鸭", "熟食", "港卤", "卤鹅", "贡鹅", "把子肉", "菜饭", "盖码饭", "格子饭", "抓饭",
        "拌饭", "牛腩饭", "粥铺", "大食堂",
    ]):
        cat = "小吃快餐"
    elif any(k in hay for k in [
        "浙江菜", "杭帮菜", "江南", "江浙", "本帮", "上海菜", "苏菜", "淮扬", "徽菜", "闽", "福建",
        "中餐厅", "餐厅", "饭店", "私厨", "私房", "土菜", "小厨", "小馆", "家常菜", "鱼馆", "海鲜", "酒楼",
        "鲁菜", "山东菜", "安徽料理", "北京菜", "烤鸭",
    ]):
        cat = "中餐地方菜"
    else:
        cat = "其他"

    # 2. 场景 s（堂食 / 外卖 / 轻食）
    if cat == "轻食":
        scenes = ["轻食", "堂食", "外卖"]
    elif cat in ("饮品", "烘焙甜品"):
        if any(k in hay for k in ["星巴克", "Manner", "MANNER", "M Stand", "Seesaw", "咖啡", "COFFEE", "Coffee"]):
            scenes = ["堂食", "外卖"]
        else:
            scenes = ["外卖"]
    elif cat in ("小吃快餐", "粉面"):
        scenes = ["堂食", "外卖"]
    else:
        scenes = ["堂食"]
        if cost is not None and cost <= 45:
            scenes.append("外卖")

    # 3. 标签 t
    tags = []
    if any(k in hay for k in ["川", "湘", "衢州", "建德菜", "江西", "麻辣", "香辣", "螺蛳粉", "酸菜鱼", "水煮", "重庆"]):
        tags.append("辣")
    if any(k in hay for k in ["清真", "兰州", "蘭州", "纯汤牛肉", "青海", "伊清苑", "新疆", "问疆"]):
        tags.append("清真")
    if cat in ("轻食", "粤菜") or any(k in hay for k in ["粥", "蒸", "清淡", "馄饨", "云吞", "云饺", "椰子鸡"]):
        tags.append("清淡")
    if cat in ("粉面", "小吃快餐", "轻食") or (cost is not None and cost <= 42 and cat not in ("火锅", "烧烤")):
        tags.append("适合一人食")
    if cat in ("火锅", "烧烤") or (cost is not None and cost >= 70) or any(k in hay for k in ["酒楼", "家宴", "私房菜", "海鲜", "东北菜", "小酒馆"]):
        tags.append("适合聚餐")

    return [cat], scenes, tags


def update_html_shops_var(html_path: Path, var_name: str, shops_h5: list[dict]) -> None:
    content = html_path.read_text(encoding="utf-8")
    lines = [f"const {var_name} = ["]
    for idx, s in enumerate(shops_h5):
        comma = "," if idx < len(shops_h5) - 1 else ""
        item_json = json.dumps(s, ensure_ascii=False, separators=(",", ":"))
        lines.append(f" {item_json}{comma}")
    lines.append("];")
    new_block = "\n".join(lines)

    pattern = re.compile(rf"const {re.escape(var_name)}\s*=\s*\[.*?\];", re.DOTALL)
    if not pattern.search(content):
        raise RuntimeError(f"在 {html_path} 中未找到 `const {var_name} = [...];` 数据块")

    updated = pattern.sub(lambda _: new_block, content, count=1)
    html_path.write_text(updated, encoding="utf-8")
    index_copy = html_path.parent / "index.html"
    if index_copy.exists() and html_path.name == "vast-dianping-h5.html":
        index_copy.write_text(updated, encoding="utf-8")


def fetch_single_office(key: str, address: str, city: str, radius: int, out_json: Path) -> list[dict]:
    print(f"\n① 解析工区坐标：{address}（城市：{city}）")
    geo_params = urllib.parse.urlencode({"key": key, "address": address, "city": city})
    geo = get_json(f"{BASE_URL}/geocode/geo?{geo_params}")
    geocodes = geo.get("geocodes") or []
    if not geocodes or not geocodes[0].get("location"):
        raise RuntimeError(f"地址解析失败：{address}")

    loc = geocodes[0]["location"]
    print(f"   中心点坐标 (GCJ-02) = {loc}")

    shops_map: dict[str, dict] = {}
    page = 1
    while page <= 40:
        around_params = urllib.parse.urlencode({
            "key": key,
            "location": loc,
            "radius": radius,
            "types": "050100|050200|050300|050400",  # 中餐厅|外国餐厅|快餐厅|休闲餐饮（不含咖啡冷饮甜品茶艺）
            "offset": 25,
            "page": page,
            "extensions": "all",
        })
        res = get_json(f"{BASE_URL}/place/around?{around_params}")
        pois = res.get("pois") or []
        if not pois:
            break

        for p in pois:
            raw_name = str(p.get("name") or "").strip()
            poi_type = str(p.get("type") or "")
            if not raw_name or is_excluded_poi(raw_name, poi_type):
                continue
            name = clean_display_name(raw_name)
            dedup_key = normalize_dedup_key(name)
            if dedup_key in shops_map:
                continue

            biz_ext = p.get("biz_ext") or {}
            raw_cost = biz_ext.get("cost") if isinstance(biz_ext, dict) else None
            cost = None
            if isinstance(raw_cost, (str, int, float)) and str(raw_cost).strip():
                try:
                    val = round(float(raw_cost))
                    if val > 0:
                        cost = val
                except ValueError:
                    pass

            dist = int(p.get("distance")) if str(p.get("distance", "")).isdigit() else None
            address_val = p.get("address")
            if isinstance(address_val, list):
                address_val = "".join(str(x) for x in address_val)
            tel = p.get("tel")
            if isinstance(tel, list):
                tel = ";".join(str(x) for x in tel)

            shops_map[dedup_key] = {
                "name": name,
                "type": poi_type,
                "distance": dist,
                "address": str(address_val or ""),
                "cost": cost,
                "location": str(p.get("location") or ""),
                "tel": str(tel or ""),
            }

        print(f"   第 {page} 页，累计有效去重 {len(shops_map)} 家")
        if len(pois) < 25:
            break
        page += 1

    poi_list = sorted(shops_map.values(), key=lambda x: x["distance"] if x["distance"] is not None else 10**9)
    out_json.write_text(json.dumps(poi_list, ensure_ascii=False, indent=2), encoding="utf-8")

    out_csv = out_json.with_suffix(".csv")
    with out_csv.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=["name", "type", "distance", "address", "cost", "location", "tel"])
        writer.writeheader()
        writer.writerows(poi_list)

    print(f"② 导出完成：共 {len(poi_list)} 家 -> {out_json} / {out_csv}")
    if poi_list:
        print(f"   距离区间：{poi_list[0]['distance']}m ~ {poi_list[-1]['distance']}m")
    return poi_list


def to_h5_shops(poi_list: list[dict]) -> list[dict]:
    shops_h5 = []
    for item in poi_list:
        c, s, t = classify_shop(item["name"], item["type"], item["cost"])
        entry = {
            "n": item["name"],
            "d": item["distance"],
            "a": item["cost"],
            "c": c,
            "s": s,
            "t": t,
        }
        loc_str = str(item.get("location") or "")
        if "," in loc_str:
            try:
                lng_s, lat_s = loc_str.split(",", 1)
                entry["l"] = [round(float(lng_s), 6), round(float(lat_s), 6)]
            except ValueError:
                pass
        shops_h5.append(entry)
    return shops_h5


def main() -> int:
    parser = argparse.ArgumentParser(description="VAST 点评四工区周边餐饮 POI 抓取与 H5 自动更新")
    parser.add_argument("--key", "-k", help="高德开放平台 Web服务 Key")
    parser.add_argument("--area", default="hz", help="工区代码：hz / sh / sz / bj，支持逗号分隔如 sh,sz 或 all")
    parser.add_argument("--from-json", help="直接从本地 JSON 清洗并注入（单工区模式）")
    parser.add_argument("--address", help="自定义中心点地址（覆盖预设）")
    parser.add_argument("--city", help="自定义城市（覆盖预设）")
    parser.add_argument("--radius", type=int, default=800, help="搜索半径（米），默认 800")
    parser.add_argument("--out", help="自定义导出 JSON 路径（单工区模式）")
    parser.add_argument("--html", default="vast-dianping-h5.html", help="要更新的 H5 页面路径")
    parser.add_argument("--no-update-html", action="store_true", help="仅导出 JSON/CSV，不修改 HTML")
    args = parser.parse_args()

    areas = list(OFFICE_PRESETS.keys()) if args.area == "all" else [a.strip() for a in args.area.split(",") if a.strip()]
    for a in areas:
        if a not in OFFICE_PRESETS:
            parser.error(f"未知工区代码 '{a}'，可选值：{', '.join(OFFICE_PRESETS.keys())} 或 all")

    html_path = Path(args.html)

    if args.from_json:
        if len(areas) != 1:
            parser.error("--from-json 仅支持指定单个 --area")
        area_code = areas[0]
        preset = OFFICE_PRESETS[area_code]
        raw_list = json.loads(Path(args.from_json).read_text(encoding="utf-8"))
        poi_list = [
            dict(item, name=clean_display_name(item["name"]))
            for item in raw_list
            if not is_excluded_poi(str(item.get("name") or ""), str(item.get("type") or ""))
        ]
        print(f"① 从 {args.from_json} 读取 {len(raw_list)} 条，保留 {len(poi_list)} 家有效门店")
        if not args.no_update_html and html_path.exists():
            shops_h5 = to_h5_shops(poi_list)
            update_html_shops_var(html_path, preset["var"], shops_h5)
            print(f"③ 已将 {len(shops_h5)} 家门店写入 {html_path} ({preset['var']})")
        return 0

    if not args.key:
        parser.error("联网抓取必须提供 --key")

    for area_code in areas:
        preset = OFFICE_PRESETS[area_code]
        addr = args.address if (args.address and len(areas) == 1) else preset["address"]
        city = args.city if (args.city and len(areas) == 1) else preset["city"]
        out_path = Path(args.out) if (args.out and len(areas) == 1) else Path(preset["out"])
        poi_list = fetch_single_office(args.key, addr, city, args.radius, out_path)
        if not args.no_update_html and html_path.exists():
            shops_h5 = to_h5_shops(poi_list)
            update_html_shops_var(html_path, preset["var"], shops_h5)
            print(f"③ 已自动将 {len(shops_h5)} 家门店写入 {html_path} ({preset['var']})！")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
