// StreamVault 第二轮测试：SEO、网站地图、Service Worker、搜索 Worker。
// 用法：先在仓库根目录起静态服务，再跑测试：
//   python3 -m http.server 8811 --bind 127.0.0.1
//   node scripts/test_seo.mjs [http://127.0.0.1:8811]
// 覆盖：sitemap-index（分片数、播放 URL 总数、每片 ≤50000、XML 良构）、
// robots.txt、sw.js 与 search-worker.js 存在及引用、HTML 静态 SEO 标签、
// vm 沙箱跑真实 search-worker.js（逐片进度、总数 876、含已知影片）、
// vm 沙箱跑真实 assets/app.js（分类页 / 搜索页 / 播放页的动态标题、OG、JSON-LD）。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.argv[2] || 'http://127.0.0.1:8811';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const APP_SRC = readFileSync(path.join(ROOT, 'assets/app.js'), 'utf8');
const WORKER_SRC = readFileSync(path.join(ROOT, 'assets/search-worker.js'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

/* 极简 XML 良构校验：标签栈配对（声明、注释已先去掉） */
function xmlWellFormed(text) {
  const stripped = text.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const re = /<(\/?)([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*)(\/?)>/g;
  let m;
  while ((m = re.exec(stripped))) {
    if (m[1]) {
      if (stack.length === 0 || stack.pop() !== m[2]) return false;
    } else if (!m[4]) {
      stack.push(m[2]);
    }
  }
  return stack.length === 0;
}

console.log(`\n== 1. 网站地图 ==`);
const indexXml = await fetchText(`${BASE}/sitemap-index.xml`);
check('sitemap-index.xml 可解析为合法 XML', xmlWellFormed(indexXml));
const sitemapLocs = [...indexXml.matchAll(/<sitemap><loc>([^<]+)<\/loc><\/sitemap>/g)].map((m) => m[1]);
check('索引列出 5 个分片（pages + 4 个播放分片）', sitemapLocs.length === 5, sitemapLocs.join(', '));
check('索引含 sitemap-pages.xml', sitemapLocs.includes('https://x.ftp1.biz/sitemaps/sitemap-pages.xml'));
let playTotal = 0;
for (const loc of sitemapLocs) {
  const rel = loc.replace('https://x.ftp1.biz/', '');
  const xml = await fetchText(`${BASE}/${rel}`);
  check(`${rel} 为合法 XML`, xmlWellFormed(xml));
  const n = (xml.match(/<url>/g) || []).length;
  if (rel.includes('sitemap-') && rel !== 'sitemaps/sitemap-pages.xml') {
    check(`${rel} 不多于 50000 条`, n <= 50000, `${n} 条`);
    playTotal += n;
  } else {
    check('sitemap-pages.xml 含首页 + 25 个分类首页', n === 26, `${n} 条`);
  }
}
check('播放页 URL 总数 163013', playTotal === 163013, `实际 ${playTotal}`);
const shard0 = await fetchText(`${BASE}/sitemaps/sitemap-0.xml`);
check('分片含已知影片 play.html?id=341795', shard0.includes('play.html?id=341795'));
const pagesXml = await fetchText(`${BASE}/sitemaps/sitemap-pages.xml`);
check('分类 URL 已百分号编码', pagesXml.includes('index.html?cat=%E7%B2%BE%E5%93%81%E6%8E%A8%E8%8D%90'));
const oldSitemap = await fetchText(`${BASE}/sitemap.xml`);
check('根目录旧 sitemap.xml 保留且合法', xmlWellFormed(oldSitemap));

console.log(`\n== 2. robots.txt ==`);
const robots = await fetchText(`${BASE}/robots.txt`);
check('robots 指向 sitemap-index.xml', robots.includes('Sitemap: https://x.ftp1.biz/sitemap-index.xml'));
check('robots 禁止抓取 ?q= 搜索页', robots.includes('Disallow: /*?q='));
check('robots 保留 Allow', robots.includes('Allow: /'));

console.log(`\n== 3. Service Worker 与搜索 Worker（静态） ==`);
const swRes = await fetch(`${BASE}/sw.js`);
check('GET /sw.js', swRes.ok);
const swText = await swRes.text();
check('sw.js 缓存名带版本 streamvault-v4', swText.includes("streamvault-v4"));
check('sw.js 有 Cache First / Network First 策略', swText.includes('caches.match') && swText.includes("caches.match('index.html')"));
const workerRes = await fetch(`${BASE}/assets/search-worker.js`);
check('GET /assets/search-worker.js', workerRes.ok);
const appText = readFileSync(path.join(ROOT, 'assets/app.js'), 'utf8');
check('app.js 注册 Service Worker', appText.includes("serviceWorker") && appText.includes("register('sw.js')"));
check('app.js 引用 search-worker.js', appText.includes("new Worker('assets/search-worker.js')"));
check('app.js 保留 Worker 不可用的主线程回退', appText.includes('runSearchMainThread'));
for (const needle of ['search_index.json', 'vod_lookup.json', 'giriudog', 'onclick', 'onerror', 'oninput']) {
  check(`sw.js / search-worker.js 无残留 ${needle}`,
    !swText.includes(needle) && !WORKER_SRC.includes(needle));
}

console.log(`\n== 4. HTML 静态 SEO 标签 ==`);
const indexHtml = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const playHtml = readFileSync(path.join(ROOT, 'play.html'), 'utf8');
check('index.html 预加载首屏分片', indexHtml.includes('<link rel="preload" as="fetch" crossorigin href="data/cat_latest_p1.json">'));
check('index.html 有 canonical', indexHtml.includes('<link rel="canonical" href="https://x.ftp1.biz/">'));
check('index.html 有 OG 标签', indexHtml.includes('og:title') && indexHtml.includes('og:url'));
check('index.html 有 Twitter 卡片', indexHtml.includes('twitter:card'));
check('index.html 有 color-scheme', indexHtml.includes('<meta name="color-scheme" content="dark">'));
check('index.html 有 noscript 提示', indexHtml.includes('本站需要启用 JavaScript 才能浏览'));
check('index.html 徽标 aria-live', indexHtml.includes('id="totalBadge" role="status" aria-live="polite"'));
check('index.html 页码 aria-live', indexHtml.includes('id="pageInfo" aria-live="polite"'));
check('play.html 有 canonical', playHtml.includes('<link rel="canonical" href="https://x.ftp1.biz/play.html">'));
check('play.html og:type 为 video.other', playHtml.includes('og:type" content="video.other"'));
check('play.html 有 color-scheme', playHtml.includes('<meta name="color-scheme" content="dark">'));
check('play.html 有 noscript 提示', playHtml.includes('本站需要启用 JavaScript 才能浏览'));
check('play.html iframe 沙箱设置保持', playHtml.includes('sandbox="allow-scripts allow-same-origin allow-forms allow-presentation"'));

console.log(`\n== 5. 搜索 Worker（vm 沙箱跑真实 worker） ==`);
{
  const received = [];
  const handlers = {};
  const selfObj = {
    location: { href: `${BASE}/assets/search-worker.js` },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    postMessage: (msg) => { received.push(msg); },
  };
  const sandbox = {
    self: selfObj, console, fetch, URL, AbortController,
    setTimeout, clearTimeout, Promise, JSON, String, Number, Array, Map, Object,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(WORKER_SRC, sandbox, { filename: 'search-worker.js' });
  handlers.message({ data: { type: 'search', query: '绿帽', token: 1 } });
  const deadline = Date.now() + 20000;
  while (!received.some((m) => m.type === 'done') && Date.now() < deadline) await sleep(200);
  const progresses = received.filter((m) => m.type === 'progress');
  const allMatches = progresses.flatMap((m) => m.matches);
  check('Worker 逐片回进度（10 片）', progresses.length === 10, `${progresses.length} 次`);
  check('Worker 进度 shardsDone 递增到 10', progresses.length === 10 && progresses[9].shardsDone === 10);
  check('Worker 搜索「绿帽」共 876 部', allMatches.length === 876, `实际 ${allMatches.length}`);
  check('Worker 结果含已知影片 341795', allMatches.some((r) => r[0] === 341795));
  check('Worker 结束回 done', received.some((m) => m.type === 'done' && m.token === 1));
  // 过期查询丢弃：发新查询后，旧 token 不应再产生消息
  const before = received.length;
  handlers.message({ data: { type: 'search', query: '不存在的词xyz', token: 2 } });
  await sleep(3000);
  const stale = received.slice(before).filter((m) => m.token === 1);
  check('旧 token 的消息被丢弃', stale.length === 0, `旧 token 消息 ${stale.length} 条`);
}

/* ---- vm 沙箱跑 app.js：带 head 支持的 DOM 替身 ---- */
function makeEl(tag) {
  const listeners = {};
  const children = [];
  const attrs = {};
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    id: '', innerHTML: '', textContent: '', value: '', disabled: false, hidden: false,
    src: '', className: '', dataset: {}, type: '', children,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: {}, parentNode: null,
    setAttribute(k, v) { attrs[k] = String(v); if (k === 'id') el.id = String(v); },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    fire(type, event = {}) {
      (listeners[type] || []).forEach((fn) => fn({ target: el, currentTarget: el, preventDefault() {}, ...event }));
    },
    appendChild(child) { child.parentNode = el; children.push(child); return child; },
    removeChild(child) {
      const i = children.indexOf(child);
      if (i >= 0) children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    querySelectorAll: () => [],
    querySelector(sel) {
      const m = sel.match(/^(\w+)\[(\w+)="([^"]+)"\]$/);
      if (!m) return null;
      return children.find((c) => c.tagName === m[1].toUpperCase() && c.getAttribute(m[2]) === m[3]) || null;
    },
    closest: () => null,
  };
  return el;
}

function runAppSeo({ search, elementIds }) {
  const els = {};
  for (const id of elementIds) els[id] = makeEl('div');
  const head = makeEl('head');
  const doc = {
    title: '',
    head,
    getElementById: (id) => els[id] || head.children.find((c) => c.id === id) || null,
    createElement: (tag) => makeEl(tag),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener() {},
  };
  const sandbox = {
    console,
    fetch: (url, opts) => fetch(new URL(String(url), `${BASE}/`), opts),
    URLSearchParams, AbortController,
    setTimeout, clearTimeout, Promise, JSON, Math, String, Number, Array, Map, Object,
    document: doc,
    window: {
      location: { search },
      history: { pushState() {}, replaceState() {} },
      matchMedia: () => ({ matches: false }),
      scrollTo() {},
      addEventListener() {},
    },
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(APP_SRC, sandbox, { filename: 'app.js' });
  return { sandbox, els, head, doc };
}
const INDEX_IDS = ['navGrid', 'searchInput', 'videoGrid', 'paginationBar', 'prevBtn',
  'nextBtn', 'sectionTitle', 'totalBadge', 'pageInfo'];
const PLAY_IDS = ['navGrid', 'playerBox', 'playerFrame', 'playerPoster', 'posterImg',
  'posterTitle', 'episodesSection', 'episodesGrid', 'videoTitle', 'videoMeta', 'videoDesc'];
function headMeta(head, attr, key) {
  const el = head.children.find((c) => c.tagName === 'META' && c.getAttribute(attr) === key);
  return el ? el.getAttribute('content') : null;
}
function headLink(head, rel) {
  const el = head.children.find((c) => c.tagName === 'LINK' && c.getAttribute('rel') === rel);
  return el ? el.getAttribute('href') : null;
}
function headJSONLD(head, id) {
  const el = head.children.find((c) => c.id === id);
  return el ? JSON.parse(el.textContent) : null;
}

console.log(`\n== 6. 动态 SEO：分类页 ==`);
{
  const { els, head, doc } = runAppSeo({ search: '?cat=精品推荐', elementIds: INDEX_IDS });
  await sleep(900);
  check('分类页标题为“精品推荐 - StreamVault”', doc.title === '精品推荐 - StreamVault', doc.title);
  check('分类页描述为“精品推荐最新影片，共 21991 部”',
    headMeta(head, 'name', 'description') === '精品推荐最新影片，共 21991 部',
    headMeta(head, 'name', 'description'));
  check('分类页 canonical 带 cat 参数',
    (headLink(head, 'canonical') || '').includes('index.html?cat=%E7%B2%BE%E5%93%81%E6%8E%A8%E8%8D%90'),
    headLink(head, 'canonical'));
  check('分类页 og:title 与标题一致', headMeta(head, 'property', 'og:title') === '精品推荐 - StreamVault');
  check('分类页 og:url 与 canonical 一致', headMeta(head, 'property', 'og:url') === headLink(head, 'canonical'));
  const ld = headJSONLD(head, 'ld-index');
  check('分类页注入 ItemList JSON-LD', !!ld && ld['@type'] === 'ItemList');
  check('ItemList 有 24 条', !!ld && ld.itemListElement.length === 24, ld ? `${ld.itemListElement.length} 条` : '');
  check('ItemList 首条 url/name 齐全',
    !!ld && /^https:\/\/x\.ftp1\.biz\/play\.html\?id=\d+$/.test(ld.itemListElement[0].url) &&
    typeof ld.itemListElement[0].name === 'string' && ld.itemListElement[0].name.length > 0);
  check('ItemList position 从 1 到 24',
    !!ld && ld.itemListElement.every((it, i) => it.position === i + 1));
}

console.log(`\n== 7. 动态 SEO：搜索页（主线程回退路径） ==`);
{
  const { els, head, doc } = runAppSeo({ search: '', elementIds: INDEX_IDS });
  await sleep(900);
  els.searchInput.value = '绿帽';
  els.searchInput.fire('input');
  await sleep(6000); // 防抖 300ms + 10 个分片顺序扫描（沙箱无 Worker，走回退）
  check('搜索页标题为“搜索：绿帽 - StreamVault”', doc.title === '搜索：绿帽 - StreamVault', doc.title);
  check('搜索页描述含关键词', (headMeta(head, 'name', 'description') || '').includes('绿帽'));
  check('搜索页 canonical 指回首页', headLink(head, 'canonical') === 'https://x.ftp1.biz/');
  const ld = headJSONLD(head, 'ld-index');
  check('搜索页 ItemList 有 24 条', !!ld && ld.itemListElement.length === 24, ld ? `${ld.itemListElement.length} 条` : '');
  check('搜索页首条为已知影片 341795', !!ld && ld.itemListElement[0].url.includes('id=341795'));
}

console.log(`\n== 8. 动态 SEO：播放页 ==`);
{
  const { els, head, doc } = runAppSeo({ search: '?id=341795', elementIds: PLAY_IDS });
  await sleep(900);
  const title = els.videoTitle.textContent;
  check('播放页标题为影片标题 + 后缀', doc.title === `${title} - StreamVault`, doc.title.slice(0, 20));
  check('播放页 og:image 为封面图', (headMeta(head, 'property', 'og:image') || '').startsWith('https://'),
    (headMeta(head, 'property', 'og:image') || '').slice(0, 40));
  check('播放页 canonical 为播放地址', headLink(head, 'canonical') === 'https://x.ftp1.biz/play.html?id=341795',
    headLink(head, 'canonical'));
  check('播放页 og:type 为 video.other', headMeta(head, 'property', 'og:type') === 'video.other');
  check('播放页 Twitter 卡片为大图', headMeta(head, 'name', 'twitter:card') === 'summary_large_image');
  const ld = headJSONLD(head, 'ld-video');
  check('播放页注入 VideoObject JSON-LD', !!ld && ld['@type'] === 'VideoObject');
  check('VideoObject name 与标题一致', !!ld && ld.name === title);
  check('VideoObject uploadDate 为 2026-01-01', !!ld && ld.uploadDate === '2026-01-01', ld?.uploadDate);
  check('VideoObject genre 为分类', !!ld && ld.genre === '精品推荐', ld?.genre);
  check('VideoObject 描述不超过 200 字', !!ld && typeof ld.description === 'string' && ld.description.length <= 200,
    ld ? `${ld.description.length} 字` : '');
  check('VideoObject thumbnailUrl 为封面图', !!ld && typeof ld.thumbnailUrl === 'string' && ld.thumbnailUrl.startsWith('https://'));
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
