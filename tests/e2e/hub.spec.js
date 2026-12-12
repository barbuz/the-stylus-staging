import { test, expect } from '@playwright/test';

import {
    installStubs,
    mergeSpreadsheets,
    realHubSpreadsheet,
    realPodSpreadsheet
} from './stubs.js';

const POD_ID = 'REAL_POD_ID';
const POD_URL = `https://docs.google.com/spreadsheets/d/${POD_ID}/edit`;
const HUB_ID = 'HUB_ID';
const HUB_URL = `https://docs.google.com/spreadsheets/d/${HUB_ID}/edit`;
const HUB_CACHE_KEY = 'hub_pods_cache';
const SAVED_POD_NAME = 'Novice II (saved)';

async function isolateNetwork(page) {
    await page.route('**/apis.google.com/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
    await page.route('**/accounts.google.com/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
    await page.route('**/openidconnect.googleapis.com/**', route => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ email: 'guru@example.com' })
    }));
    await page.route('**/api.scryfall.com/**', route => route.fulfill({ contentType: 'application/json', body: '{}' }));
}

/** A recent-hub record pointing at the modelled hub. */
function recentHub() {
    const now = Date.now();
    return {
        spreadsheetId: HUB_ID,
        title: 'Novice Hub',
        url: HUB_URL,
        lastAccessed: now,
        dateAdded: now
    };
}

/** Seed the saved pod list the home screen paints before the refresh lands. */
async function seedHubCache(page) {
    await page.addInitScript(({ key, hubId, podName }) => {
        localStorage.setItem(key, JSON.stringify({
            version: 1,
            entries: {
                [hubId]: {
                    fetchedAt: Date.now() - 60 * 60 * 1000,
                    pods: [{
                        podName,
                        discrepancies: 0,
                        incompletes: 0,
                        sheetLink: 'https://docs.google.com/spreadsheets/d/REAL_POD_ID/edit'
                    }]
                }
            }
        }));
    }, { key: HUB_CACHE_KEY, hubId: HUB_ID, podName: SAVED_POD_NAME });
}

async function signIn(page) {
    await page.getByRole('button', { name: /sign in with google/i }).click();
    await expect(page.locator('#app-content')).toBeVisible();
}

test.describe('monthly hub loading', () => {
    test('shows saved pods with per-tile spinners and clears them when the refresh lands', async ({ page }) => {
        await isolateNetwork(page);

        const spreadsheet = mergeSpreadsheets(
            realPodSpreadsheet(),
            realHubSpreadsheet({
                pods: [
                    ['N II', '0', '0', '0', '0', '0', '0', '0', '0', '0', 'https://docs.google.com/spreadsheets/d/REAL_POD_ID/edit', 'N II', '', ''],
                    ['A I', '0', '0', '0', '0', '0', '0', '0', '0', '0', 'https://docs.google.com/spreadsheets/d/A_POD/edit', 'A I', '', '']
                ]
            })
        );

        await installStubs(page, {
            spreadsheet,
            deferHub: true,
            preferences: {
                guruSignature: 'Oophies',
                recentPods: [],
                recentHubs: [recentHub()]
            }
        });
        await seedHubCache(page);
        await page.goto('/index.html');
        await signIn(page);

        // The saved list paints while the network read is still held open,
        // with each tile showing its own spinner instead of a shifting banner.
        await expect(page.locator('.recent-hub-item').first()).toHaveClass(/expanded/);
        await expect(page.locator('.hub-pod-name')).toHaveText([SAVED_POD_NAME]);
        await expect(page.locator('.hub-pod-item .hub-pods-spinner')).toHaveCount(1);
        await expect(page.locator('.hub-pod-item')).toHaveAttribute('aria-busy', 'true');
        await expect(page.locator('.hub-pods-refresh-status')).toHaveCount(0);

        await page.evaluate(() => window.__stylus.resolveHub());

        await expect(page.locator('.hub-pods-spinner')).toHaveCount(0);
        await expect(page.locator('.hub-pod-item[aria-busy]')).toHaveCount(0);
        await expect(page.locator('.hub-pod-name')).toHaveText(['Novice II', 'Aspirant I']);
    });

    test('keeps saved pods and marks them stale when the refresh fails', async ({ page }) => {
        await isolateNetwork(page);

        await installStubs(page, {
            spreadsheet: mergeSpreadsheets(realPodSpreadsheet(), realHubSpreadsheet()),
            failHub: true,
            preferences: {
                guruSignature: 'Oophies',
                recentPods: [],
                recentHubs: [recentHub()]
            }
        });
        await seedHubCache(page);
        await page.goto('/index.html');
        await signIn(page);

        await expect(page.locator('.hub-pod-name')).toHaveText([SAVED_POD_NAME]);
        await expect(page.locator('.hub-pods-spinner')).toHaveCount(0);
        await expect(page.locator('.hub-pod-stale-indicator')).toHaveCount(1);
        await expect(page.locator('.hub-pod-stale-indicator')).toHaveAttribute(
            'title',
            /Could not refresh — showing saved data/
        );
    });

    test('reads All Threads from the Raw URL column once', async ({ page }) => {
        await isolateNetwork(page);

        await installStubs(page, {
            spreadsheet: mergeSpreadsheets(realPodSpreadsheet(), realHubSpreadsheet()),
            preferences: {
                guruSignature: 'Oophies',
                recentPods: [],
                recentHubs: [recentHub()]
            }
        });
        await page.goto('/index.html');
        await signIn(page);

        await page.locator('#sheet-url').fill(POD_URL);
        await page.locator('#load-sheet-btn').click();
        await expect(page.locator('#sheet-editor')).toBeVisible();

        await expect(page.locator('.discord-icon-link')).toHaveAttribute(
            'href',
            'https://discord.com/channels/3/4'
        );

        const requests = await page.evaluate(() => window.__stylus.getRequests());
        const threadReads = requests.filter(request =>
            request.kind === 'values.get' && request.params.range === "'All Threads'!A:N"
        );
        expect(threadReads).toHaveLength(1);

        const totalsReads = requests.filter(request =>
            request.kind === 'spreadsheets.get' &&
            (request.params.ranges || []).includes("'Totals'!A1:Z50")
        );
        expect(totalsReads).toHaveLength(1);
    });
});
