import test from 'node:test';
import assert from 'node:assert/strict';

import { FakeGapi } from '../fixtures/fakeGapi.js';
import { HubManager } from '../../js/modules/hubManager.js';

const HUB_ID = 'HUB_SHEET_ID';
const THREADS_RANGE = "'All Threads'!A:N";
const TOTALS_RANGE = "'Totals'!A1:Z50";

/** Minimal localStorage so the pods snapshot can be exercised. */
function installLocalStorage() {
    const store = new Map();
    globalThis.localStorage = {
        getItem: key => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => store.set(key, String(value)),
        removeItem: key => store.delete(key),
        clear: () => store.clear()
    };
    return () => {
        delete globalThis.localStorage;
    };
}

test('getThreads reads All Threads once and maps Raw URL by ID#', async () => {
    const fake = new FakeGapi({
        values: {
            [THREADS_RANGE]: [
                ['Pod', 'Stylus', 'Thread', 'ID#', 'Player 1', 'Raw URL'],
                ['N I', '1', 'LINK', '1', 'Deck A', 'https://discord.com/channels/1/1'],
                ['N II', '1', 'LINK', '9', 'Deck A', 'https://discord.com/channels/2/2']
            ]
        }
    });
    const restore = fake.install();

    try {
        const hub = new HubManager(HUB_ID, 'Novice I');
        const [first, second] = await Promise.all([hub.getThreads(), hub.getThreads()]);

        assert.equal(first, second);
        assert.equal(first.get(1), 'https://discord.com/channels/1/1');
        assert.equal(first.has(9), false, 'rows from another pod are filtered out');
        assert.equal(fake.callsTo('values.get').length, 1);

        await hub.getThreads();
        assert.equal(fake.callsTo('values.get').length, 1, 'the resolved map is cached');
    } finally {
        restore();
    }
});

test('getThreads falls back to the hyperlink grid read for older hubs', async () => {
    const fake = new FakeGapi({
        values: {
            [THREADS_RANGE]: [
                ['Pod', 'Thread', 'ID#'],
                ['N I', 'LINK', '1']
            ]
        },
        gridData: {
            "'All Threads'!A:D": [
                { values: [{ formattedValue: 'Pod' }, { formattedValue: 'Thread' }, { formattedValue: 'ID#' }] },
                {
                    values: [
                        { formattedValue: 'N I' },
                        { formattedValue: 'LINK', hyperlink: 'https://discord.com/channels/3/3' },
                        { formattedValue: '1' }
                    ]
                }
            ]
        }
    });
    const restore = fake.install();

    try {
        const threads = await new HubManager(HUB_ID, 'Novice I').getThreads();

        assert.equal(threads.get(1), 'https://discord.com/channels/3/3');
        assert.equal(fake.callsTo('spreadsheets.get').length, 1);
        assert.equal(fake.callsTo('spreadsheets.get')[0].params.ranges[0], "'All Threads'!A:D");
    } finally {
        restore();
    }
});

test('getPods reads the bounded Totals range once and saves the snapshot', async () => {
    const restoreStorage = installLocalStorage();
    const fake = new FakeGapi({
        gridData: {
            [TOTALS_RANGE]: [
                {
                    values: [
                        { formattedValue: 'Pod' },
                        { formattedValue: 'Missing Threads' },
                        { formattedValue: 'Total Left' },
                        { formattedValue: 'Discrepancies' },
                        { formattedValue: 'Incompletes' }
                    ]
                },
                {
                    values: [
                        { formattedValue: 'Total' },
                        { formattedValue: '0' },
                        { formattedValue: '0' },
                        { formattedValue: '0' },
                        { formattedValue: '0' },
                        { formattedValue: 'Sheet Link' }
                    ]
                },
                {
                    values: [
                        { formattedValue: 'N I' },
                        { formattedValue: '0' },
                        { formattedValue: '0' },
                        { formattedValue: '2' },
                        { formattedValue: '3' },
                        { formattedValue: 'https://docs.google.com/spreadsheets/d/POD/edit' }
                    ]
                }
            ]
        }
    });
    const restore = fake.install();

    try {
        const hub = new HubManager(HUB_ID);
        const [first, second] = await Promise.all([hub.getPods(), hub.getPods()]);

        assert.equal(first, second);
        assert.deepEqual(first, [{
            podName: 'Novice I',
            discrepancies: 2,
            incompletes: 3,
            sheetLink: 'https://docs.google.com/spreadsheets/d/POD/edit'
        }]);
        assert.equal(fake.callsTo('spreadsheets.get').length, 1);
        assert.equal(fake.callsTo('spreadsheets.get')[0].params.ranges[0], TOTALS_RANGE);

        const saved = new HubManager(HUB_ID).getStoredPods();
        assert.deepEqual(saved.pods, first);
        assert.equal(typeof saved.fetchedAt, 'number');
    } finally {
        restore();
        restoreStorage();
    }
});

test('getStoredPods ignores a snapshot for a different hub', async () => {
    const restoreStorage = installLocalStorage();
    const fake = new FakeGapi({
        gridData: {
            [TOTALS_RANGE]: [
                { values: [{ formattedValue: 'Pod' }, { formattedValue: 'Discrepancies' }, { formattedValue: 'Incompletes' }] },
                { values: [{ formattedValue: 'Total' }, { formattedValue: '0' }, { formattedValue: '0' }, { formattedValue: '0' }, { formattedValue: '0' }, { formattedValue: 'Sheet Link' }] },
                { values: [{ formattedValue: 'N I' }, { formattedValue: '0' }, { formattedValue: '0' }, { formattedValue: '0' }, { formattedValue: '0' }, { formattedValue: 'https://example.com' }] }
            ]
        }
    });
    const restore = fake.install();

    try {
        await new HubManager(HUB_ID).getPods();
        assert.equal(new HubManager('ANOTHER_HUB').getStoredPods(), null);
    } finally {
        restore();
        restoreStorage();
    }
});
