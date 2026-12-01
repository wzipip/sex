'use strict';
/* StreamVault 前端（优化版，index.html / play.html 共用，defer 加载）。
 *
 * 相对 v1 的关键变化：
 * - 不再下载 39MB 的全量搜索索引：搜索分片 data/search/s0..s9.json
 *   （每片约 1.7MB）并行拉取，匹配满 24 条先渲染，边扫边更新计数；
 *   首页空闲时预取全部分片，搜过一次后走缓存，第二次搜索基本零等待。
 * - 不再下载 5.8MB 的全量查找映射：播放页只取一个约 11KB 的 lookup 分桶。
 * - 搜索防抖 300ms、最少 2 字，过期查询用 token + AbortController 丢弃。
 * - 列表分片是瘦身数组 [id, title, pic, category, year]，带 LRU 缓存（上限 24）。
 * - 全部插值都经过 escapeHtml，不再使用内联事件处理（CSP 会禁掉）。
 * - 播放器默认不加载解析页，点海报才加载 iframe；查不到直接报错，不再全站扫描。
 * - 播放优先直连 m3u8（本地 hls.js / 原生 HLS），片源支持 CORS，
 *   不再经过不稳定的解析站，也没有前贴博彩广告和水印；直连失败自动切解析站。
 *   播放页详情回来后预加载第一集（只缓冲约 15 秒，省流量 / 2G 下跳过），
 *   点海报时基本秒开；片源域名提前建连；20 秒没播出来给超时提示 + 重试。
 *
 * 第二轮新增：
 * - 动态 SEO：按当前视图更新标题、描述、canonical、Open Graph / Twitter 卡片，
 *   并注入 ItemList / VideoObject 的 JSON-LD 结构化数据。
 * - 搜索移入 Web Worker（assets/search-worker.js），分片解析不再阻塞主线程；
 *   Worker 不可用时自动回退主线程原逻辑。
 * - window load 后注册 Service Worker（sw.js），失败时静默不报错。
 */

var PAGE_SIZE = 24;
var SEARCH_SHARDS = 10;
var DETAIL_SHARD_SIZE = 500;
var LOOKUP_BUCKET_SIZE = 1000;
var LATEST_NAME = '🔥 Latest Releases';
var PLAYER_PREFIX = 'https://yutujx.com/?url=';

/* 灰色占位图（内联 SVG data URI，不产生额外请求） */
var PLACEHOLDER = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22300%22 height=%22186%22%3E%3Crect width=%22100%25%22 height=%22100%25%22 fill=%22%2322252e%22/%3E%3Ctext x=%2250%25%22 y=%2254%25%22 fill=%22%238e929f%22 font-size=%2214%22 text-anchor=%22middle%22 font-family=%22sans-serif%22%3E%E6%9A%82%E6%97%A0%E5%9B%BE%E7%89%87%3C/text%3E%3C/svg%3E';

/* ---------------------------------------------------------------- 基础工具 */

/* 带内存缓存的 JSON 请求：同一 URL 在一次页面访问里只发一次请求。
   signal 用于搜索取消；已缓存的直接返回，不受 signal 影响。 */
var jsonCache = new Map();
function fetchJSON(url, signal) {
    if (jsonCache.has(url)) return Promise.resolve(jsonCache.get(url));
    return fetch(url, signal ? { signal: signal } : undefined).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
        return res.json();
    }).then(function (data) {
        jsonCache.set(url, data);
        return data;
    });
}

/* HTML 转义：所有来自数据的插值都必须经过它，防 XSS / 破坏结构 */
function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
}

/* 图片地址只允许 http(s)，其余一律视为空（由占位图兜底） */
function safePic(url) {
    return /^https?:\/\//i.test(url || '') ? url : '';
}

function $(id) { return document.getElementById(id); }
function setText(el, text) { if (el) el.textContent = text == null ? '' : text; }

/* 省流量 / 2G 下不做费流量的预取（预加载视频、预取搜索分片都用它判断） */
function allowHeavyPrefetch() {
    try {
        var conn = navigator.connection;
        if (conn && (conn.saveData || /^(slow-2g|2g)$/.test(conn.effectiveType || ''))) return false;
    } catch (e) { /* 取不到网络信息时照常预取 */ }
    return true;
}

/* 给某个地址的域名提前建连（DNS+TCP+TLS 一次做完），真实请求时省一次往返。
   已建连过的域名不再重复加。 */
var preconnectedOrigins = {};
function preconnectOrigin(url) {
    try {
        var origin = new URL(url).origin;
        if (!origin || origin === 'null' || preconnectedOrigins[origin]) return;
        preconnectedOrigins[origin] = true;
        var head = headEl();
        if (!head) return;
        var link = document.createElement('link');
        link.rel = 'preconnect';
        link.href = origin;
        head.appendChild(link);
    } catch (e) { /* 地址非法时跳过 */ }
}

/* ---------------------------------------------------------------- 动态 SEO */

var SITE_URL = 'https://x.ftp1.biz/';
var HOME_TITLE = 'StreamVault - 精选影视中心';
var HOME_DESC = 'StreamVault 精选影视中心：最新发布与分类影视聚合，高速加载。';

/* 以下 helper 全部做了防御处理：没有 <head> 的环境（如测试沙箱）直接跳过，
   不抛错；真实浏览器里 head 一定存在。 */
function headEl() {
    return (typeof document !== 'undefined' && document.head) || null;
}

/* 查找或创建 <meta name=...> / <meta property=...>；content 为空时删掉该标签 */
function setMeta(attr, key, content) {
    var head = headEl();
    if (!head || !head.querySelector) return;
    var el = head.querySelector('meta[' + attr + '="' + key + '"]');
    if (content == null || content === '') {
        if (el && el.parentNode) el.parentNode.removeChild(el);
        return;
    }
    if (!el) {
        el = document.createElement('meta');
        el.setAttribute(attr, key);
        head.appendChild(el);
    }
    el.setAttribute('content', String(content));
}

/* canonical：为空时指回首页 */
function setCanonical(url) {
    var head = headEl();
    if (!head || !head.querySelector) return;
    var el = head.querySelector('link[rel="canonical"]');
    if (!el) {
        el = document.createElement('link');
        el.setAttribute('rel', 'canonical');
        head.appendChild(el);
    }
    el.setAttribute('href', url || SITE_URL);
}

/* JSON-LD：按 id 查找或创建 <script type="application/ld+json"> 并更新内容 */
function setJSONLD(id, data) {
    var head = headEl();
    if (!head) return;
    var el = document.getElementById(id);
    if (!el) {
        el = document.createElement('script');
        el.id = id;
        el.type = 'application/ld+json';
        head.appendChild(el);
    }
    el.textContent = JSON.stringify(data);
}

function pageURL(path) { return SITE_URL + path; }

/* 首页 / 分类页 / 搜索页的标题、描述、canonical、OG、Twitter 卡片 */
function updateIndexSEO(opts) {
    var title = opts.title || HOME_TITLE;
    var desc = opts.desc || HOME_DESC;
    var canonical = opts.canonical || SITE_URL;
    document.title = title;
    setMeta('name', 'description', desc);
    setMeta('property', 'og:title', title);
    setMeta('property', 'og:description', desc);
    setMeta('property', 'og:url', canonical);
    setMeta('property', 'og:type', 'website');
    setMeta('property', 'og:image', opts.ogImage || null);
    setMeta('name', 'twitter:card', opts.ogImage ? 'summary_large_image' : 'summary');
    setMeta('name', 'twitter:title', title);
    setMeta('name', 'twitter:description', desc);
    setCanonical(canonical);
}

/* 当前页的 ItemList 结构化数据（最多 24 条，随翻页 / 分类 / 搜索更新） */
function updateIndexJSONLD(items) {
    setJSONLD('ld-index', {
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        itemListElement: items.slice(0, PAGE_SIZE).map(function (v, i) {
            return {
                '@type': 'ListItem',
                position: i + 1,
                url: pageURL('play.html?id=' + encodeURIComponent(v.id)),
                name: v.title,
            };
        }),
    });
}

/* 播放页的标题、描述、OG、Twitter 卡片与 VideoObject 结构化数据 */
function updatePlaySEO(video) {
    var desc = (video.desc || '').trim().slice(0, 200) || video.title;
    var pic = safePic(video.pic);
    var url = pageURL('play.html?id=' + encodeURIComponent(video.id));
    var title = video.title + ' - StreamVault';
    document.title = title;
    setMeta('name', 'description', desc);
    setMeta('property', 'og:title', title);
    setMeta('property', 'og:description', desc);
    setMeta('property', 'og:url', url);
    setMeta('property', 'og:type', 'video.other');
    setMeta('property', 'og:image', pic || null);
    setMeta('name', 'twitter:card', pic ? 'summary_large_image' : 'summary');
    setMeta('name', 'twitter:title', title);
    setMeta('name', 'twitter:description', desc);
    setCanonical(url);
    var ld = {
        '@context': 'https://schema.org',
        '@type': 'VideoObject',
        name: video.title,
        description: desc,
        thumbnailUrl: pic || undefined,
        genre: video.category || undefined,
    };
    if (/^\d{4}$/.test(String(video.year || ''))) ld.uploadDate = video.year + '-01-01';
    setJSONLD('ld-video', ld);
}

/* 首页 canonical：搜索页不被索引，指回首页；其余按当前分类 / 页码 */
function indexCanonical() {
    if (state.query) return SITE_URL;
    var params = [];
    if (state.currentCat && state.currentCat.name !== LATEST_NAME) {
        params.push('cat=' + encodeURIComponent(state.currentCat.name));
    }
    if (state.page > 1) params.push('page=' + state.page);
    return params.length ? pageURL('index.html?' + params.join('&')) : SITE_URL;
}

function scrollToTop() {
    var behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    window.scrollTo({ top: 0, behavior: behavior });
}

var THUMB_PROXY = 'https://wsrv.nl/?url=';
/* 缩略图走图片代理：原图约 180–250KB，代理裁到 320 宽、质量 60 后约 20KB，
   首页 24 张图从约 5MB 降到约 0.5MB。代理拉不到时由下方 error 监听回退原图。 */
function thumbUrl(pic) {
    var url = safePic(pic);
    if (!url) return '';
    return THUMB_PROXY + encodeURIComponent(url) + '&w=320&q=60';
}

/* 图片加载失败统一处理（捕获阶段监听，error 事件不冒泡）。
   不用内联事件处理：CSP script-src 'self' 会禁掉它们。
   代理图失败先回退原图（个别图床端口代理拉不到），原图也失败再换占位图。 */
document.addEventListener('error', function (e) {
    var t = e.target;
    if (!t || t.tagName !== 'IMG' || t.src === PLACEHOLDER) return;
    if (t.dataset && t.dataset.orig) {
        var orig = t.dataset.orig;
        t.removeAttribute('data-orig');
        t.src = orig;
        return;
    }
    t.src = PLACEHOLDER;
}, true);

/* ---------------------------------------------------------------- 分类数据 */

var categoriesPromise = null;
function loadCategories() {
    if (!categoriesPromise) categoriesPromise = fetchJSON('data/categories.json');
    return categoriesPromise;
}

/* 分片文件名由 slug + 页码直接推导，不再需要 categories.json 里的 files 列表 */
function chunkFile(slug, page) {
    return 'data/cat_' + slug + '_p' + page + '.json';
}

/* 列表分片 LRU 缓存：最多 24 页，超了删最久未用的 */
var pageCache = new Map();
function loadChunk(slug, page) {
    var key = slug + '_p' + page;
    if (pageCache.has(key)) {
        var hit = pageCache.get(key);
        pageCache.delete(key);
        pageCache.set(key, hit);
        return Promise.resolve(hit);
    }
    return fetchJSON(chunkFile(slug, page)).then(function (data) {
        pageCache.set(key, data);
        if (pageCache.size > 24) pageCache.delete(pageCache.keys().next().value);
        return data;
    });
}

/* 导航：事件委托 + data-cat，不用内联事件处理；activeName 为 null 时不设高亮（播放页） */
function renderNav(navGrid, categories, activeName) {
    var valid = categories.filter(function (c) {
        return c.name !== LATEST_NAME && c.name !== 'Uncategorized' && Number(c.count) > 0;
    });
    var html = '<a href="index.html" class="nav-item' + (activeName === LATEST_NAME ? ' active' : '') +
        '" data-cat="' + escapeHtml(LATEST_NAME) + '">🔥 最新发布</a>';
    html += valid.map(function (c) {
        return '<a href="index.html?cat=' + encodeURIComponent(c.name) + '" class="nav-item' +
            (activeName === c.name ? ' active' : '') + '" data-cat="' + escapeHtml(c.name) +
            '" title="' + escapeHtml(c.name) + ' (' + c.count + ')">' + escapeHtml(c.name) + '</a>';
    }).join('');
    navGrid.innerHTML = html;
}

function markNavActive(activeName) {
    document.querySelectorAll('#navGrid .nav-item').forEach(function (el) {
        el.classList.toggle('active', el.dataset.cat === activeName);
    });
}

/* ---------------------------------------------------------------- 首页 */

var state = {
    categories: [],
    currentCat: null,   /* 当前分类对象；搜索模式下为 null */
    page: 1,
    query: '',
    search: { matches: [], done: false, shardsDone: 0, rendered: false, token: 0 },
};
var searchAbort = null;
var searchTimer = null;
var searchPrefetched = false;

function latestMeta(categories) {
    return categories.find(function (c) { return c.name === LATEST_NAME; }) ||
        { name: LATEST_NAME, count: 0, slug: 'latest' };
}

function totalPagesFor(count) {
    return Math.max(1, Math.ceil(count / PAGE_SIZE));
}

function showSkeleton() {
    var grid = $('videoGrid');
    var card = '<div class="video-card skeleton-card" aria-hidden="true">' +
        '<div class="skeleton-thumb"></div>' +
        '<div class="skeleton-line"></div><div class="skeleton-line short"></div></div>';
    grid.innerHTML = card.repeat(12);
    $('paginationBar').hidden = true;
}

function showNote(message, isError, retry) {
    var grid = $('videoGrid');
    grid.innerHTML = '<div class="empty-note' + (isError ? ' error-note' : '') + '">' +
        escapeHtml(message) +
        (retry ? '<br><button class="retry-btn" type="button" data-action="retry">重试</button>' : '') +
        '</div>';
    $('paginationBar').hidden = true;
}

/* 一张卡片。v 是 {id, title, pic, category, year}；pic 为空时先放占位图，
   由搜索补图逻辑稍后替换（data-vid 用于定位这张图）。 */
function cardHTML(v) {
    var pic = safePic(v.pic);
    var img = pic
        ? '<img src="' + escapeHtml(thumbUrl(pic)) + '" data-orig="' + escapeHtml(pic) + '" class="video-thumb" alt="' + escapeHtml(v.title) + '" loading="lazy" decoding="async">'
        : '<img src="' + PLACEHOLDER + '" class="video-thumb" alt="' + escapeHtml(v.title) + '" loading="lazy" decoding="async" data-vid="' + escapeHtml(v.id) + '">';
    return '<a href="play.html?id=' + encodeURIComponent(v.id) + '" class="video-card">' +
        '<div class="thumb-wrap">' + img + '<span class="badge-hd">HD</span></div>' +
        '<div class="video-info">' +
        '<div class="video-title" title="' + escapeHtml(v.title) + '">' + escapeHtml(v.title) + '</div>' +
        '<div class="video-meta"><span>' + escapeHtml(v.category || '精选') + '</span>' +
        '<span>' + escapeHtml(v.year || '') + '</span></div>' +
        '</div></a>';
}

function renderPagination(totalPages) {
    var bar = $('paginationBar');
    if (totalPages <= 1) {
        bar.hidden = true;
        return;
    }
    bar.hidden = false;
    setText($('pageInfo'), '第 ' + state.page + ' / ' + totalPages + ' 页');
    $('prevBtn').disabled = state.page <= 1;
    /* 搜索未完成时不禁用下一页：后面可能还有结果 */
    $('nextBtn').disabled = state.query ? (state.search.done && state.page >= totalPages)
        : state.page >= totalPages;
}

function updateUrl(push) {
    var params = [];
    if (state.query) {
        params.push('q=' + encodeURIComponent(state.query));
    } else if (state.currentCat && state.currentCat.name !== LATEST_NAME) {
        params.push('cat=' + encodeURIComponent(state.currentCat.name));
    }
    if (state.page > 1) params.push('page=' + state.page);
    var url = 'index.html' + (params.length ? '?' + params.join('&') : '');
    if (push) window.history.pushState({}, '', url);
    else window.history.replaceState({}, '', url);
}

function loadPage() {
    var meta = state.currentCat;
    var totalCount = meta ? (meta.count || 0) : 0;
    var totalPages = totalPagesFor(totalCount);
    if (state.page > totalPages) state.page = totalPages;
    if (state.page < 1) state.page = 1;
    setText($('totalBadge'), '共 ' + totalCount + ' 部');
    updateIndexSEO({
        title: meta.name === LATEST_NAME ? HOME_TITLE : meta.name + ' - StreamVault',
        desc: meta.name === LATEST_NAME ? HOME_DESC : meta.name + '最新影片，共 ' + totalCount + ' 部',
        canonical: indexCanonical(),
    });
    if (totalCount === 0) {
        updateIndexJSONLD([]);
        showNote('该分类暂无影片');
        return;
    }
    showSkeleton();
    var page = state.page;
    loadChunk(meta.slug, page).then(function (rows) {
        if (state.query || state.currentCat !== meta || state.page !== page) return; /* 已切走 */
        var items = rows.map(function (r) {
            return { id: r[0], title: r[1], pic: r[2], category: r[3], year: r[4] };
        });
        $('videoGrid').innerHTML = items.map(cardHTML).join('');
        renderPagination(totalPages);
        updateUrl(false);
        updateIndexJSONLD(items);
        /* 预取下一页分片，下次翻页直接命中缓存 */
        if (page < totalPages) loadChunk(meta.slug, page + 1).catch(function () {});
    }).catch(function (e) {
        console.error('加载数据失败', e);
        showNote('数据加载失败，请检查网络后重试。', true, true);
    });
}

function switchCategory(catName, push) {
    var meta = state.categories.find(function (c) { return c.name === catName; }) ||
        latestMeta(state.categories);
    state.currentCat = meta;
    state.page = 1;
    state.query = '';
    var input = $('searchInput');
    if (input) input.value = '';
    setText($('sectionTitle'), meta.name.replace(LATEST_NAME, '🔥 最新发布'));
    markNavActive(meta.name);
    updateUrl(push);
    loadPage();
}

function changePage(step) {
    state.page += step;
    if (state.query) {
        renderSearchPage();
    } else {
        loadPage();
    }
    scrollToTop();
}

/* ---------------------------------------------------------------- 全站搜索 */

/* 搜索分片条目 [id, title, ci, year] -> 卡片数据（pic 稍后补） */
function searchRowToVideo(row) {
    var cat = state.categories[row[2]];
    return {
        id: row[0], title: row[1], pic: '',
        category: cat ? cat.name : '精选', year: row[3],
    };
}

/* 按分片下标合并搜索结果，保证顺序与串行扫描一致（分片并行拉取后到达顺序不定） */
function mergeSearchMatches() {
    var merged = [];
    for (var i = 0; i < SEARCH_SHARDS; i++) {
        var m = state.search.shardMatches[i];
        if (m) merged.push.apply(merged, m);
    }
    return merged;
}

/* 为当前页的 24 条搜索结果批量补图：
   按 lookup 分桶分组 -> 取分桶 -> 按分片文件名分组 -> 取分片 -> 得到 pic。
   全程走 fetchJSON 缓存，第二次搜索基本不再发请求。 */
function enrichSearchPics(items) {
    var byBucket = new Map();
    items.forEach(function (v) {
        var bucket = Math.floor(Number(v.id) / LOOKUP_BUCKET_SIZE);
        if (!byBucket.has(bucket)) byBucket.set(bucket, []);
        byBucket.get(bucket).push(v);
    });
    var jobs = [];
    byBucket.forEach(function (videos, bucket) {
        jobs.push(fetchJSON('data/lookup/l' + bucket + '.json').then(function (bk) {
            var byFile = new Map();
            videos.forEach(function (v) {
                var idx = bk.m[String(v.id)];
                if (idx == null) return;
                var fname = bk.f[idx];
                if (!byFile.has(fname)) byFile.set(fname, []);
                byFile.get(fname).push(v);
            });
            return Promise.all(Array.from(byFile.entries()).map(function (entry) {
                return fetchJSON('data/' + entry[0]).then(function (rows) {
                    var picById = new Map(rows.map(function (r) { return [String(r[0]), r[2]]; }));
                    entry[1].forEach(function (v) {
                        var pic = safePic(picById.get(String(v.id)));
                        if (!pic) return;
                        document.querySelectorAll('img[data-vid="' + v.id + '"]').forEach(function (img) {
                            img.dataset.orig = pic;
                            img.src = thumbUrl(pic);
                            img.removeAttribute('data-vid');
                        });
                    });
                });
            }));
        }).catch(function () { /* 补图失败不影响搜索结果，只留占位图 */ }));
    });
    return Promise.all(jobs);
}

function renderSearchPage() {
    var st = state.search;
    var totalPages = Math.max(1, Math.ceil(st.matches.length / PAGE_SIZE));
    if (state.page > totalPages && st.done) state.page = totalPages;
    if (state.page < 1) state.page = 1;
    var start = (state.page - 1) * PAGE_SIZE;
    var pageRows = st.matches.slice(start, start + PAGE_SIZE);
    if (pageRows.length === 0) {
        updateIndexJSONLD([]);
        if (!st.done) {
            showNote('正在搜索更多结果…');
        } else {
            showNote('没有找到相关影片');
        }
        return;
    }
    var items = pageRows.map(searchRowToVideo);
    $('videoGrid').innerHTML = items.map(cardHTML).join('');
    renderPagination(totalPages);
    updateUrl(false);
    updateIndexSEO({
        title: '搜索：' + state.query + ' - StreamVault',
        desc: '全站搜索“' + state.query + '”的相关影片',
        canonical: SITE_URL,
    });
    updateIndexJSONLD(items);
    enrichSearchPics(items);
}

/* 搜索 Worker：单例，构造失败（不支持或被拦截）时记下来，不再反复尝试 */
var searchWorker = null;
var searchWorkerFailed = false;
function getSearchWorker() {
    if (searchWorker || searchWorkerFailed) return searchWorker;
    try {
        if (typeof Worker === 'undefined') throw new Error('Worker 不可用');
        searchWorker = new Worker('assets/search-worker.js');
    } catch (e) {
        searchWorkerFailed = true;
        searchWorker = null;
    }
    return searchWorker;
}

/* Worker 路径：分片的下载与过滤都在 Worker 里，主线程只收结果渲染。
   过期查询的消息按 token 丢弃；Worker 出错时回退主线程重跑一次。 */
function runSearchViaWorker(query, token, worker) {
    var st = state.search;
    var onMessage = function (e) {
        var data = e.data || {};
        if (data.token !== token) return;
        if (data.type === 'progress') {
            st.shardMatches[data.shardIndex] = data.matches;
            st.matches = mergeSearchMatches();
            st.shardsDone = data.shardsDone;
            setText($('totalBadge'), '已找到 ' + st.matches.length + ' 部（搜索中 ' +
                st.shardsDone + '/' + SEARCH_SHARDS + '…）');
            if (!st.rendered && st.matches.length >= PAGE_SIZE) {
                st.rendered = true;
                renderSearchPage();
            } else if (st.rendered) {
                renderSearchPage();
            }
        } else if (data.type === 'done') {
            st.done = true;
            setText($('totalBadge'), '全站找到 ' + st.matches.length + ' 部相关影片');
            renderSearchPage();
        }
    };
    var onError = function () {
        if (token !== state.search.token) return;
        searchWorkerFailed = true;
        searchWorker = null;
        runSearch(query, state.page);
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.postMessage({ type: 'search', query: query, token: token });
}

/* 主线程路径：Worker 不可用时的回退；10 个分片并行拉取，按下标合并结果 */
function runSearchMainThread(query, token, signal) {
    var st = state.search;
    var finished = 0;
    var jobs = [];
    for (var i = 0; i < SEARCH_SHARDS; i++) {
        jobs.push((function (shardIndex) {
            return fetchJSON('data/search/s' + shardIndex + '.json', signal).then(function (shard) {
                if (token !== state.search.token) return;
                var q = query.toLowerCase();
                var matches = [];
                for (var j = 0; j < shard.length; j++) {
                    if (String(shard[j][1]).toLowerCase().indexOf(q) !== -1) matches.push(shard[j]);
                }
                st.shardMatches[shardIndex] = matches;
                st.matches = mergeSearchMatches();
                finished += 1;
                st.shardsDone = finished;
                setText($('totalBadge'), '已找到 ' + st.matches.length + ' 部（搜索中 ' +
                    st.shardsDone + '/' + SEARCH_SHARDS + '…）');
                if (!st.rendered && st.matches.length >= PAGE_SIZE) {
                    st.rendered = true;
                    renderSearchPage();
                } else if (st.rendered) {
                    renderSearchPage();
                }
            }).catch(function (e) {
                if (e && e.name === 'AbortError') throw e;
                if (token !== state.search.token) return;
                st.shardMatches[shardIndex] = [];
                st.matches = mergeSearchMatches();
                finished += 1;
                st.shardsDone = finished;
                console.warn('搜索分片 s' + shardIndex + ' 加载失败，已跳过', e);
            });
        })(i));
    }
    Promise.all(jobs).then(function () {
        if (token !== state.search.token) return;
        st.done = true;
        setText($('totalBadge'), '全站找到 ' + st.matches.length + ' 部相关影片');
        renderSearchPage();
    }).catch(function (e) {
        if (e && e.name === 'AbortError') return;
        console.error('全局搜索失败', e);
        if (token === state.search.token) showNote('搜索索引加载失败，请确认已运行最新采集脚本。', true, true);
    });
}

function runSearch(query, startPage) {
    var token = ++state.search.token;
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    var signal = searchAbort.signal;
    state.query = query;
    state.page = startPage || 1;
    state.currentCat = null;
    state.search = { matches: [], shardMatches: {}, done: false, shardsDone: 0, rendered: false, token: token };
    markNavActive('');
    setText($('sectionTitle'), '🔍 全站搜索: "' + query + '"');
    updateIndexSEO({
        title: '搜索：' + query + ' - StreamVault',
        desc: '全站搜索“' + query + '”的相关影片',
        canonical: SITE_URL,
    });
    showSkeleton();
    setText($('totalBadge'), '正在搜索…');

    var worker = getSearchWorker();
    if (worker) {
        runSearchViaWorker(query, token, worker);
        return;
    }
    runSearchMainThread(query, token, signal);
}

function handleSearchInput() {
    var val = $('searchInput').value.trim();
    clearTimeout(searchTimer);
    if (!val) {
        switchCategory(LATEST_NAME, true);
        return;
    }
    if (val.length < 2) {
        state.query = '';
        setText($('sectionTitle'), '🔍 全站搜索');
        setText($('totalBadge'), '');
        showNote('至少输入 2 个字符开始搜索。');
        return;
    }
    searchTimer = setTimeout(function () { runSearch(val, 1); }, 300);
}

function loadFromURL() {
    var params = new URLSearchParams(window.location.search);
    var targetCat = params.get('cat');
    var targetPage = parseInt(params.get('page'), 10) || 1;
    var targetQuery = params.get('q');
    if (targetQuery) {
        $('searchInput').value = targetQuery;
        runSearch(targetQuery.trim(), targetPage);
        return;
    }
    var meta = (targetCat && state.categories.find(function (c) { return c.name === targetCat; })) ||
        latestMeta(state.categories);
    state.currentCat = meta;
    state.page = targetPage;
    setText($('sectionTitle'), meta.name.replace(LATEST_NAME, '🔥 最新发布'));
    markNavActive(meta.name);
    loadPage();
}

function initIndex() {
    var navGrid = $('navGrid');
    loadCategories().then(function (categories) {
        state.categories = categories;
        renderNav(navGrid, categories, LATEST_NAME);
        loadFromURL();
    }).catch(function (e) {
        console.error('初始化导航失败', e);
        navGrid.innerHTML = '<div style="color:#888;font-size:12px;padding:6px;">暂无分类数据，请运行采集脚本。</div>';
    });

    /* 事件委托：导航不用内联事件处理 */
    navGrid.addEventListener('click', function (e) {
        var a = e.target.closest('a[data-cat]');
        if (!a) return;
        e.preventDefault();
        switchCategory(a.dataset.cat, true);
        scrollToTop();
    });

    $('prevBtn').addEventListener('click', function () { changePage(-1); });
    $('nextBtn').addEventListener('click', function () { changePage(1); });

    var input = $('searchInput');
    input.addEventListener('input', handleSearchInput);
    input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            clearTimeout(searchTimer);
            var val = input.value.trim();
            if (val.length >= 2) {
                runSearch(val, 1);
                updateUrl(true);
            }
        } else if (e.key === 'Escape') {
            input.value = '';
            switchCategory(LATEST_NAME, true);
        }
    });
    /* 聚焦搜索框时预热第一个搜索分片，真正搜索时直接命中缓存 */
    input.addEventListener('focus', function () {
        if (!searchPrefetched) {
            searchPrefetched = true;
            fetchJSON('data/search/s0.json').catch(function () {});
        }
    });

    /* 重试按钮（事件委托） */
    $('videoGrid').addEventListener('click', function (e) {
        var btn = e.target.closest('[data-action="retry"]');
        if (!btn) return;
        if (state.query) runSearch(state.query, state.page);
        else loadPage();
    });

    window.addEventListener('popstate', function () {
        clearTimeout(searchTimer);
        loadFromURL();
    });

    /* 空闲时预取全部搜索分片：用户真正搜索时直接命中缓存，不用再等下载。
       省流量模式或 2G 网络下跳过；分片走 Service Worker 缓存，预取一次长期有效。
       逐片错峰 600ms，避免一次性占满带宽拖慢正在看的缩略图。 */
    var prefetchSearchShards = function () {
        if (!allowHeavyPrefetch()) return;
        for (var i = 0; i < SEARCH_SHARDS; i++) {
            (function (shardIndex) {
                setTimeout(function () {
                    fetchJSON('data/search/s' + shardIndex + '.json').catch(function () {});
                }, 2000 + shardIndex * 600);
            })(i);
        }
    };
    if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(function () { prefetchSearchShards(); }, { timeout: 5000 });
    } else {
        setTimeout(prefetchSearchShards, 2500);
    }
}

/* ---------------------------------------------------------------- 播放页 */

function initPlayer() {
    var navGrid = $('navGrid');
    loadCategories().then(function (categories) {
        renderNav(navGrid, categories, null);
    }).catch(function (e) {
        console.error('加载导航失败', e);
    });

    var params = new URLSearchParams(window.location.search);
    var videoId = params.get('id');
    if (!videoId || !/^\d+$/.test(videoId)) {
        setText($('videoTitle'), '错误：未指定影片 ID');
        return;
    }
    var numericId = Number(videoId);

    var titleEl = $('videoTitle');
    var metaEl = $('videoMeta');
    var descEl = $('videoDesc');
    var posterEl = $('playerPoster');
    var posterImg = $('posterImg');
    var posterTitle = $('posterTitle');
    var frameEl = $('playerFrame');
    var videoEl = $('playerVideo');
    var epSection = $('episodesSection');
    var epGrid = $('episodesGrid');
    var currentUrl = '';
    var hlsInstance = null;
    var parserTried = false; /* 直连失败后才走解析站，避免来回切换 */
    var nativeErrorHandler = null;
    var setupUrl = '';        /* 当前直连实例已加载的地址（预加载时先有 setupUrl，点播时复用） */
    var hlsReady = false;     /* hls.js 清单已解析，可以立即播放 */
    var playRequested = false;/* 用户已点播放（海报 / 选集 / autoplay） */
    var directFailed = false; /* 直连已失败（预加载阶段就失败时记下来，点播放直接走解析站） */
    var playStarted = false;  /* 已真正开始播放（video playing 事件或 iframe load） */
    var playWatchdog = null;  /* 播放超时定时器 */
    var playNoteEl = null;    /* 超时提示条 */

    /* 播放真正开始时清掉超时提示 */
    if (videoEl) {
        videoEl.addEventListener('playing', function () {
            playStarted = true;
            clearPlayWatchdog();
        });
    }
    if (frameEl) {
        frameEl.addEventListener('load', function () {
            playStarted = true;
            clearPlayWatchdog();
        });
    }

    function clearPlayWatchdog() {
        if (playWatchdog) { clearTimeout(playWatchdog); playWatchdog = null; }
        if (playNoteEl && playNoteEl.parentNode) playNoteEl.parentNode.removeChild(playNoteEl);
        playNoteEl = null;
    }

    /* 点播放后 20 秒还没真正开始播，大概率是网络或片源问题：
       显示一句提示 + 重试按钮，而不是让用户对着黑屏干等。 */
    function armPlayWatchdog(url, buttonEl) {
        clearPlayWatchdog();
        playStarted = false;
        playWatchdog = setTimeout(function () {
            if (playStarted) return;
            var box = $('playerBox');
            if (!box) return;
            playNoteEl = document.createElement('div');
            playNoteEl.className = 'player-empty';
            playNoteEl.style.flexDirection = 'column';
            playNoteEl.style.gap = '10px';
            playNoteEl.textContent = '视频加载超时，可能是网络较慢或片源不稳定。';
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'retry-btn';
            btn.textContent = '点击重试';
            btn.addEventListener('click', function () {
                clearPlayWatchdog();
                playEpisode(url, buttonEl);
            });
            playNoteEl.appendChild(btn);
            box.appendChild(playNoteEl);
        }, 20000);
    }

    /* 解析站备用：直连不可用或失败时才用（解析站不稳定，还会插博彩广告） */
    function playViaParser(url) {
        if (parserTried) return;
        parserTried = true;
        if (hlsInstance) { try { hlsInstance.destroy(); } catch (e) {} hlsInstance = null; }
        setupUrl = '';
        if (videoEl) videoEl.hidden = true;
        posterEl.hidden = true;
        frameEl.hidden = false;
        frameEl.src = PLAYER_PREFIX + url;
    }

    /* 直连 m3u8：片源支持 CORS（Access-Control-Allow-Origin: *），
       hls.js（Chrome / 安卓）或原生 HLS（Safari / iOS）直接播，
       不再经过不稳定的解析站，也没有前贴博彩广告和水印。
       autoplay 为 true 时清单解析后立即播放；为 false 时只加载不播放
       （播放页预加载用：点海报时前几段已经缓冲好，基本秒开）。
       返回 true 表示已开始直连，false 表示本环境不支持直连。 */
    function setupDirect(url, autoplay) {
        if (!videoEl) return false;
        playRequested = autoplay;
        if (typeof Hls !== 'undefined' && Hls.isSupported && Hls.isSupported()) {
            if (hlsInstance) { try { hlsInstance.destroy(); } catch (e) {} }
            /* 只缓冲约 15 秒：点播秒开，又不会把整部片都提前下下来 */
            hlsInstance = new Hls({ maxBufferLength: 15 });
            hlsReady = false;
            directFailed = false;
            setupUrl = url;
            hlsInstance.loadSource(url);
            hlsInstance.attachMedia(videoEl);
            hlsInstance.on(Hls.Events.MANIFEST_PARSED, function () {
                hlsReady = true;
                if (playRequested) {
                    var p = videoEl.play && videoEl.play();
                    if (p && p.catch) p.catch(function () {});
                }
            });
            hlsInstance.on(Hls.Events.ERROR, function (event, data) {
                if (data && data.fatal) {
                    directFailed = true;
                    /* 预加载阶段失败时先记下来，不马上切解析站
                       （别在用户还没点播放时就把带广告的解析页在后台加载出来） */
                    if (playRequested) playViaParser(url);
                }
            });
            return true;
        }
        if (videoEl.canPlayType && videoEl.canPlayType('application/vnd.apple.mpegurl')) {
            if (nativeErrorHandler) videoEl.removeEventListener('error', nativeErrorHandler);
            nativeErrorHandler = function () {
                directFailed = true;
                if (playRequested) playViaParser(url);
            };
            videoEl.addEventListener('error', nativeErrorHandler, { once: true });
            directFailed = false;
            setupUrl = url;
            videoEl.preload = 'auto'; /* 预加载时也缓冲，而不只是读元数据 */
            videoEl.src = url;
            if (autoplay) {
                var p2 = videoEl.play && videoEl.play();
                if (p2 && p2.catch) p2.catch(function () {});
            }
            return true;
        }
        return false;
    }

    /* 播放页预加载：详情回来后就开始悄悄缓冲第一集（不播放），
       用户点海报时前 15 秒基本已经下好，点开即播。
       省流量 / 2G 下跳过；只缓冲约 15 秒，不会把整部片都下下来。 */
    function preparePlayback(url) {
        if (!url || setupUrl === url || parserTried) return;
        preconnectOrigin(url);
        setupDirect(url, false);
    }

    function playEpisode(url, buttonEl) {
        if (!url) return;
        var switched = (currentUrl !== url);
        currentUrl = url;
        parserTried = false;
        if (switched) directFailed = false; /* 换集后直连失败标记清零 */
        epGrid.querySelectorAll('.ep-btn').forEach(function (b) { b.classList.remove('active'); });
        if (buttonEl) buttonEl.classList.add('active');
        /* 点了才播：播放页本身秒开；优先直连 m3u8，失败自动切解析站 */
        posterEl.hidden = true;
        if (videoEl) videoEl.hidden = false;
        frameEl.hidden = true;
        preconnectOrigin(url);
        armPlayWatchdog(url, buttonEl);
        /* 预加载阶段直连已失败：直接走解析站，不再浪费时间重试直连 */
        if (directFailed) { playViaParser(url); return; }
        /* 预加载已把当前这一集缓冲好，直接播，不用重新建连 */
        if (setupUrl === url && hlsInstance) {
            playRequested = true;
            if (hlsReady) {
                var p = videoEl.play && videoEl.play();
                if (p && p.catch) p.catch(function () {});
            }
            return;
        }
        if (setupUrl === url && videoEl && videoEl.src) {
            /* 原生 HLS 预加载完成：直接播 */
            playRequested = true;
            var p3 = videoEl.play && videoEl.play();
            if (p3 && p3.catch) p3.catch(function () {});
            return;
        }
        if (!setupDirect(url, true)) playViaParser(url);
    }

    epGrid.addEventListener('click', function (e) {
        var btn = e.target.closest('.ep-btn');
        if (btn) playEpisode(btn.dataset.url, btn);
    });
    posterEl.addEventListener('click', function () {
        if (currentUrl) playEpisode(currentUrl, epGrid.querySelector('.ep-btn.active'));
    });

    /* 详情分片和 lookup 分桶并行取；分片文件名由分桶给出，再取列表行。
       查不到直接报错，绝不再全站扫描兜底（v1 会顺序抓 6800 个文件）。 */
    var detailP = fetchJSON('data/detail/d' + Math.floor(numericId / DETAIL_SHARD_SIZE) + '.json');
    var bucketP = fetchJSON('data/lookup/l' + Math.floor(numericId / LOOKUP_BUCKET_SIZE) + '.json');
    Promise.all([detailP, bucketP]).then(function (results) {
        var detail = results[0];
        var bucket = results[1];
        var idx = bucket.m[String(videoId)];
        if (idx == null) throw new Error('not found in lookup bucket');
        return fetchJSON('data/' + bucket.f[idx]).then(function (rows) {
            return { rows: rows, detail: detail };
        });
    }).then(function (found) {
        var row = found.rows.find(function (r) { return String(r[0]) === videoId; });
        var det = found.detail.find(function (r) { return String(r[0]) === videoId; });
        if (!row || !det) throw new Error('not found');
        var title = row[1], pic = row[2], category = row[3], year = row[4];
        var content = det[1] || '';
        var episodes = det[2] || [];

        setText(titleEl, title);
        updatePlaySEO({
            id: videoId, title: title, pic: pic,
            category: category, year: year, desc: content,
        });
        metaEl.innerHTML = '';
        [['分类', category || '精选'], ['年份', year || ''], ['地区', '']].forEach(function (pair) {
            if (!pair[1]) return;
            var tag = document.createElement('span');
            tag.className = 'tag';
            tag.textContent = pair[0] + '：' + pair[1];
            metaEl.appendChild(tag);
        });
        /* 简介用 textContent 设置：即使内容里混有 HTML 标签也不会被执行 */
        setText(descEl, content.trim() ? content.trim() : '暂无简介');

        if (episodes.length > 0) {
            epSection.hidden = false;
            episodes.forEach(function (ep, i) {
                var btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'ep-btn' + (i === 0 ? ' active' : '');
                btn.textContent = ep[0] || ('第 ' + (i + 1) + ' 集');
                btn.dataset.url = ep[1] || '';
                epGrid.appendChild(btn);
            });
            currentUrl = episodes[0][1] || '';
            var posterPic = safePic(pic);
            if (posterPic) {
                posterImg.dataset.orig = posterPic;
                posterImg.src = thumbUrl(posterPic);
            } else {
                posterImg.src = PLACEHOLDER;
            }
            setText(posterTitle, title);
            posterEl.hidden = false;
            /* 片源域名先建连（DNS+TLS 一次做完），播放请求时省一次往返 */
            preconnectOrigin(currentUrl);
            /* ?autoplay=1 才自动加载解析器，否则等用户点海报 */
            if (params.get('autoplay') === '1') {
                playEpisode(currentUrl, epGrid.querySelector('.ep-btn'));
            } else if (allowHeavyPrefetch()) {
                /* 预加载：详情回来 1.2 秒后开始悄悄缓冲第一集（不播放），
                   点海报时基本秒开；省流量 / 2G 下跳过 */
                setTimeout(function () { preparePlayback(currentUrl); }, 1200);
            }
        } else {
            posterEl.hidden = true;
            frameEl.hidden = true;
            var empty = document.createElement('div');
            empty.className = 'player-empty';
            empty.textContent = '暂无有效播放源';
            $('playerBox').appendChild(empty);
        }
    }).catch(function (e) {
        console.error('加载播放页失败:', e);
        setText(titleEl, '未找到该影片详情，请确认数据已采集完整。');
        posterEl.hidden = true;
        frameEl.hidden = true;
    });
}

/* ---------------------------------------------------------------- 启动 */

/* 注册 Service Worker（sw.js 在根目录才能控制全站）。
   注册失败（不支持、无痕模式、被拦截）时静默，不影响正常使用。 */
function registerServiceWorker() {
    try {
        if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
        window.addEventListener('load', function () {
            navigator.serviceWorker.register('sw.js').catch(function () {});
        });
    } catch (e) { /* 静默 */ }
}
registerServiceWorker();

if ($('searchInput')) {
    initIndex();
} else if ($('playerFrame')) {
    initPlayer();
}
