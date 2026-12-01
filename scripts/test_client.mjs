// 客户端逻辑冒烟测试：在 vm 沙箱里跑真实的 assets/app.js，
// 用最小 DOM 替身 + 真实 HTTP（本地静态服务）验证首页、搜索、播放三条主流程。
// 用法：
//   python3 -m http.server 8811 --bind 127.0.0.1
//   node scripts/test_client.mjs [http://127.0.0.1:8811]
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.argv[2] || 'http://127.0.0.1:8811';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const APP_SRC = readFileSync(path.join(ROOT, 'assets/app.js'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEl(id) {
  const listeners = {};
  const children = [];
  const el = {
    id, innerHTML: '', textContent: '', value: '', disabled: false, hidden: false,
    src: '', className: '', dataset: {}, type: '', children,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: {},
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    fire(type, event = {}) {
      (listeners[type] || []).forEach((fn) => fn({ target: el, currentTarget: el, preventDefault() {}, ...event }));
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    appendChild(child) { children.push(child); return child; },
    removeAttribute() {},
  };
  return el;
}

function runApp({ search, elementIds, globals }) {
  const els = {};
  for (const id of elementIds) els[id] = makeEl(id);
  const docListeners = {};
  const sandbox = {
    console,
    // 浏览器里相对地址按页面 URL 解析；沙箱里手动拼成绝对地址
    fetch: (url, opts) => fetch(new URL(String(url), BASE + '/'), opts),
    URLSearchParams, AbortController,
    setTimeout, clearTimeout, Promise, JSON, Math, String, Number, Array, Map, Object,
    document: {
      getElementById: (id) => els[id] || null,
      createElement: (tag) => makeEl(tag),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: (type, fn) => { (docListeners[type] ??= []).push(fn); },
    },
    window: {
      location: { search },
      history: { pushState() {}, replaceState() {} },
      matchMedia: () => ({ matches: false }),
      scrollTo() {},
      addEventListener() {},
    },
  };
  if (globals) Object.assign(sandbox, globals);
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(APP_SRC, sandbox, { filename: 'app.js' });
  return { sandbox, els };
}

const INDEX_IDS = ['navGrid', 'searchInput', 'videoGrid', 'paginationBar', 'prevBtn',
  'nextBtn', 'sectionTitle', 'totalBadge', 'pageInfo'];
const PLAY_IDS = ['navGrid', 'playerBox', 'playerFrame', 'playerVideo', 'playerPoster', 'posterImg',
  'posterTitle', 'episodesSection', 'episodesGrid', 'videoTitle', 'videoMeta', 'videoDesc',
  'retryParserBtn', 'directPlayBtn'];

console.log('\n== 场景 A：首页加载 ==');
{
  const { els } = runApp({ search: '', elementIds: INDEX_IDS });
  await sleep(800);
  check('首页渲染出 24 张卡片', (els.videoGrid.innerHTML.match(/video-card/g) || []).length >= 24);
  check('首页包含最新第 1 条（id=341795）', els.videoGrid.innerHTML.includes('play.html?id=341795'));
  check('徽标显示最新发布共 120 部', els.totalBadge.textContent.includes('120'));
  check('导航渲染出分类', els.navGrid.innerHTML.includes('精品推荐'));
}

console.log('\n== 场景 B：搜索「绿帽」==');
{
  const { els } = runApp({ search: '', elementIds: INDEX_IDS });
  await sleep(800);
  els.searchInput.value = '绿帽';
  els.searchInput.fire('input');
  await sleep(4500); // 防抖 300ms + 10 个分片顺序扫描
  check('搜索渲染出结果卡片', els.videoGrid.innerHTML.includes('play.html?id=341795'));
  check('搜索徽标显示 876 部', els.totalBadge.textContent.includes('876'), els.totalBadge.textContent);
  check('搜索分页显示 37 页', els.pageInfo.textContent.includes('37'), els.pageInfo.textContent);
  els.nextBtn.fire('click');
  await sleep(300);
  check('点下一页翻到第 2 页', els.pageInfo.textContent.includes('第 2 /'), els.pageInfo.textContent);
  check('第 2 页仍有卡片', (els.videoGrid.innerHTML.match(/video-card/g) || []).length >= 24);
}

console.log('\n== 场景 C：播放页 id=341795 ==');
{
  const { els } = runApp({ search: '?id=341795', elementIds: PLAY_IDS });
  await sleep(800);
  check('标题正确', els.videoTitle.textContent.startsWith('绿帽男'), els.videoTitle.textContent.slice(0, 12));
  check('简介非空', els.videoDesc.textContent.length > 0);
  check('标签有分类+年份', els.videoMeta.children.length === 2);
  check('选集 1 集', els.episodesGrid.children.length === 1);
  check('未点播放时 iframe 未加载', !els.playerFrame.src);
  check('海报已显示', els.playerPoster.hidden === false);
  els.playerPoster.fire('click');
  check('点海报后 iframe 加载解析器', els.playerFrame.src.startsWith('https://yutujx.com/?url=https://'),
    els.playerFrame.src.slice(0, 60));
}

console.log('\n== 场景 D：播放页 autoplay=1 ==');
{
  const { els } = runApp({ search: '?id=341795&autoplay=1', elementIds: PLAY_IDS });
  await sleep(800);
  check('autoplay=1 时自动加载 iframe', els.playerFrame.src.startsWith('https://yutujx.com/?url='));
}

console.log('\n== 场景 G：播放默认走解析站，直连只在手动点按钮时用（Hls 桩）==');
{
  const hlsCalls = { loadSource: null, attachMedia: null, handlers: {} };
  class FakeHls {
    static isSupported() { return true; }
    loadSource(url) { hlsCalls.loadSource = url; }
    attachMedia(el) { hlsCalls.attachMedia = el; }
    on(event, fn) { hlsCalls.handlers[event] = fn; }
    destroy() {}
  }
  FakeHls.Events = { MANIFEST_PARSED: 'MANIFEST_PARSED', ERROR: 'ERROR' };
  const { els } = runApp({ search: '?id=341795', elementIds: PLAY_IDS, globals: { Hls: FakeHls } });
  await sleep(800);
  let played = false;
  els.playerVideo.play = () => { played = true; };
  els.playerPoster.fire('click');
  check('点海报后走解析站（iframe 加载）',
    els.playerFrame.src.startsWith('https://yutujx.com/?url=https://'), els.playerFrame.src.slice(0, 60));
  check('点海报后不走直连（loadSource 未调用）', hlsCalls.loadSource === null);
  check('解析播放时 video 隐藏', els.playerVideo.hidden === true);
  els.directPlayBtn.fire('click');
  await sleep(100); // ensureHls 是异步 Promise
  check('点「试试直连播放」后走直连（loadSource 拿到 m3u8）',
    typeof hlsCalls.loadSource === 'string' && hlsCalls.loadSource.includes('.m3u8'),
    String(hlsCalls.loadSource).slice(0, 60));
  check('直连时 video 显示', els.playerVideo.hidden === false);
  check('直连时 iframe 藏起', els.playerFrame.hidden === true);
  hlsCalls.handlers['MANIFEST_PARSED']();
  check('清单解析后尝试播放', played);
  els.retryParserBtn.fire('click');
  check('点「重新加载解析」后回到解析站', els.playerFrame.hidden === false);
  check('回到解析站后 iframe 地址带时间戳强制刷新', els.playerFrame.src.includes('&t='));
}

console.log('\n== 场景 H：播放页不再预加载 m3u8（不点就不耗流量）==');
{
  const hlsCalls = { loadSource: null, attachMedia: null, handlers: {} };
  class FakeHls {
    static isSupported() { return true; }
    loadSource(url) { hlsCalls.loadSource = url; }
    attachMedia(el) { hlsCalls.attachMedia = el; }
    on(event, fn) { hlsCalls.handlers[event] = fn; }
    destroy() {}
  }
  FakeHls.Events = { MANIFEST_PARSED: 'MANIFEST_PARSED', ERROR: 'ERROR' };
  const { els } = runApp({ search: '?id=341795', elementIds: PLAY_IDS, globals: { Hls: FakeHls } });
  await sleep(3000); // 旧版这里会触发 1.2 秒预加载；新版什么都不该做
  check('不点海报不缓冲（loadSource 未调用）', hlsCalls.loadSource === null);
  check('不点海报时海报仍显示', els.playerPoster.hidden === false);
  check('不点海报时 iframe 不加载', !els.playerFrame.src);
  els.playerPoster.fire('click');
  check('点海报后走解析站', els.playerFrame.src.startsWith('https://yutujx.com/?url='));
  check('点海报后仍不走直连', hlsCalls.loadSource === null);
}

console.log('\n== 场景 E：播放页 id 不存在 ==');
{
  const { els } = runApp({ search: '?id=999999999', elementIds: PLAY_IDS });
  await sleep(800);
  check('不存在的 id 显示未找到', els.videoTitle.textContent.includes('未找到该影片'));
  check('不存在的 id 不加载 iframe', !els.playerFrame.src);
}

console.log('\n== 场景 F：播放页 id 非法 ==');
{
  const { els } = runApp({ search: '?id=abc', elementIds: PLAY_IDS });
  await sleep(300);
  check('非法 id 显示错误', els.videoTitle.textContent.includes('未指定影片 ID'));
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
