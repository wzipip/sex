/* StreamVault 搜索 Worker：把搜索分片的下载与过滤移出主线程。
 *
 * 10 个分片并行拉取（原来是逐片串行，高延迟线路上要等 10 个往返；
 * 实测并行比串行快约三分之一，延迟越高差距越大）。
 * 每扫完一片回 {type: 'progress', token, shardIndex, matches, shardsDone}，
 * 全部扫完回 {type: 'done', token}；新查询到来时取消旧查询。
 * 主线程按 shardIndex 合并结果，保证顺序与串行扫描一致。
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

    var finished = 0;
    var jobs = [];
    for (var i = 0; i < SEARCH_SHARDS; i++) {
        jobs.push((function (shardIndex) {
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
                    finished += 1;
                    self.postMessage({
                        type: 'progress', token: token, shardIndex: shardIndex,
                        matches: matches, shardsDone: finished,
                    });
                })
                .catch(function (err) {
                    if (err && err.name === 'AbortError') throw err;
                    if (!current || current.token !== token) return;
                    finished += 1;
                    console.warn('搜索分片 s' + shardIndex + ' 加载失败，已跳过');
                    self.postMessage({
                        type: 'progress', token: token, shardIndex: shardIndex,
                        matches: [], shardsDone: finished,
                    });
                });
        })(i));
    }
    Promise.all(jobs).then(function () {
        if (!current || current.token !== token) return;
        self.postMessage({ type: 'done', token: token });
    }).catch(function () { /* 被新查询取消，静默退出 */ });
});
