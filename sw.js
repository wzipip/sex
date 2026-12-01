/* StreamVault Service Worker（必须放在根目录才能控制全站）。
 *
 * 缓存策略：
 * - /assets/* 与 data/*.json：Cache First（命中直接返回，后台再拉新版更新缓存，
 *   下次访问即用新版；数据分片每天才变一次，首屏几乎零等待）。
 * - HTML 导航：Network First，离线时返回缓存的首页。
 * - 跨域请求（缩略图、解析器）直接透传，不缓存。
 * 缓存名带版本号，发版时改名即自动清理旧缓存。
 */
var CACHE_NAME = 'streamvault-v5';
var CORE = ['/', 'index.html', 'assets/style.css', 'assets/app.js'];

self.addEventListener('install', function (event) {
    event.waitUntil(
        caches.open(CACHE_NAME).then(function (cache) {
            return cache.addAll(CORE);
        }).then(function () {
            return self.skipWaiting();
        })
    );
});

self.addEventListener('activate', function (event) {
    event.waitUntil(
        caches.keys().then(function (keys) {
            return Promise.all(keys.filter(function (k) { return k !== CACHE_NAME; })
                .map(function (k) { return caches.delete(k); }));
        }).then(function () {
            return self.clients.claim();
        })
    );
});

self.addEventListener('fetch', function (event) {
    var req = event.request;
    if (req.method !== 'GET') return;
    var url = new URL(req.url);
    if (url.origin !== self.location.origin) return; /* 跨域透传，不缓存 */
    var path = url.pathname.replace(/^\//, '');

    if (path.indexOf('assets/') === 0 || path.indexOf('data/') === 0) {
        /* Cache First + 后台更新：命中直接返回，同时拉新版写缓存 */
        event.respondWith(
            caches.match(req).then(function (cached) {
                var network = fetch(req).then(function (res) {
                    if (res && res.ok) {
                        var copy = res.clone();
                        caches.open(CACHE_NAME).then(function (cache) {
                            cache.put(req, copy);
                        });
                    }
                    return res;
                }).catch(function () { return cached; });
                return cached || network;
            })
        );
        return;
    }

    if (req.mode === 'navigate' || path === '' || path.slice(-5) === '.html') {
        /* Network First：在线取最新版，离线返回缓存的首页 */
        event.respondWith(
            fetch(req).then(function (res) {
                if (res && res.ok) {
                    var copy = res.clone();
                    caches.open(CACHE_NAME).then(function (cache) {
                        cache.put(req, copy);
                    });
                }
                return res;
            }).catch(function () {
                return caches.match(req).then(function (cached) {
                    return cached || caches.match('index.html');
                });
            })
        );
    }
});
