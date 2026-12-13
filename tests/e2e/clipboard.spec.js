import { test, expect } from '@playwright/test';

import { installStubs, sampleSpreadsheet } from './stubs.js';

const POD_URL = 'https://docs.google.com/spreadsheets/d/POD_SHEET_ID/edit';

/**
 * The thread modal's copy buttons are the app's only clipboard write path.
 * They matter on Firefox too, where the async clipboard API is available but
 * stricter about focus and permissions than Chromium.
 *
 * Chromium needs an explicit clipboard grant for `readText`; Playwright's
 * Firefox rejects that grant but allows the read after a user gesture, so the
 * test grants only on Chromium and reads the real clipboard on both.
 */
async function isolateNetwork(page) {
    await page.route('**/apis.google.com/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
    await page.route('**/accounts.google.com/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
    await page.route('**/openidconnect.googleapis.com/**', route => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ email: 'alice@example.com' })
    }));
    await page.route('**/api.scryfall.com/**', route => route.fulfill({ contentType: 'application/json', body: '{}' }));
}

async function openThreadModal(page) {
    await page.getByRole('button', { name: /sign in with google/i }).click();
    await expect(page.locator('#sheet-url')).toBeVisible();

    await page.locator('#sheet-url').fill(POD_URL);
    await page.locator('#load-sheet-btn').click();
    await expect(page.locator('#sheet-editor')).toBeVisible();

    await page.locator('.create-thread-btn').click();
    await expect(page.locator('.thread-modal')).toBeVisible();
}

test.describe('Thread modal clipboard', () => {
    test('each copy button writes its own text to the clipboard', async ({ page, context, browserName }) => {
        if (browserName === 'chromium') {
            await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        }

        await isolateNetwork(page);
        await installStubs(page, {
            spreadsheet: sampleSpreadsheet(),
            preferences: { guruSignature: 'alice', recentPods: [], recentHubs: [] }
        });
        await page.goto('/index.html');
        await openThreadModal(page);

        const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
        const threadText = await page.locator('.thread-text-area').inputValue();
        const title = await page.locator('.thread-modal-header h3').textContent();
        const writeup = await page.locator('.writeup-command').textContent();

        // The thread button also selects the textarea before writing; the other
        // two copy their own strings directly.
        await page.locator('.copy-thread-btn').click();
        await expect(page.locator('.copy-thread-btn')).toHaveClass(/copy-success/);
        expect(await readClipboard()).toBe(threadText);

        await page.locator('.copy-title-btn').click();
        await expect(page.locator('.copy-title-btn')).toHaveClass(/copy-success/);
        expect(await readClipboard()).toBe(title);

        await page.locator('.copy-writeup-btn').click();
        await expect(page.locator('.copy-writeup-btn')).toHaveClass(/copy-success/);
        expect(await readClipboard()).toBe(writeup);
    });
});
