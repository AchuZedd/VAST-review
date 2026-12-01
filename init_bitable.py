#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
VAST 点评 · 飞书多维表格一键初始化脚本
自动在空白多维表格中创建「同事评价」表与「店铺库」表，并将四工区门店批量导入，最后输出 Vercel 环境变量配置。

用法：
  python3 init_bitable.py \
    --app-id "cli_xxxxxxxxx" \
    --app-secret "xxxxxxxxxxxxxxxx" \
    --url "https://xxx.feishu.cn/base/BitableAppToken..."
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

FEISHU_BASE = "https://open.feishu.cn"


def api_request(method: str, path: str, token: str | None = None, payload: dict | None = None) -> dict:
    url = f"{FEISHU_BASE}{path}"
    headers = {"Content-Type": "application/json; charset=utf-8"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"飞书 API HTTP {e.code} [{path}]: {err_body}") from None
    if data.get("code") != 0:
        raise RuntimeError(f"飞书 API 调用失败 [{path}]: code={data.get('code')} msg={data.get('msg')} {data}")
    return data


def get_tenant_token(app_id: str, app_secret: str) -> str:
    res = api_request("POST", "/open-apis/auth/v3/tenant_access_token/internal", payload={
        "app_id": app_id,
        "app_secret": app_secret,
    })
    return res["tenant_access_token"]


def resolve_app_token(raw_url: str, tenant_token: str) -> str:
    raw_url = raw_url.strip()
    m_base = re.search(r"/base/([A-Za-z0-9_-]+)", raw_url)
    if m_base:
        return m_base.group(1)
    m_wiki = re.search(r"/wiki/([A-Za-z0-9_-]+)", raw_url)
    if m_wiki:
        wiki_token = m_wiki.group(1)
        qs = urllib.parse.urlencode({"token": wiki_token})
        res = api_request("GET", f"/open-apis/wiki/v2/spaces/get_node?{qs}", token=tenant_token)
        node = res.get("data", {}).get("node", {})
        if node.get("obj_type") != "bitable" or not node.get("obj_token"):
            raise RuntimeError("该知识库节点不是多维表格，请提供多维表格链接")
        return node["obj_token"]
    if re.fullmatch(r"[A-Za-z0-9_-]{15,64}", raw_url):
        return raw_url
    raise RuntimeError(f"无法从链接中解析多维表格 token: {raw_url}")


def ensure_reviews_table(app_token: str, existing: dict[str, str], tenant_token: str) -> str:
    if "同事评价" in existing:
        print(f"   ✓ 已存在『同事评价』表 (table_id={existing['同事评价']})")
        return existing["同事评价"]

    res = api_request(
        "POST",
        f"/open-apis/bitable/v1/apps/{app_token}/tables",
        token=tenant_token,
        payload={
            "table": {
                "name": "同事评价",
                "default_view_name": "全部评价",
                "fields": [
                    {"field_name": "店名", "type": 1},
                    {
                        "field_name": "工区",
                        "type": 3,
                        "property": {
                            "options": [
                                {"name": "hz"},
                                {"name": "sh"},
                                {"name": "sz"},
                                {"name": "bj"},
                            ]
                        },
                    },
                    {"field_name": "综合分", "type": 2},
                    {"field_name": "口味", "type": 2},
                    {"field_name": "性价比", "type": 2},
                    {"field_name": "出餐速度", "type": 2},
                    {"field_name": "环境", "type": 2},
                    {"field_name": "还会再来", "type": 7},
                    {"field_name": "一句话评价", "type": 1},
                    {"field_name": "评价人", "type": 1},
                    {"field_name": "评价人OpenID", "type": 1},
                    {"field_name": "实拍图", "type": 17},
                    {"field_name": "评价时间", "type": 5},
                ],
            }
        },
    )
    tid = res["data"]["table_id"]
    print(f"   ✓ 新建『同事评价』表成功 (table_id={tid})")
    return tid


def ensure_shops_table(app_token: str, existing: dict[str, str], tenant_token: str) -> tuple[str, bool]:
    if "店铺库" in existing:
        print(f"   ✓ 已存在『店铺库』表 (table_id={existing['店铺库']})")
        return existing["店铺库"], False

    res = api_request(
        "POST",
        f"/open-apis/bitable/v1/apps/{app_token}/tables",
        token=tenant_token,
        payload={
            "table": {
                "name": "店铺库",
                "default_view_name": "四工区门店",
                "fields": [
                    {"field_name": "店名", "type": 1},
                    {
                        "field_name": "工区",
                        "type": 3,
                        "property": {
                            "options": [
                                {"name": "hz"},
                                {"name": "sh"},
                                {"name": "sz"},
                                {"name": "bj"},
                            ]
                        },
                    },
                    {"field_name": "距离米", "type": 2},
                    {"field_name": "人均", "type": 2},
                    {"field_name": "品类", "type": 1},
                    {"field_name": "场景", "type": 1},
                    {"field_name": "标签", "type": 1},
                ],
            }
        },
    )
    tid = res["data"]["table_id"]
    print(f"   ✓ 新建『店铺库』表成功 (table_id={tid})")
    return tid, True


def load_shops_from_html(html_path: Path) -> list[tuple[str, dict]]:
    content = html_path.read_text(encoding="utf-8")
    all_rows: list[tuple[str, dict]] = []
    for area, var_name in [("hz", "SHOPS_HZ"), ("sh", "SHOPS_SH"), ("sz", "SHOPS_SZ"), ("bj", "SHOPS_BJ")]:
        m = re.search(rf"const {var_name}\s*=\s*(\[.*?\]);", content, re.S)
        if not m:
            continue
        shops = json.loads(m.group(1))
        for s in shops:
            all_rows.append((area, s))
    return all_rows


def import_shops(app_token: str, table_id: str, rows: list[tuple[str, dict]], tenant_token: str) -> None:
    records = []
    for area, s in rows:
        fields: dict = {
            "店名": s["n"],
            "工区": area,
            "品类": "、".join(s.get("c") or []),
            "场景": "、".join(s.get("s") or []),
            "标签": "、".join(s.get("t") or []),
        }
        if s.get("d") is not None:
            fields["距离米"] = s["d"]
        if s.get("a") is not None:
            fields["人均"] = s["a"]
        records.append({"fields": fields})

    batch_size = 400
    for i in range(0, len(records), batch_size):
        chunk = records[i : i + batch_size]
        api_request(
            "POST",
            f"/open-apis/bitable/v1/apps/{app_token}/tables/{table_id}/records/batch_create",
            token=tenant_token,
            payload={"records": chunk},
        )
        print(f"   ✓ 已导入门店 {min(i + batch_size, len(records))}/{len(records)} 家")
        time.sleep(0.3)


def main() -> int:
    parser = argparse.ArgumentParser(description="初始化飞书多维表格并批量导入四工区门店")
    parser.add_argument("--app-id", required=True, help="飞书应用 App ID")
    parser.add_argument("--app-secret", required=True, help="飞书应用 App Secret")
    parser.add_argument("--url", required=True, help="飞书多维表格链接或 app_token")
    parser.add_argument("--html", default="vast-dianping-h5.html", help="提取门店数据的 HTML 路径")
    parser.add_argument("--skip-import-shops", action="store_true", help="只建表，不批量导入初始门店")
    args = parser.parse_args()

    print("① 验证飞书应用凭证...")
    tenant_token = get_tenant_token(args.app_id.strip(), args.app_secret.strip())
    app_token = resolve_app_token(args.url, tenant_token)
    print(f"   ✓ 多维表格 app_token = {app_token}")

    print("② 检查并创建数据表...")
    tables_res = api_request("GET", f"/open-apis/bitable/v1/apps/{app_token}/tables?page_size=100", token=tenant_token)
    existing = {t["name"]: t["table_id"] for t in (tables_res.get("data", {}).get("items") or [])}

    reviews_tid = ensure_reviews_table(app_token, existing, tenant_token)
    shops_tid, created_shops = ensure_shops_table(app_token, existing, tenant_token)

    html_path = Path(args.html)
    if created_shops and not args.skip_import_shops and html_path.exists():
        rows = load_shops_from_html(html_path)
        if rows:
            print(f"③ 正在将 {len(rows)} 家四工区餐饮门店导入多维表格『店铺库』...")
            import_shops(app_token, shops_tid, rows, tenant_token)

    env_text = (
        f"FEISHU_APP_ID={args.app_id.strip()}\n"
        f"FEISHU_APP_SECRET={args.app_secret.strip()}\n"
        f"BITABLE_APP_TOKEN={app_token}\n"
        f"BITABLE_REVIEWS_TABLE_ID={reviews_tid}\n"
        f"BITABLE_SHOPS_TABLE_ID={shops_tid}\n"
    )
    Path(".env.local").write_text(env_text, encoding="utf-8")

    print("\n🎉 初始化全部完成！已写入本地 .env.local（已忽略不提交 Git）。")
    print("请将以下 5 个环境变量填入 Vercel 项目 Settings -> Environment Variables：\n")
    print(env_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
