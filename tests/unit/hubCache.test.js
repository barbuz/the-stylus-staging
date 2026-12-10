import test from 'node:test';
import assert from 'node:assert/strict';

import {
    HUB_PODS_CACHE_VERSION,
    MAX_CACHED_HUBS,
    getCachedPods,
    parseHubPodsCache,
    serializeHubPodsCache,
    setCachedPods
} from '../../js/domain/hubCache.js';

function pod(name) {
    return {
        podName: name,
        discrepancies: 0,
        incompletes: 0,
        sheetLink: `https://docs.google.com/spreadsheets/d/${name}/edit`
    };
}

test('parseHubPodsCache tolerates absent, malformed and stale shapes', () => {
    const empty = { version: HUB_PODS_CACHE_VERSION, entries: {} };

    assert.deepEqual(parseHubPodsCache(null), empty);
    assert.deepEqual(parseHubPodsCache(''), empty);
    assert.deepEqual(parseHubPodsCache('not json'), empty);
    assert.deepEqual(parseHubPodsCache('{"version":99,"entries":{}}'), empty);
    assert.deepEqual(parseHubPodsCache('{"version":1,"entries":[]}'), empty);
});

test('a cache round-trips through serialisation', () => {
    const cache = setCachedPods(parseHubPodsCache(null), 'HUB', [pod('Novice I')], 1000);
    const restored = parseHubPodsCache(serializeHubPodsCache(cache));

    assert.deepEqual(getCachedPods(restored, 'HUB'), {
        pods: [pod('Novice I')],
        fetchedAt: 1000
    });
});

test('getCachedPods returns null for an unknown or malformed hub', () => {
    const cache = { version: HUB_PODS_CACHE_VERSION, entries: {} };
    assert.equal(getCachedPods(cache, 'MISSING'), null);
    assert.equal(getCachedPods(null, 'MISSING'), null);

    const malformed = {
        version: HUB_PODS_CACHE_VERSION,
        entries: {
            HUB: { fetchedAt: 1000, pods: [{ podName: 'X', discrepancies: '2', incompletes: 0 }] }
        }
    };
    assert.equal(getCachedPods(malformed, 'HUB'), null);
});

test('setCachedPods keeps the most recently fetched hubs', () => {
    let cache = parseHubPodsCache(null);
    for (let i = 0; i < MAX_CACHED_HUBS + 2; i++) {
        cache = setCachedPods(cache, `HUB_${i}`, [pod(`Pod ${i}`)], i);
    }

    assert.equal(Object.keys(cache.entries).length, MAX_CACHED_HUBS);
    assert.equal(cache.entries.HUB_0, undefined);
    assert.equal(cache.entries.HUB_1, undefined);
    assert.ok(cache.entries[`HUB_${MAX_CACHED_HUBS + 1}`]);
});

test('setCachedPods replaces one hub without dropping the others', () => {
    let cache = setCachedPods(parseHubPodsCache(null), 'A', [pod('Novice I')], 10);
    cache = setCachedPods(cache, 'B', [pod('Aspirant I')], 20);
    cache = setCachedPods(cache, 'A', [pod('Novice II')], 30);

    assert.deepEqual(getCachedPods(cache, 'A').pods, [pod('Novice II')]);
    assert.deepEqual(getCachedPods(cache, 'B').pods, [pod('Aspirant I')]);
});
