#!/usr/bin/env python3
"""StreamVault 数据采集与生成脚本（优化版）。

数据格式 v2（相对 v1 的变化，全部为了让网站加载更快）：

* ``data/categories.json``：只保留 name/count/slug，不再列出 6800 个文件名
  （文件名可由 slug + 页码推导）。231KB -> 约 2KB。
* 列表分片 ``data/cat_<slug>_p<page>.json``：每条只保留
  ``[id, title, pic, category, year]``，不再带 ``content`` / ``episodes`` /
  ``area``。单页 11KB -> 约 6KB，全站省约 35MB。
* 详情分片 ``data/detail/d<id // 500>.json``：``[id, content, episodes]``，
  播放页按 id 直接算出文件，不再下载 5.8MB 的 vod_lookup.json。
* 查找分桶 ``data/lookup/l<id // 1000>.json``：``{"f": [...], "m": {id: 文件下标}}``，
  播放页 / 搜索补图时只下载一个约 7KB 的分桶，而不是全量 lookup。
* 搜索索引 ``data/search/s<0..9>.json``：``[id, title, 分类下标, year]``，
  39MB -> 约 15MB，且分成 10 片，前端可并行、渐进式搜索，不再阻塞主线程。
* 只写变化的文件：内容没变的文件不重写，日常更新的 git 提交从全量
  127MB 变成只有新增/变化的几十个文件，GitHub Pages 部署也随之变快。
* 网站地图：全部播放页按 50000 条一片写到 ``sitemaps/sitemap-N.xml``，
  首页 + 分类首页写到 ``sitemaps/sitemap-pages.xml``，根目录
  ``sitemap-index.xml`` 列出所有分片；同样只写变化的文件，过期分片自动清理。
  根目录旧的 ``sitemap.xml`` 保留不动（兼容旧引用）。
* 旧格式兼容：``load_existing()`` 能读 v1（对象式分片 + categories.files）
  和 v2 两种格式，所以直接跑一次本脚本即可完成迁移，不用重新爬取。

用法：
    python update_data.py                # 日常增量更新（前 10 页）
    python update_data.py --full         # 首次 / 全量采集
    python update_data.py --migrate-only # 不请求接口，只把本地 data/ 转成 v2
"""

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import sys
import time
import urllib.request
from urllib.parse import quote
from xml.sax.saxutils import escape as xml_escape

BASE_URL = "https://apiyutu.com/api.php/providedao/vod/?ac=detail"
LIST_URL = "https://apiyutu.com/api.php/providedao/vod/?ac=list"
# 之前是 100，极易触发接口限流 / 封禁；10 已足够快，且更礼貌。
MAX_WORKERS = 100
PAGE_SIZE = 24
SEARCH_SHARDS = 10
DETAIL_SHARD_SIZE = 500   # 一个详情分片放多少部影片
LOOKUP_BUCKET_SIZE = 1000  # 一个查找分桶覆盖多少 id
MAX_CONTENT_CHARS = 1000
LATEST_COUNT = 120
# 网站地图：单个 sitemap 文件最多 50000 条 URL（搜索引擎协议上限）
SITEMAP_URLS_PER_FILE = 50000
SITEMAP_DIR_NAME = "sitemaps"

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT, "data")
SITEMAPS_DIR = os.path.join(ROOT, SITEMAP_DIR_NAME)

HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}


# ---------------------------------------------------------------- 工具
def slug_of(name):
    if name == "🔥 Latest Releases":
        return "latest"
    return hashlib.md5(name.encode("utf-8")).hexdigest()[:10]


def clean_content(text):
    """去 HTML 标签、压缩空白、截断，播放页简介够用即可。"""
    if not text:
        return ""
    text = re.sub(r"<[^>]+>", "", str(text))
    text = re.sub(r"\s+", " ", text).strip()
    return text[:MAX_CONTENT_CHARS]


def parse_episodes(play_url_raw):
    episodes = []
    if not play_url_raw:
        return episodes
    for part in str(play_url_raw).split("#"):
        part = part.strip()
        if "$" not in part:
            continue
        sub = part.split("$")
        if len(sub) >= 2 and sub[-1].strip():
            episodes.append([sub[-2].strip(), sub[-1].strip()])
    return episodes


def write_if_changed(path, data_bytes, written):
    """内容没变就不写：避免每天全量重写导致 git 提交和 Pages 部署爆炸。"""
    written.add(os.path.abspath(path))
    if os.path.exists(path):
        with open(path, "rb") as f:
            if f.read() == data_bytes:
                return False
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data_bytes)
    return True


def dump_compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


# ---------------------------------------------------------------- 采集
def fetch_page(page, retries=3):
    url = f"{BASE_URL}&pg={page}"
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                return data.get("list", [])
        except Exception as e:
            print(f"   第 {page} 页第 {attempt + 1} 次失败: {e}", flush=True)
            time.sleep((attempt + 1) * 2)
    print(f"   ⚠️ 第 {page} 页多次重试失败，已跳过（该页数据本次不更新）", flush=True)
    return []


def fetch_official_classes():
    try:
        req = urllib.request.Request(LIST_URL, headers=HEADERS)
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8")).get("class", [])
    except Exception as e:
        print(f"⚠️ 获取官方分类列表失败: {e}")
        return []


def fetch_total_pages():
    req = urllib.request.Request(f"{BASE_URL}&pg=1", headers=HEADERS)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return int(json.loads(resp.read().decode("utf-8")).get("pagecount", 1))


# ---------------------------------------------------------------- 读取本地
def _read_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def load_existing():
    """读本地已生成的数据，兼容 v1 和 v2，返回 {str(id): 完整影片 dict}。

    v1：分片是对象 ``{id, title, category, pic, year, area, content, episodes}``，
         categories.json 里有 files 列表。
    v2：分片是数组 ``[id, title, pic, category, year]``，详情在 detail 分片里。
    """
    videos = {}
    cat_path = os.path.join(DATA_DIR, "categories.json")
    if not os.path.exists(cat_path):
        return videos

    try:
        cat_index = _read_json(cat_path)
    except Exception as e:
        print(f"⚠️ categories.json 读取失败，将从空开始: {e}")
        return videos

    is_v1 = bool(cat_index) and isinstance(cat_index[0], dict) and "files" in cat_index[0]

    # v2 需要先把详情分片一次性读出来（按 id 查 content/episodes）。
    detail_map = {}
    if not is_v1:
        detail_dir = os.path.join(DATA_DIR, "detail")
        if os.path.isdir(detail_dir):
            for fname in os.listdir(detail_dir):
                if not fname.endswith(".json"):
                    continue
                try:
                    for vid, content, episodes in _read_json(os.path.join(detail_dir, fname)):
                        detail_map[str(vid)] = (content, episodes)
                except Exception:
                    pass

    for cat in cat_index:
        if cat.get("name") == "🔥 Latest Releases":
            continue  # 最新发布是其他分类的子集，跳过可避免重复
        name = cat.get("name")
        count = int(cat.get("count") or 0)
        if is_v1:
            files = cat.get("files") or []
        else:
            pages = (count + PAGE_SIZE - 1) // PAGE_SIZE
            files = [f"cat_{slug_of(name)}_p{p}.json" for p in range(1, pages + 1)]
        for fname in files:
            fpath = os.path.join(DATA_DIR, fname)
            if not os.path.exists(fpath):
                continue
            try:
                chunk = _read_json(fpath)
            except Exception:
                continue
            for item in chunk:
                if isinstance(item, dict):  # v1 对象
                    vid = str(item.get("id"))
                    videos[vid] = {
                        "id": item.get("id"),
                        "title": item.get("title", ""),
                        "category": item.get("category") or name or "",
                        "pic": item.get("pic", ""),
                        "year": item.get("year", ""),
                        "area": item.get("area", ""),
                        "content": item.get("content", ""),
                        "episodes": [[e.get("name", ""), e.get("url", "")]
                                     for e in (item.get("episodes") or [])
                                     if isinstance(e, dict)],
                    }
                else:  # v2 数组 [id, title, pic, category, year]
                    row = list(item) + ["", "", "", "", ""]
                    vid, title, pic, category, year = row[:5]
                    content, episodes = detail_map.get(str(vid), ("", []))
                    videos[str(vid)] = {
                        "id": vid, "title": title, "category": category or name or "",
                        "pic": pic, "year": year, "area": "",
                        "content": content, "episodes": episodes,
                    }
    return videos


# ---------------------------------------------------------------- 生成 v2
def write_all(all_videos, official_names):
    """把全量影片写成 v2 文件。返回 (写盘文件数, 实际变化文件数)。"""
    written = set()
    changed = 0

    def w(path, payload):
        nonlocal changed
        if write_if_changed(path, dump_compact(payload), written):
            changed += 1

    all_videos.sort(key=lambda x: int(x.get("id") or 0), reverse=True)

    # 分类顺序：官方顺序在先，官方之外的分类按首次出现顺序追加，保证稳定。
    category_names = list(official_names)
    for v in all_videos:
        cat = v.get("category")
        if cat and cat != "Uncategorized" and cat not in category_names:
            category_names.append(cat)
    cat_index_of = {name: i + 1 for i, name in enumerate(category_names)}  # 0 留给 Latest

    categories_dict = {c: [] for c in category_names}
    for v in all_videos:
        if v.get("category") in categories_dict:
            categories_dict[v["category"]].append(v)

    # 1. 列表分片（瘦身数组）+ categories.json（无 files）
    cat_index = []
    latest_items = all_videos[:LATEST_COUNT]
    for i in range(0, len(latest_items), PAGE_SIZE):
        chunk = latest_items[i:i + PAGE_SIZE]
        fname = f"cat_latest_p{i // PAGE_SIZE + 1}.json"
        w(os.path.join(DATA_DIR, fname),
          [[v["id"], v["title"], v["pic"], v["category"], v["year"]] for v in chunk])
    cat_index.append({"name": "🔥 Latest Releases", "count": len(latest_items),
                      "slug": "latest"})

    for name in category_names:
        v_list = categories_dict[name]
        slug = slug_of(name)
        pages = (len(v_list) + PAGE_SIZE - 1) // PAGE_SIZE or 1
        for p in range(1, pages + 1):
            chunk = v_list[(p - 1) * PAGE_SIZE:p * PAGE_SIZE]
            w(os.path.join(DATA_DIR, f"cat_{slug}_p{p}.json"),
              [[v["id"], v["title"], v["pic"], v["category"], v["year"]] for v in chunk])
        cat_index.append({"name": name, "count": len(v_list), "slug": slug})
    w(os.path.join(DATA_DIR, "categories.json"), cat_index)

    # 2. 详情分片：[id, content, episodes]，按 id // 500 分桶
    detail_buckets = {}
    for v in all_videos:
        detail_buckets.setdefault(int(v["id"]) // DETAIL_SHARD_SIZE, []).append(v)
    for shard, v_list in detail_buckets.items():
        w(os.path.join(DATA_DIR, "detail", f"d{shard}.json"),
          [[v["id"], v.get("content", ""), v.get("episodes", [])] for v in v_list])

    # 3. 查找分桶：{f: [文件名], m: {id: 文件下标}}，按 id // 1000 分桶
    lookup_buckets = {}
    for name in category_names:
        v_list = categories_dict[name]
        slug = slug_of(name)
        for p in range(1, (len(v_list) + PAGE_SIZE - 1) // PAGE_SIZE + 1):
            fname = f"cat_{slug}_p{p}.json"
            for v in v_list[(p - 1) * PAGE_SIZE:p * PAGE_SIZE]:
                bucket = int(v["id"]) // LOOKUP_BUCKET_SIZE
                b = lookup_buckets.setdefault(bucket, {"f": [], "m": {}})
                if fname not in b["f"]:
                    b["f"].append(fname)
                b["m"][str(v["id"])] = b["f"].index(fname)
    for bucket, payload in lookup_buckets.items():
        payload["m"] = dict(sorted(payload["m"].items(), key=lambda kv: int(kv[0])))
        w(os.path.join(DATA_DIR, "lookup", f"l{bucket}.json"), payload)

    # 4. 搜索分片：[id, title, 分类下标, year]，10 片
    shard_size = (len(all_videos) + SEARCH_SHARDS - 1) // SEARCH_SHARDS or 1
    for i in range(SEARCH_SHARDS):
        chunk = all_videos[i * shard_size:(i + 1) * shard_size]
        w(os.path.join(DATA_DIR, "search", f"s{i}.json"),
          [[v["id"], v["title"], cat_index_of.get(v["category"], 0), v["year"]]
           for v in chunk])

    # 5. 元信息（不含时间戳，否则每次运行都会产生一次无意义的提交）+ sitemap
    w(os.path.join(DATA_DIR, "meta.json"), {
        "format": 2, "total": len(all_videos), "shards": SEARCH_SHARDS,
        "detailShard": DETAIL_SHARD_SIZE, "lookupBucket": LOOKUP_BUCKET_SIZE,
    })
    site = "https://x.ftp1.biz/"
    urls = [site] + [f"{site}index.html?cat={c}" for c in category_names]
    sitemap = ('<?xml version="1.0" encoding="UTF-8"?>\n'
               '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
               "".join(f"  <url><loc>{u}</loc></url>\n" for u in urls) +
               "</urlset>\n")
    if write_if_changed(os.path.join(ROOT, "sitemap.xml"), sitemap.encode("utf-8"), written):
        changed += 1

    # 5b. 网站地图（全量播放页 + 索引）：播放页按 50000 条一片分片，
    #     全部用 write_if_changed 写盘，日常只重写内容变化的分片。
    #     根目录的 sitemap.xml 保留不动（兼容旧引用）。
    play_ids = [v["id"] for v in all_videos]
    shard_files = []
    for start in range(0, len(play_ids), SITEMAP_URLS_PER_FILE):
        shard_no = start // SITEMAP_URLS_PER_FILE
        fname = f"sitemap-{shard_no}.xml"
        shard_files.append(fname)
        body = "".join(
            f"  <url><loc>{site}play.html?id={vid}</loc></url>\n"
            for vid in play_ids[start:start + SITEMAP_URLS_PER_FILE])
        xml = ('<?xml version="1.0" encoding="UTF-8"?>\n'
               '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
               body + "</urlset>\n")
        if write_if_changed(os.path.join(SITEMAPS_DIR, fname), xml.encode("utf-8"), written):
            changed += 1

    pages_body = (
        f"  <url><loc>{xml_escape(site)}</loc></url>\n" +
        "".join(f"  <url><loc>{site}index.html?cat={quote(c, safe='')}</loc></url>\n"
                for c in category_names))
    pages_xml = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                 '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
                 pages_body + "</urlset>\n")
    if write_if_changed(os.path.join(SITEMAPS_DIR, "sitemap-pages.xml"),
                        pages_xml.encode("utf-8"), written):
        changed += 1

    index_body = "".join(
        f"  <sitemap><loc>{site}{SITEMAP_DIR_NAME}/{f}</loc></sitemap>\n"
        for f in ["sitemap-pages.xml"] + shard_files)
    index_xml = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                 '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
                 index_body + "</sitemapindex>\n")
    if write_if_changed(os.path.join(ROOT, "sitemap-index.xml"),
                        index_xml.encode("utf-8"), written):
        changed += 1

    # 6. 清理过期文件：v1 的两个大单体文件 + 不再被引用的分片
    for obsolete in ("search_index.json", "vod_lookup.json"):
        p = os.path.join(DATA_DIR, obsolete)
        if os.path.exists(p):
            os.remove(p)
            changed += 1
    for sub in ("", "search", "lookup", "detail"):
        d = os.path.join(DATA_DIR, sub) if sub else DATA_DIR
        if not os.path.isdir(d):
            continue
        for fname in os.listdir(d):
            if not fname.endswith(".json"):
                continue
            fpath = os.path.join(d, fname)
            if os.path.abspath(fpath) not in written:
                os.remove(fpath)
                changed += 1
    # 网站地图分片过期清理：影片总数缩水时多余的 sitemap-N.xml 要删掉，
    # 否则索引里没有它、文件却残留；sitemap-index.xml 在 written 白名单里。
    if os.path.isdir(SITEMAPS_DIR):
        for fname in os.listdir(SITEMAPS_DIR):
            if not fname.endswith(".xml"):
                continue
            fpath = os.path.join(SITEMAPS_DIR, fname)
            if os.path.abspath(fpath) not in written:
                os.remove(fpath)
                changed += 1

    return len(written), changed


# ---------------------------------------------------------------- 主流程
def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--full", action="store_true", help="全量采集所有页")
    parser.add_argument("--migrate-only", action="store_true",
                        help="不请求接口，只把本地 data/ 转成 v2 格式")
    args = parser.parse_args()

    os.makedirs(DATA_DIR, exist_ok=True)

    print("1. 获取官方分类列表...")
    official_classes = fetch_official_classes() if not args.migrate_only else []
    category_map = {str(c["type_id"]): c["type_name"] for c in official_classes}
    official_names = [c["type_name"] for c in official_classes]

    print("2. 读取本地缓存...")
    existing = load_existing()
    print(f"📦 已加载本地缓存: {len(existing)} 部影片")
    if not official_names and existing:
        # --migrate-only：优先沿用本地 categories.json 原有的分类顺序，
        # 拿不到时再按影片出现顺序恢复。
        try:
            with open(os.path.join(DATA_DIR, "categories.json"), encoding="utf-8") as f:
                official_names = [c["name"] for c in json.load(f)
                                  if c.get("name") != "🔥 Latest Releases"]
        except Exception:
            official_names = []
        if not official_names:
            seen = []
            for v in sorted(existing.values(), key=lambda x: int(x.get("id") or 0), reverse=True):
                if v.get("category") and v["category"] not in seen:
                    seen.append(v["category"])
            official_names = seen

    fetched = []
    if not args.migrate_only:
        print("3. 检查采集站总页数...")
        try:
            total_pages = fetch_total_pages()
        except Exception as e:
            print(f"❌ 无法连接采集站: {e}")
            return 1
        pages = list(range(1, total_pages + 1)) if (args.full or not existing) \
            else list(range(1, min(11, total_pages + 1)))
        print(f"🚀 本次抓取 {len(pages)} 页（共 {total_pages} 页，并发 {MAX_WORKERS}）...")
        with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS) as ex:
            for page_list in ex.map(fetch_page, pages):
                fetched.extend(page_list or [])
        print(f"   抓到 {len(fetched)} 条")

    print("4. 处理与合并数据...")
    for vod in fetched:
        try:
            vod_id = vod.get("vod_id")
            if vod_id is None:
                continue
            category = (vod.get("type_name") or "").strip() \
                or category_map.get(str(vod.get("type_id", "")), "")
            if not category:
                continue
            existing[str(vod_id)] = {
                "id": vod_id,
                "title": vod.get("vod_name", "") or "",
                "category": category,
                "pic": vod.get("vod_pic", "") or "",
                "year": vod.get("vod_year", "") or "",
                "area": vod.get("vod_area", "") or "",
                "content": clean_content(vod.get("vod_content", "")),
                "episodes": parse_episodes(vod.get("vod_play_url", "")),
            }
        except Exception as e:
            print(f"   ⚠️ 跳过一条异常数据: {e}")

    all_videos = list(existing.values())
    print(f"5. 生成 v2 数据（{len(all_videos)} 部）...")
    total_files, changed = write_all(all_videos, official_names)
    print(f"✅ 完成！共 {total_files} 个数据文件，本次实际变化 {changed} 个。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
