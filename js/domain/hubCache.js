/**
 * Persisted snapshot of a hub's pod list.
 *
 * The home screen renders this snapshot immediately and refreshes it in the
 * background, so opening a month's hub does not wait on the hub spreadsheet.
 * The shape is versioned because it is stored in localStorage and may outlive
 * a release that changes the pod record.
 */

export const HUB_PODS_CACHE_VERSION = 1;
export const MAX_CACHED_HUBS = 10;

function emptyCache() {
    return { version: HUB_PODS_CACHE_VERSION, entries: {} };
}

/** Parse the stored JSON, discarding anything not in the current shape. */
export function parseHubPodsCache(raw) {
    if (!raw) {
        return emptyCache();
    }
    try {
        const parsed = JSON.parse(raw);
        if (
            !parsed ||
            parsed.version !== HUB_PODS_CACHE_VERSION ||
            typeof parsed.entries !== 'object' ||
            parsed.entries === null ||
            Array.isArray(parsed.entries)
        ) {
            return emptyCache();
        }
        return { version: HUB_PODS_CACHE_VERSION, entries: parsed.entries };
    } catch {
        return emptyCache();
    }
}

function isPodRecord(pod) {
    return pod !== null &&
        typeof pod === 'object' &&
        typeof pod.podName === 'string' &&
        (pod.sheetLink === null || pod.sheetLink === undefined || typeof pod.sheetLink === 'string') &&
        typeof pod.discrepancies === 'number' &&
        typeof pod.incompletes === 'number';
}

/** The saved pods for one hub, or null when absent or malformed. */
export function getCachedPods(cache, hubId) {
    const entry = cache?.entries?.[hubId];
    if (
        !entry ||
        !Array.isArray(entry.pods) ||
        typeof entry.fetchedAt !== 'number' ||
        !entry.pods.every(isPodRecord)
    ) {
        return null;
    }
    return { pods: entry.pods, fetchedAt: entry.fetchedAt };
}

/** Return a new cache with this hub's pods recorded, pruning the oldest hubs. */
export function setCachedPods(cache, hubId, pods, fetchedAt) {
    const entries = { ...(cache?.entries || {}) };
    entries[hubId] = { pods, fetchedAt };

    const kept = Object.entries(entries)
        .sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)
        .slice(0, MAX_CACHED_HUBS);

    return { version: HUB_PODS_CACHE_VERSION, entries: Object.fromEntries(kept) };
}

export function serializeHubPodsCache(cache) {
    return JSON.stringify(cache);
}
