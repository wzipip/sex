# StreamVault — 精选影视中心

GitHub Pages 纯静态影视聚合站：首页浏览分类与最新发布，全站搜索，播放页点播。
数据由 `update_data.py` 每天定时从采集接口同步，生成静态 JSON 后由 GitHub Pages 托管。

在线地址：https://x.ftp1.biz/

## 目录结构

| 文件/目录 | 说明 |
|---|---|
| `index.html` / `play.html` | 首页 / 播放页（瘦身后的 HTML，无内联 JS/CSS） |
| `assets/style.css` | 两页共用的样式（含骨架屏、海报、错误提示） |
| `assets/app.js` | 全站唯一脚本（defer 加载），含列表、搜索、播放、动态 SEO 逻辑 |
| `assets/search-worker.js` | 搜索 Worker：分片下载与过滤在后台线程跑，不阻塞主线程 |
| `sw.js` | Service Worker（根目录）：静态资源与数据分片离线缓存 |
| `sitemap-index.xml` / `sitemaps/` | 网站地图索引 + 全量分片（163013 个播放页） |
| `robots.txt` | 允许抓取，`Disallow: /*?q=`（不抓搜索结果页） |
| `data/` | 影片数据（v2 格式，见下） |
| `update_data.py` | 采集 + 生成 v2 数据与网站地图的脚本 |
| `scripts/migrate_data.py` | 不请求接口，只把本地 `data/` 从 v1 转成 v2 |
| `scripts/test_e2e.mjs` / `test_client.mjs` / `test_seo.mjs` | 端到端、客户端逻辑、SEO/网站地图测试 |
| `.github/workflows/update.yml` | 每天 12:00（北京时间）自动更新数据并提交 |

## 数据格式（v2）

为加载速度做的设计：大单体文件全部拆掉，改成“按需取一小片”。

| 文件 | 内容 | 体积 |
|---|---|---|
| `data/categories.json` | `[{name, count, slug}]`，slug 为 `md5(name)` 前 10 位；最新发布 slug 为 `latest` | 约 1.5KB |
| `data/cat_<slug>_p<page>.json` | 每页 24 条，条目为数组 `[id, title, pic, category, year]` | 每页约 6KB |
| `data/detail/d<id // 500>.json` | 条目 `[id, content, episodes]`，episodes 为 `[[name, url], ...]` | 每片约 56KB |
| `data/lookup/l<id // 1000>.json` | `{"f": [分片文件名], "m": {字符串 id: f 的下标}}` | 每桶约 11KB |
| `data/search/s0..s9.json` | 条目 `[id, title, ci, year]`，ci 是分类在 `categories.json` 里的下标（最新发布=0） | 每片约 1.7MB |
| `data/meta.json` | `{format: 2, total, shards, detailShard, lookupBucket}` | — |

关键点：

- 首页首次加载只需 `categories.json`（1.5KB）+ 一个列表分片（约 6KB）。
- 搜索按顺序逐片扫描 `s0..s9`，匹配满 24 条先渲染，不用等 17MB 全部下完；搜过一次后浏览器缓存，后续搜索不再下载。
- 播放页只需一个 lookup 分桶（约 11KB）+ 一个列表分片（约 6KB）+ 一个详情分片（约 56KB），查不到直接报错，不再全站扫描。
- 生成脚本只重写内容变化的文件，日常更新的 git 提交只有新增/变化的几十个文件。

## 更新命令

```bash
python update_data.py                # 日常增量更新（前 10 页）
python update_data.py --full         # 全量采集（首次建库时用）
python update_data.py --migrate-only # 不请求接口，只把本地 data/ 转成 v2
# 等价包装：
python scripts/migrate_data.py
