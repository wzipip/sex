# StreamVault 优化报告

针对 https://github.com/wzipip/sex（GitHub Pages 静态站，域名 x.ftp1.biz）的
全量优化：数据格式、前端、采集脚本、部署流程。外观、配色、布局与原版一致，
对外 URL（`index.html?cat=&page=&q=`、`play.html?id=`）不变。

## 一、慢的根因（实测数字）

| # | 根因 | 实测 |
|---|---|---|
| 1 | 首页 24 张外链缩略图，每张约 250KB，单个请求约 1.25 秒 | 首页图片约 6MB，来自很慢的第三方图床 `sbzytpimg*`（非标准端口 3519） |
| 2 | 同步第三方脚本 `//wwr.giriudog.com/?tag=368ba602` | 单次约 0.7 秒，阻塞 `load` 事件；来源不明的广告/跳转加载器 |
| 3 | `categories.json` 231KB | 里面列了 6800 个分片文件名；解析 + 传输都浪费 |
| 4 | 搜索要下载 39MB 的 `search_index.json` | 原始 39.2MB / gzip 后 12.1MB，且 `JSON.parse` 阻塞主线程数秒；每敲一个字就触发一次，无防抖 |
| 5 | 播放页要下载 5.8MB 的 `vod_lookup.json` | 原始 5.8MB；查不到时还会**顺序抓取全部 6800 个分片文件**兜底 |
| 6 | `update_data.py` 每天全量重写 127MB 数据 | 每次提交都是全量 6800+ 个文件，git 仓库和 Pages 部署一起爆炸；并发 100 容易触发接口限流 |
| 7 | 无 `.nojekyll` | Pages 对 6800 个文件跑 Jekyll，白白拖慢每次部署 |
| 8 | XSS 面：标题、分类名、播放地址直接拼进 `innerHTML` / 内联 `onclick` | 标题里有引号或标签就会破坏页面，甚至可注入脚本 |

## 二、数据格式 v2（`data/`，127M → 93M）

| 文件 | v1 | v2 |
|---|---|---|
| `categories.json` | 231KB（含 6800 个文件名） | **1.5KB**，只有 `{name, count, slug}`，文件名由 slug + 页码推导 |
| 列表分片 `cat_<slug>_p<page>.json` | 对象，含 `content` / `episodes` / `area`，每页约 11KB | 数组 `[id, title, pic, category, year]`，每页约 **5KB** |
| `search_index.json` | 39.2MB 单体文件 | **删除**，改成 `data/search/s0..s9.json`，条目 `[id, title, ci, year]`，合计 16.8MB / gzip 7.1MB |
| `vod_lookup.json` | 5.8MB 单体文件 | **删除**，改成 `data/lookup/l<id//1000>.json`，每次只取一个约 6KB 的分桶 |
| 详情 | 混在列表分片里 | `data/detail/d<id//500>.json`，条目 `[id, content, episodes]`，播放页按 id 直接算出文件 |
| 总计 | 6811 个文件，127M | 7516 个文件，93M（文件数略增，但单文件都变小、无单体大文件） |

校验：163013 部影片在列表分片、搜索分片、lookup、详情分片里全部齐全；
随机抽 300 部与 v1 逐字段比对一致；迁移脚本跑两次，第二次实际变化文件数为 **0**。

## 三、前端（`assets/app.js` + `assets/style.css`，两页 HTML 瘦身）

- **共享化**：两页的 CSS 抽到 `assets/style.css` 并去重，JS 抽到唯一的
  `assets/app.js`（defer 加载，两页共用、浏览器缓存）；`index.html` 从 21KB 减到 3.3KB，
  `play.html` 从 12.9KB 减到 3.6KB。
- **首页**：首次加载只需 `categories.json`（1.5KB）+ 1 个列表分片（约 5KB）；
  骨架屏占位、下一页分片预取、列表缓存 LRU（上限 24 页）。
- **搜索**：防抖 300ms、最少 2 字；按顺序逐片扫描 `s0..s9`，匹配满 24 条先渲染
  第一页，徽标实时显示“已找到 N 部（搜索中 i/10…）”；token + AbortController
  丢弃过期查询；聚焦搜索框时预热 `s0`；结果先用占位图渲染，再为当前页 24 条
  通过 lookup 分桶→分片批量补图（分组并行、走缓存）。
- **播放页**：并行取详情分片 + lookup 分桶，再取列表行；查不到直接显示
  “未找到该影片”，**绝不再全站扫描**；标题/标签/简介一律 `textContent` 设置；
  选集按钮由 DOM 创建（`textContent` 写集名）；默认只显示海报，**点了才加载
  解析器 iframe**（`?autoplay=1` 时自动加载）；iframe 带
  `sandbox` / `allow` / `referrerpolicy="no-referrer"`。
- **安全**：全部插值 `escapeHtml`，删除所有内联 `onclick` / `onerror`；
  增加 CSP meta（`default-src 'self'` 等，见源码）；图片加载失败由捕获阶段
  监听统一换占位图。
- **其他**：`preconnect` 到占比最高的两个图床（`sbzytpimg7.com:3519`、
  `sbzytpimg5.com:3519`，约 73% 的缩略图），其余图床 `dns-prefetch`；
  卡片 `content-visibility: auto`；`focus-visible`；`prefers-reduced-motion`；
  meta description / theme-color / favicon；`history.replaceState` 渲染、
  分类切换与搜索提交用 `pushState`，监听 `popstate`。

## 四、采集脚本与部署

- `update_data.py`：并发 100 → **10**，超时 30 秒、重试 3 次并打印失败页码；
  内容清洗（简介去标签、截断 1000 字）、非法 `vod_id` 跳过；
  **只写内容变化的文件**，日常更新只提交新增/变化的几十个文件；
  自动清理过期分片与 v1 残留文件；生成 `sitemap.xml` 与 `data/meta.json`；
  能读 v1 旧格式，`--migrate-only` 可离线迁移（`scripts/migrate_data.py` 是其包装）。
- `.github/workflows/update.yml`：`actions/checkout@v4`、`setup-python@v5`（Python 3.12）、
  `concurrency` 防重叠运行、`timeout-minutes: 30`、有变化才提交 `data/` + `sitemap.xml`。
- 新增 `.nojekyll`（Pages 不再对 7500 个文件跑 Jekyll）、`robots.txt`、
  `favicon.svg`、`404.html`。

## 五、前后对比（实测，原始体积 / gzip 后）

| 场景 | v1 | v2 |
|---|---|---|
| 首页首次加载数据量 | 约 242KB / 约 19KB | **约 6.3KB / 约 3.1KB** |
| 搜索到首批结果 | 39.2MB / 12.1MB 全部下完才出结果 | **首片 1.9MB / 0.8MB** 即可出第一页；扫完全部 16.8MB / 7.1MB |
| 播放页数据量 | 约 6.0MB / 约 483KB（含 5.8MB lookup + 231KB 分类） | **约 46KB / 约 18KB**（分桶 + 分片 + 详情 + 分类） |
| 播放页查不到的 id | 顺序抓取 6800 个文件 | **直接报错，不发额外请求** |
| 广告脚本 | 约 0.7 秒，阻塞 load | **已删除** |
| 每日更新提交 | 全量 127MB / 6800+ 文件 | 仅变化的几十个文件 |
| `data/` 总体积 | 127M | **93M** |

测试：`node scripts/test_e2e.mjs`（50 项：分类、列表、搜索、播放流程、禁止项扫描、体积）
与 `node scripts/test_client.mjs`（20 项：在 vm 沙箱里跑真实 `assets/app.js`，
验证首页渲染、搜索、翻页、播放、海报点击、autoplay、非法 id）**全部通过**。
复跑方法：仓库根目录 `python3 -m http.server 8811`，再跑上面两个命令。

## 六、删掉的东西（重点）

**第三方脚本 `//wwr.giriudog.com/?tag=368ba602` 已彻底删除。**
它是一个来源不明的广告/跳转加载器：约 0.7 秒、阻塞 `load` 事件、会向页面注入
不可控的第三方内容，有安全与隐私风险，且与 CSP 冲突。首页和播放页都不再引用它。
如果需要广告收入，请自行接入正规广告平台的**异步**广告代码（`async` 加载、
放在 `load` 事件之后），不要恢复同步加载的第三方脚本。

其余删除：`data/search_index.json`（39MB）、`data/vod_lookup.json`（5.8MB），
均由 v2 分片替代；`update_data.py` 仍会在迁移时自动清理这两个旧文件。

## 七、上线步骤

1. 把本目录的全部文件覆盖到仓库对应位置（`data/` 整个目录都要换掉）。
2. 本地跑一次 `python update_data.py --migrate-only`，确认无报错；
   再跑一次，实际变化文件数应为 0。
3. `git add -A && git commit -m "优化：v2 数据格式 + 前端性能重构" && git push`。
4. GitHub Pages 自动部署，几分钟后访问 https://x.ftp1.biz/ 验证首页、搜索、播放页。
5. （可选）复跑测试：`python3 -m http.server 8811` 后执行
   `node scripts/test_e2e.mjs` 与 `node scripts/test_client.mjs`。

## 九、第二轮优化（2026-12-01）

在 v2 的基础上追加：SEO、网站地图全量分片、Service Worker、搜索 Worker。
外观、数据格式、对外 URL 均未变。

### 9.1 SEO

- **动态 SEO**（`assets/app.js`）：按当前视图更新 `document.title`、
  meta description、canonical、Open Graph（og:title / og:description / og:image /
  og:url / og:type）与 Twitter 卡片。分类页标题形如“分类名 - StreamVault”，
  简介为“分类名最新影片，共 N 部”；搜索页标题为“搜索：关键词 - StreamVault”，
  canonical 指回首页（搜索结果页不被索引）；播放页用影片标题、简介、封面图。
  两个 HTML 里预置了首页的静态默认值。
- **结构化数据**：首页/分类页/搜索页注入 `ItemList` 的 JSON-LD（当前页最多 24 条，
  每条含 url 与 name，随翻页/分类/搜索更新）；播放页注入 `VideoObject` 的 JSON-LD
  （name、thumbnailUrl、uploadDate 取 year、genre 取分类、description 取简介截断 200 字）。
  均由 JS 创建/更新 `<script type="application/ld+json">`，不写死在 HTML 里。
- **robots.txt**：Sitemap 改指网站地图索引 `https://x.ftp1.biz/sitemap-index.xml`；
  新增 `Disallow: /*?q=`，防止搜索引擎抓搜索结果页造成抓取陷阱。

### 9.2 网站地图（`update_data.py` 的 `write_all` 生成）

| 文件 | 内容 |
|---|---|
| `sitemaps/sitemap-0.xml` ~ `sitemap-3.xml` | 全部 163013 个播放页，按 50000 条一片（50000 / 50000 / 50000 / 13013），URL 形如 `https://x.ftp1.biz/play.html?id=<id>` |
| `sitemaps/sitemap-pages.xml` | 首页 + 25 个分类首页，共 26 条（分类名已百分号编码） |
| `sitemap-index.xml`（根目录） | 列出上面 5 个分片 |
| `sitemap.xml`（根目录） | 旧文件保留不动，兼容旧引用 |

全部用 `write_if_changed` 写盘并纳入清理白名单（过期分片自动删除），
`--migrate-only` 与增量行为保持不变：生成后立刻跑第二次 `--migrate-only`，
实际变化文件数为 **0**。校验：索引列出 5 个文件且都存在、XML 均可解析、
播放 URL 总数 163013、每片不多于 50000。

### 9.3 加载优化

- **Service Worker**（根目录 `sw.js`，缓存名 `streamvault-v3`）：
  `/assets/*` 与 `data/*.json` 用 Cache First（命中直接返回，后台再更新），
  HTML 用 Network First，离线时返回缓存的首页；跨域请求直接透传不缓存。
  `app.js` 在 `window load` 后注册，注册失败静默不报错。
- **搜索移入 Web Worker**（`assets/search-worker.js`）：分片的下载与过滤
  在 Worker 里跑，不再阻塞主线程渲染；逐片 `postMessage` 回
  `{matches, shardsDone, done}`，主线程保持原有行为（防抖 300ms、最少 2 字、
  满 24 条先渲染、徽标实时更新、过期查询按 token 丢弃、聚焦预热 s0、
  补图仍在主线程）。Worker 不可用时自动回退主线程原逻辑（`runSearchMainThread`）。
  注意：Worker 里相对地址按 Worker 脚本位置解析，代码里用脚本位置推导了
  站点根目录，否则分片地址会错指到 `/assets/data/...`。
- **其他**：`index.html` 加 `<link rel="preload" as="fetch" crossorigin
  href="data/cat_latest_p1.json">` 预加载首屏分片；两页加
  `<meta name="color-scheme" content="dark">`；两页加 `<noscript>` 提示
  “本站需要启用 JavaScript 才能浏览”；数量徽标（`#totalBadge`）与页码
  （`#pageInfo`）加 `aria-live="polite"`。

### 9.4 测试（第二轮）

- `node scripts/test_e2e.mjs`：**54 通过，0 失败**（新增 sw.js、search-worker.js、
  sitemap-index、sitemap-pages 的静态检查）。
- `node scripts/test_client.mjs`：**20 通过，0 失败**（回归，未改动）。
- `node scripts/test_seo.mjs`（新增，**77 通过，0 失败**）：sitemap-index 列出
  5 个分片、播放 URL 总数 163013、每片 ≤50000、XML 良构校验；robots.txt 两条规则；
  sw.js / search-worker.js 存在与引用；HTML 静态 SEO 标签；vm 沙箱跑真实
  search-worker.js（逐片进度 10 次、搜索“绿帽”共 876 部、旧 token 丢弃）；
  vm 沙箱跑真实 `app.js`（分类页/搜索页/播放页的动态标题、OG、JSON-LD 均正确）。
- 禁止项复查：全仓 HTML/JS/CSS 无 `search_index.json` / `vod_lookup.json` /
  `giriudog`、无内联 `onclick` / `onerror` / `oninput`；播放页 iframe 沙箱设置保持。

## 十、全量重建（fresh 模式）

日常更新仍用增量模式（每天前 10 页）。如果数据损坏、怀疑迁移残留问题，
或想彻底抛弃旧数据从头开始，可以用 fresh 模式：

**用法**：GitHub 网页打开 Actions → Auto Update Video Data → Run workflow →
勾选 `fresh` → Run。也可以本地跑（先手动删数据再全量采集）：

```bash
rm -rf data
python update_data.py --full
