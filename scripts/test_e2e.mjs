// StreamVault 端到端测试（Node 18+，零依赖）。
// 用法：先在仓库根目录起静态服务，再跑测试：
//   python3 -m http.server 8811 --bind 127.0.0.1
//   node scripts/test_e2e.mjs [http://127.0.0.1:8811]
// 覆盖：首页数据、分类页、搜索分片、播放流程（分桶→分片→详情）、
// 禁止项扫描（旧大文件、广告脚本、内联事件处理）、体积统计。
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const BASE = process.argv[2] || 'http://127.0.0.1:8811';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let passed = 0;
let failed = 0;
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}
function assertEq(name, actual, expected) {
  check(name, actual === expected, `实际=${actual}，期望=${expected}`);
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}
async function fetchJSON(url) {
  return JSON.parse(await fetchText(url));
}
const md5 = (s) => createHash('md5').update(s, 'utf8').digest('hex').slice(0, 10);
const gz = (buf) => gzipSync(buf).length;

console.log(`\n== 1. 静态资源 ==`);
for (const p of ['index.html', 'play.html', 'assets/app.js', 'assets/style.css',
  'assets/search-worker.js', 'sw.js', 'favicon.svg', 'robots.txt', '404.html',
  '.nojekyll', 'sitemap.xml', 'sitemap-index.xml', 'sitemaps/sitemap-pages.xml']) {
  try {
    const res = await fetch(`${BASE}/${p}`);
    check(`GET /${p}`, res.ok, `HTTP ${res.status}`);
  } catch (e) { check(`GET /${p}`, false, String(e)); }
}

console.log(`\n== 2. 分类与列表 ==`);
const categories = await fetchJSON(`${BASE}/data/categories.json`);
assertEq('categories 条数', categories.length, 26);
const catTotal = categories.slice(1).reduce((a, c) => a + c.count, 0);
assertEq('分类 count 合计', catTotal, 163013);
check('slug 均为 md5(name) 前 10 位',
  categories.slice(1).every((c) => c.slug === md5(c.name)));
check('categories.json 无 files 字段', !('files' in categories[0]));

const latest = await fetchJSON(`${BASE}/data/cat_latest_p1.json`);
assertEq('最新发布第 1 页条数', latest.length, 24);
check('列表条目为 [id,title,pic,category,year] 数组',
  latest.every((r) => Array.isArray(r) && r.length === 5));
assertEq('最新第 1 条 id', latest[0][0], 341795);

const cat1 = categories[1]; // 精品推荐
const catPage1 = await fetchJSON(`${BASE}/data/cat_${cat1.slug}_p1.json`);
assertEq(`分类「${cat1.name}」第 1 页条数`, catPage1.length, 24);
const catPage2 = await fetchJSON(`${BASE}/data/cat_${cat1.slug}_p2.json`);
assertEq(`分类「${cat1.name}」第 2 页条数`, catPage2.length, 24);
check('第 1/2 页 id 不重复',
  new Set([...catPage1, ...catPage2].map((r) => r[0])).size === 48);

console.log(`\n== 3. 搜索分片 ==`);
const shards = [];
for (let i = 0; i < 10; i++) shards.push(await fetchJSON(`${BASE}/data/search/s${i}.json`));
const shardTotal = shards.reduce((a, s) => a + s.length, 0);
assertEq('10 个搜索分片总数', shardTotal, 163013);
check('搜索条目为 [id,title,ci,year] 数组',
  shards.every((s) => s.every((r) => Array.isArray(r) && r.length === 4)));
const query = '绿帽';
const hits = shards.flat().filter((r) => String(r[1]).toLowerCase().includes(query));
check(`搜索「${query}」有结果`, hits.length > 0, `${hits.length} 部`);
check('搜索命中包含已知影片 341795', hits.some((r) => r[0] === 341795));
const hit341795 = hits.find((r) => r[0] === 341795);
assertEq('命中标题与列表一致', hit341795[1], latest[0][1]);
check('命中分类下标可解码', categories[hit341795[2]]?.name === '精品推荐');

console.log(`\n== 4. 播放流程（分桶 → 分片行 → 详情分片） ==`);
for (const id of [341795, 341794, 110338]) {
  const bucket = await fetchJSON(`${BASE}/data/lookup/l${Math.floor(id / 1000)}.json`);
  const idx = bucket.m[String(id)];
  check(`id=${id} 分桶可定位`, idx != null);
  const rows = await fetchJSON(`${BASE}/data/${bucket.f[idx]}`);
  const row = rows.find((r) => r[0] === id);
  check(`id=${id} 分片行存在`, !!row, row ? row[1].slice(0, 12) : '');
  const detail = await fetchJSON(`${BASE}/data/detail/d${Math.floor(id / 500)}.json`);
  const det = detail.find((r) => r[0] === id);
  check(`id=${id} 详情存在且有选集`, !!det && Array.isArray(det[2]) && det[2].length > 0,
    det ? `${det[2].length} 集，首集 ${det[2][0][0]}` : '');
  check(`id=${id} 选集地址为 http(s)`, !!det && det[2].every((ep) => /^https?:\/\//.test(ep[1])));
}
// 查不到的 id：分桶里没有该 key（前端据此直接报错，不再全站扫描）
const missingBucket = await fetchJSON(`${BASE}/data/lookup/l341.json`);
check('不存在的 id 在分桶里无记录', missingBucket.m['999999999'] == null);

console.log(`\n== 5. 禁止项扫描 ==`);
const htmlJs = ['index.html', 'play.html', 'assets/app.js', 'assets/style.css']
  .map((p) => [p, readFileSync(path.join(ROOT, p), 'utf8')]);
for (const needle of ['search_index.json', 'vod_lookup.json', 'giriudog', 'onclick', 'onerror', 'oninput']) {
  const found = htmlJs.filter(([, t]) => t.includes(needle)).map(([p]) => p);
  check(`无残留 ${needle}`, found.length === 0, found.join(',') || '干净');
}
for (const p of ['index.html', 'play.html']) {
  const text = readFileSync(path.join(ROOT, p), 'utf8');
  check(`${p} 含 CSP meta`, text.includes('Content-Security-Policy'));
  check(`${p} 无内联 <script>`, !/<script(?![^>]*src=)/.test(text));
  check(`${p} 无内联 style 属性`, !/ style=/.test(text));
}

console.log(`\n== 6. 体积（原始 / gzip 后） ==`);
async function sizeOf(url) {
  const buf = Buffer.from(await fetchText(url), 'utf8');
  return [buf.length, gz(buf)];
}
const [catRaw, catGz] = await sizeOf(`${BASE}/data/categories.json`);
const [chunkRaw, chunkGz] = await sizeOf(`${BASE}/data/cat_latest_p1.json`);
const [s0Raw, s0Gz] = await sizeOf(`${BASE}/data/search/s0.json`);
const [lkRaw, lkGz] = await sizeOf(`${BASE}/data/lookup/l341.json`);
const [dtRaw, dtGz] = await sizeOf(`${BASE}/data/detail/d683.json`);
const searchTotalRaw = shards.reduce((a, s) => a + Buffer.byteLength(JSON.stringify(s)), 0);
console.log(`  categories.json      ${catRaw} B / gzip ${catGz} B`);
console.log(`  列表分片 1 页       ${chunkRaw} B / gzip ${chunkGz} B`);
console.log(`  搜索分片 s0         ${s0Raw} B / gzip ${s0Gz} B（10 片合计约 ${(searchTotalRaw / 1e6).toFixed(1)} MB 原始）`);
console.log(`  lookup 分桶 l341    ${lkRaw} B / gzip ${lkGz} B`);
console.log(`  详情分片 d683       ${dtRaw} B / gzip ${dtGz} B`);
console.log(`  首页首次数据量      约 ${((catRaw + chunkRaw) / 1024).toFixed(1)} KB 原始 / ${((catGz + chunkGz) / 1024).toFixed(1)} KB gzip`);
console.log(`  播放页数据量        约 ${((lkRaw + chunkRaw + dtRaw) / 1024).toFixed(1)} KB 原始 / ${((lkGz + chunkGz + dtGz) / 1024).toFixed(1)} KB gzip`);

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
