/* StreamVault 搜索 Worker：把搜索分片的下载与过滤移出主线程。
 *
 * 原来 17MB 分片的 JSON.parse 在主线程跑，会卡住页面渲染数秒；
 * 现在由 Worker 按顺序逐片拉取 s0..s9 并过滤，主线程只负责渲染。
 *
 * 协议：主线程发 {type: 'search', query, token}；
 * Worker 每扫完一片回 {type: 'progress', token, matches, shardsDone}，
 * 全部扫完回 {type: 'done', token}；新查询到来时取消旧查询。
 * Worker 不可用时主线程回退到原有逻辑（runSearchMainThread）。
 *
 * 注意：Worker 里相对地址是相对本脚本（/assets/ 下）解析的，
 * 所以用本脚本位置推导出站点根目录，再拼分片地址。
 */
var SEARCH_SHARDS = 10;
var SITE_ROOT = new URL('..', self.location.href).href;
var current = null;

self.addEventListener('message', function (e) {
    var data = e.data || {};
    if (data.type !== 'search') return;
    if (current) current.controller.abort();
    var controller = new AbortController();
    var token = data.token;
    var query = String(data.query || '').toLowerCase();
    current = { controller: controller, token: token };

    var chain = Promise.resolve();
    for (var i = 0; i < SEARCH_SHARDS; i++) {
        chain = chain.then((function (shardIndex) {
            return function () {
                if (!current || current.token !== token) return;
                return fetch(SITE_ROOT + 'data/search/s' + shardIndex + '.json',
                    { signal: controller.signal })
                    .then(function (res) {
                        if (!res.ok) throw new Error('HTTP ' + res.status);
                        return res.json();
                    })
                    .then(function (shard) {
                        if (!current || current.token !== token) return;
                        var matches = [];
                        for (var j = 0; j < shard.length; j++) {
                            if (String(shard[j][1]).toLowerCase().indexOf(query) !== -1) {
                                matches.push(shard[j]);
                            }
                        }
                        self.postMessage({
                            type: 'progress', token: token,
                            matches: matches, shardsDone: shardIndex + 1,
                        });
                    })
                    .catch(function (err) {
                        if (err && err.name === 'AbortError') throw err;
                        console.warn('搜索分片 s' + shardIndex + ' 加载失败，已跳过');
                    });
            };
        })(i));
    }
    chain.then(function () {
        if (!current || current.token !== token) return;
        self.postMessage({ type: 'done', token: token });
    }).catch(function () { /* 被新查询取消，静默退出 */ });
});
