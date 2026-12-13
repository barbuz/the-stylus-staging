import {
    REAL_POD_SHEET_IDS, realPodGuruCells, realDeckNotesRows, realMetadataRows
} from '../fixtures/realPod.js';

/**
 * Browser-side stub for the external services The Stylus depends on.
 *
 * Injected with page.addInitScript, so it exists before any app module runs.
 * It replaces Google (gapi / GIS / userinfo), Google Drive appData and Scryfall
 * card images, letting the real application code run end to end with no network
 * access and no Google account.
 *
 * Rather than re-implementing GoogleSheetsAPI's orchestration, the stub models
 * a spreadsheet as cells. The app therefore exercises its genuine parsing,
 * merging and update paths; tests only choose the starting cells.
 *
 * Tests drive this through window.__stylus.
 */
export async function installStubs(page, { spreadsheet, preferences = null, deferHub = false, failHub = false } = {}) {
    await page.addInitScript(({ seededSpreadsheet, seededPreferences, seededDeferHub, seededFailHub }) => {
        const state = {
            spreadsheet: seededSpreadsheet,
            requests: [],
            batchUpdates: [],
            preferences: seededPreferences,
            // When true, sheet reads are held open so a test can observe what
            // the screen shows while a hub refresh is still running.
            deferHub: seededDeferHub,
            // When true, sheet reads reject so a test can observe the failure cue.
            failHub: seededFailHub,
            pendingHub: [],
            tokenRequests: 0,
            deferToken: false,
            pendingToken: null,
            // When set, the next token request reports this non-OAuth failure
            // through the token client's error_callback instead of resolving.
            tokenError: null,
            // When true, a token request does nothing at all — the popup opens
            // but never reports back (the installed-app hang).
            tokenSilent: false,
            // When true, the next token request opens a real popup window and
            // returns a token when its Allow button is clicked.
            tokenPopup: false
        };

        // Replace the service worker with an inert fake. The real worker's
        // controllerchange handler used to reload the page mid-test; the fake
        // lets a test dispatch that event deliberately and prove the app does
        // not reload under an open sign-in popup.
        const swListeners = new Map();
        const fakeServiceWorker = {
            controller: null,
            addEventListener(type, handler) {
                const handlers = swListeners.get(type) || [];
                handlers.push(handler);
                swListeners.set(type, handlers);
            },
            removeEventListener(type, handler) {
                const handlers = swListeners.get(type) || [];
                swListeners.set(type, handlers.filter(h => h !== handler));
            },
            register() {
                return Promise.resolve({
                    scope: '/',
                    addEventListener() {},
                    installing: null,
                    waiting: null,
                    active: null
                });
            }
        };
        try {
            Object.defineProperty(Navigator.prototype, 'serviceWorker', {
                configurable: true,
                get: () => fakeServiceWorker
            });
        } catch (e) {
            // Non-configurable in some engines; the app then behaves as if the
            // browser has no service worker support.
        }

        const ok = (result) => Promise.resolve({ result });
        const cellKey = (row, col) => `${row}:${col}`;

        // Resolve now, or hold the response until resolveHub() is called.
        function maybeDefer(produce) {
            if (state.failHub) {
                return Promise.reject(new Error('Hub read failed'));
            }
            if (!state.deferHub) {
                return ok(produce());
            }
            return new Promise(resolve => {
                state.pendingHub.push(() => resolve({ result: produce() }));
            });
        }

        function sheetByTitle(title) {
            return state.spreadsheet.sheets.find(s => s.title === title);
        }
        function sheetById(id) {
            return state.spreadsheet.sheets.find(s => s.sheetId === id);
        }

        // Parsed columns are 0-based (A=0); cell keys are 1-based sheet
        // coordinates, so callers must add 1 when looking a cell up.
        function parseRange(range) {
            // Accepts "A:C", "A1:C1000", "E1:F1000" (the range part after "!").
            const match = /^([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?$/.exec(range);
            if (!match) return null;
            return {
                startCol: match[1].charCodeAt(0) - 65,
                startRow: match[2] ? parseInt(match[2], 10) : 1,
                endCol: (match[3] || match[1]).charCodeAt(0) - 65,
                endRow: match[4] ? parseInt(match[4], 10) : null
            };
        }

        function parseA1(range) {
            const match = /^'([^']+)'!(.+)$/.exec(range);
            if (!match) return null;
            const parsed = parseRange(match[2]);
            return parsed ? { ...parsed, title: match[1] } : null;
        }

        function readGrid(sheet, range) {
            const parsed = parseRange(range);
            if (!parsed) return [];

            const occupied = Object.keys(sheet.cells)
                .map(key => parseInt(key.split(':')[0], 10))
                .filter(row => row > 0);
            const maxRow = occupied.length ? Math.max(...occupied) : 0;
            const endRow = parsed.endRow === null ? maxRow : parsed.endRow;

            const grid = [];
            for (let row = parsed.startRow; row <= Math.min(endRow, maxRow); row++) {
                const cells = [];
                for (let col = parsed.startCol; col <= parsed.endCol; col++) {
                    cells.push(sheet.cells[cellKey(row, col + 1)] ?? '');
                }
                grid.push(cells);
            }
            // The Sheets API trims trailing all-empty rows.
            while (grid.length && grid[grid.length - 1].every(v => v === '')) grid.pop();
            return grid;
        }

        // Grid data (the shape spreadsheets.get returns) carries formattedValue
        // per populated cell; the app only asks for that and hyperlink.
        function readRowData(sheet, range) {
            const parsed = parseRange(range);
            if (!parsed) return [];

            const occupied = Object.keys(sheet.cells)
                .map(key => parseInt(key.split(':')[0], 10))
                .filter(row => row > 0);
            const maxRow = occupied.length ? Math.max(...occupied) : 0;
            const endRow = parsed.endRow === null ? maxRow : Math.min(parsed.endRow, maxRow);

            const rowData = [];
            for (let row = parsed.startRow; row <= endRow; row++) {
                const values = [];
                for (let col = parsed.startCol; col <= parsed.endCol; col++) {
                    const cell = sheet.cells[cellKey(row, col + 1)];
                    values.push(cell === undefined || cell === ''
                        ? {}
                        : { formattedValue: String(cell) });
                }
                rowData.push({ values });
            }
            while (rowData.length && rowData[rowData.length - 1].values.every(v => v.formattedValue === undefined)) {
                rowData.pop();
            }
            return rowData;
        }

        const sheetsApi = {
            spreadsheets: {
                get: (params) => {
                    state.requests.push({ kind: 'spreadsheets.get', params });
                    return maybeDefer(() => {
                        if (Array.isArray(params.ranges) && params.ranges.length) {
                            const parsed = parseA1(params.ranges[0]);
                            const sheet = parsed && sheetByTitle(parsed.title);
                            if (!sheet) return { sheets: [] };
                            return {
                                properties: { title: state.spreadsheet.title },
                                sheets: [{
                                    properties: {
                                        title: sheet.title,
                                        sheetId: sheet.sheetId,
                                        gridProperties: { rowCount: 1000, columnCount: 26 },
                                        hidden: !!sheet.hidden
                                    },
                                    data: [{ rowData: readRowData(sheet, params.ranges[0].split('!')[1]) }]
                                }]
                            };
                        }
                        return {
                            properties: { title: state.spreadsheet.title },
                            sheets: state.spreadsheet.sheets.map(s => ({
                                properties: {
                                    title: s.title,
                                    sheetId: s.sheetId,
                                    gridProperties: { rowCount: 1000, columnCount: 26 },
                                    hidden: !!s.hidden
                                }
                            }))
                        };
                    });
                },
                values: {
                    get: (params) => {
                        state.requests.push({ kind: 'values.get', params });
                        return maybeDefer(() => {
                            const parsed = parseA1(params.range);
                            const sheet = parsed && sheetByTitle(parsed.title);
                            return {
                                values: sheet ? readGrid(sheet, params.range.split('!')[1]) : [],
                                range: params.range,
                                majorDimension: 'ROWS'
                            };
                        });
                    },
                    batchGet: (params) => {
                        state.requests.push({ kind: 'values.batchGet', params });
                        return ok({
                            valueRanges: params.ranges.map(range => {
                                const parsed = parseA1(range);
                                const sheet = parsed && sheetByTitle(parsed.title);
                                return {
                                    range,
                                    values: sheet ? readGrid(sheet, range.split('!')[1]) : []
                                };
                            })
                        });
                    },
                    clear: (params) => {
                        state.requests.push({ kind: 'values.clear', params });
                        const parsed = parseA1(params.range);
                        const sheet = parsed && sheetByTitle(parsed.title);
                        if (sheet) delete sheet.cells[cellKey(parsed.startRow, parsed.startCol + 1)];
                        return ok({ clearedRange: params.range });
                    },
                    batchClear: (params) => {
                        state.requests.push({ kind: 'values.batchClear', params });
                        const ranges = params.resource.ranges || [];
                        for (const range of ranges) {
                            const parsed = parseA1(range);
                            const sheet = parsed && sheetByTitle(parsed.title);
                            if (sheet) delete sheet.cells[cellKey(parsed.startRow, parsed.startCol + 1)];
                        }
                        return ok({ clearedRanges: ranges });
                    }
                },
                batchUpdate: (params) => {
                    state.batchUpdates.push(params);
                    for (const request of params.resource.requests || []) {
                        // Sheet property changes (e.g. unhideGuruSheets) must take
                        // effect on the modelled sheet, or the gate cannot hand
                        // off to analysis.
                        if (request.updateSheetProperties) {
                            const props = request.updateSheetProperties.properties || {};
                            const sheet = sheetById(props.sheetId);
                            if (sheet && typeof props.hidden === 'boolean') {
                                sheet.hidden = props.hidden;
                            }
                            continue;
                        }
                        const update = request.updateCells;
                        if (!update) continue;
                        const sheet = sheetById(update.start.sheetId);
                        if (!sheet) continue;
                        const value = update.rows[0].values[0].userEnteredValue;
                        const raw = value.numberValue ?? value.stringValue ?? value.formulaValue ?? value.boolValue ?? '';
                        sheet.cells[cellKey(update.start.rowIndex + 1, update.start.columnIndex + 1)] = String(raw);
                    }
                    return ok({ replies: (params.resource.requests || []).map(() => ({})) });
                }
            }
        };

        window.__stylus = {
            getCell(title, row, col) {
                const sheet = sheetByTitle(title);
                return sheet ? (sheet.cells[cellKey(row, col)] ?? null) : null;
            },
            getRequests: () => state.requests.slice(),
            getBatchUpdates: () => state.batchUpdates.slice(),
            // Hold sheet reads open, then release them, so a test can observe
            // the stale-data cue while a hub refresh is in flight.
            resolveHub: () => {
                state.deferHub = false;
                const pending = state.pendingHub;
                state.pendingHub = [];
                pending.forEach(respond => respond());
            },
            getPreferences: () => state.preferences,
            getTokenRequests: () => state.tokenRequests,
            // Hold the next token response until `resolveToken` is called, so a
            // test can prove what waits on an in-flight refresh.
            deferTokenResponse: () => { state.deferToken = true; },
            resolveToken: () => {
                state.deferToken = false;
                const respond = state.pendingToken;
                state.pendingToken = null;
                if (respond) respond();
            },
            // Make the next token request report a non-OAuth failure, so a test
            // can prove the login screen recovers from a blocked/closed popup.
            failNextToken: (type = 'popup_closed') => { state.tokenError = type; },
            // Make token requests do nothing, so a test can prove the backstop
            // releases the button when the popup never reports back.
            silenceToken: () => { state.tokenSilent = true; },
            // Open a real popup window for the next token request; its Allow
            // button returns a token through the client callback.
            popupToken: () => { state.tokenPopup = true; },
            // Fire the controllerchange event the app listens for, so a test
            // can prove a new worker does not reload the page.
            dispatchControllerChange: () => {
                (swListeners.get('controllerchange') || []).forEach(handler => handler(new Event('controllerchange')));
            },
            reset() { state.requests = []; state.batchUpdates = []; }
        };

        window.gapi = {
            load(_name, opts) {
                if (opts && opts.callback) opts.callback();
            },
            client: {
                init: () => ok({}),
                setToken: () => {},
                sheets: sheetsApi,
                drive: {
                    files: {
                        list: () => ok({ files: state.preferences ? [{ id: 'PREF_FILE_ID' }] : [] }),
                        get: () => Promise.resolve({ body: JSON.stringify(state.preferences || {}) })
                    }
                },
                request: (params) => {
                    // The app saves preferences with a PATCH whose body is the
                    // JSON document; record it so tests can assert on the
                    // persisted shape.
                    if (params && params.method === 'PATCH' && typeof params.body === 'string') {
                        try {
                            state.preferences = JSON.parse(params.body);
                        } catch (e) {
                            // Ignore malformed bodies; the app never sends one.
                        }
                    }
                    return ok({ id: 'PREF_FILE_ID' });
                }
            }
        };

        window.google = {
            accounts: {
                oauth2: {
                    // Resolving immediately with a token mirrors a user who has
                    // already consented; no real popup is ever opened. Requests
                    // are counted so a test can prove a refresh did (or did not)
                    // happen without one.
                    initTokenClient: (opts) => ({
                        requestAccessToken() {
                            state.tokenRequests++;
                            if (state.tokenSilent) {
                                // The popup opened but never reports back.
                                return;
                            }
                            if (state.tokenError) {
                                const type = state.tokenError;
                                state.tokenError = null;
                                if (typeof opts.error_callback === 'function') {
                                    opts.error_callback({ type });
                                }
                                return;
                            }
                            if (state.tokenPopup) {
                                state.tokenPopup = false;
                                // A real popup window, so the test exercises the
                                // opener/callback path the app depends on rather
                                // than resolving the token in place.
                                const popup = window.open('', 'stylus-oauth-popup', 'width=480,height=600');
                                if (!popup) {
                                    if (typeof opts.error_callback === 'function') {
                                        opts.error_callback({ type: 'popup_failed_to_open' });
                                    }
                                    return;
                                }
                                popup.document.title = 'Mock Google sign-in';
                                popup.document.body.innerHTML =
                                    '<h1>Mock Google sign-in</h1><button id="allow">Allow</button>';
                                popup.document.getElementById('allow').addEventListener('click', () => {
                                    if (opts && typeof opts.callback === 'function') {
                                        opts.callback({ access_token: 'test-access-token', expires_in: 3600 });
                                    }
                                    // Let the click action finish before closing.
                                    setTimeout(() => popup.close(), 0);
                                });
                                return;
                            }
                            const respond = () => {
                                if (opts && typeof opts.callback === 'function') {
                                    opts.callback({ access_token: 'test-access-token', expires_in: 3600 });
                                }
                            };
                            // A test can hold the token response open to observe
                            // what waits on the refresh (e.g. a write made by the
                            // same tap that triggered it).
                            if (state.deferToken) {
                                state.pendingToken = respond;
                            } else {
                                respond();
                            }
                        }
                    }),
                    revoke: () => {}
                }
            }
        };

        // Stub card images so Scryfall is never contacted. Overriding Image#src
        // makes every card "load" instantly.
        Object.defineProperty(window.Image.prototype, 'src', {
            configurable: true,
            set(value) {
                this.setAttribute('data-src', value);
                if (typeof this.onload === 'function') setTimeout(() => this.onload(), 0);
            },
            get() {
                return this.getAttribute('data-src');
            }
        });
    }, { seededSpreadsheet: spreadsheet, seededPreferences: preferences, seededDeferHub: deferHub, seededFailHub: failHub });
}

/** Build a spreadsheet payload from a compact sheet description. */
export function makeSpreadsheet({ title = 'Test Pod', sheets }) {
    return {
        title,
        sheets: sheets.map(sheet => ({
            title: sheet.title,
            sheetId: sheet.sheetId,
            hidden: !!sheet.hidden,
            cells: sheet.cells || {}
        }))
    };
}

/**
 * Build a cell map for a sheet from a 2D array of values, using 1-based
 * coordinates. Row 1 is typically the header row.
 */
export function cellsFromRows(rows) {
    const cells = {};
    rows.forEach((row, rowIndex) => {
        row.forEach((value, colIndex) => {
            if (value !== '' && value !== null && value !== undefined) {
                cells[`${rowIndex + 1}:${colIndex + 1}`] = String(value);
            }
        });
    });
    return cells;
}

/** A standard pod: Red/Blue/Green Gurus plus a Deck Notes sheet. */
export function sampleSpreadsheet() {
    const guruHeader = ['ID', 'Player 1', 'Player 2', 'Result', 'Analysis', 'Signature'];

    // Columns: ID, Player 1, Player 2, Result, Analysis, Signature
    // Row 1 is claimed by alice but unscored, so it is the first match to do.
    // Row 3 is unclaimed, exercising the claim flow.
    const redRows = [
        guruHeader,
        ['1', 'Deck A', 'Deck B', '1', '', 'alice'],
        ['2', 'Deck A', 'Deck C', '0', '0', 'alice'],
        ['3', 'Deck D', 'Deck E', '', '', ''],
        ['4', 'Deck D', 'Deck F', '0.5', '0.5', 'alice']
    ];
    const blueRows = [
        guruHeader,
        ['1', 'Deck A', 'Deck B', '1', '', 'bob'],
        ['2', 'Deck A', 'Deck C', '', '', ''],
        ['3', 'Deck D', 'Deck E', '', '', ''],
        ['4', 'Deck D', 'Deck F', '0', '0', 'bob']
    ];
    const greenRows = [
        guruHeader,
        ['1', 'Deck A', 'Deck B', '1', '1', 'carol'],
        ['2', 'Deck A', 'Deck C', '', '', ''],
        ['3', 'Deck D', 'Deck E', '', '', ''],
        ['4', 'Deck D', 'Deck F', '0.5', '0.5', 'carol']
    ];

    return makeSpreadsheet({
        sheets: [
            {
                title: 'Deck Notes',
                sheetId: 44,
                cells: cellsFromRows([
                    ['Decklists', 'Goldfish Clock', 'Goldfish Signature', 'Notes', 'Additional Notes'],
                    ['Deck A | Card | Card', '5', 'goldfish1', 'note', ''],
                    ['Deck D | Card | Card', '7', '', '', '']
                ])
            },
            { title: 'Red Gurus', sheetId: 111, cells: cellsFromRows(redRows) },
            { title: 'Blue Gurus', sheetId: 222, cells: cellsFromRows(blueRows) },
            { title: 'Green Gurus', sheetId: 333, cells: cellsFromRows(greenRows) }
        ]
    });
}

/**
 * The real pod, seeded at its true 13-column width.
 *
 * Unlike sampleSpreadsheet(), every guru sheet here is A:M, matching the live
 * workbook. The app only ever reads A:C and E:F, so the extra columns exist to
 * prove that reading a genuine sheet works and to make any future range drift
 * visible. The Deck Notes header is the real one ("Signature", not "Goldfish
 * Signature"), and the metadata sheet is headerless.
 */
export function realPodSpreadsheet({ guruHidden = false } = {}) {
    return makeSpreadsheet({
        title: 'Novice I',
        sheets: [
            {
                title: 'Deck Notes',
                sheetId: REAL_POD_SHEET_IDS.deckNotes,
                cells: cellsFromRows(realDeckNotesRows())
            },
            { title: 'Red Gurus', sheetId: REAL_POD_SHEET_IDS.red, hidden: guruHidden, cells: realPodGuruCells('red') },
            { title: 'Blue Gurus', sheetId: REAL_POD_SHEET_IDS.blue, hidden: guruHidden, cells: realPodGuruCells('blue') },
            { title: 'Green Gurus', sheetId: REAL_POD_SHEET_IDS.green, hidden: guruHidden, cells: realPodGuruCells('green') },
            { title: 'metadata', sheetId: REAL_POD_SHEET_IDS.metadata, hidden: true, cells: cellsFromRows(realMetadataRows()) }
        ]
    });
}

/**
 * The monthly hub, modelled the way the live sheet stores it.
 *
 * Totals has the real two-row header (Sheet Link spans rows 1-2) and one row
 * per pod. All Threads has a Raw URL column (N) holding the Discord link as
 * plain text, which is what lets the app read it with values.get instead of
 * grid data over the sheet's styled 1,754-row extent.
 */
export function realHubSpreadsheet({ pods = null, threads = null } = {}) {
    const totalsRows = [
        ['Pod', 'Missing Threads', 'Total Left', 'Discrepancies', 'Incompletes', 'R', 'B', 'G', 'Total Done', 'Total Threads', 'Sheet Link', 'Stylus Link', 'Double Check', ''],
        ['Total', '0', '0', '0', '0', '0', '0', '0', '0', '0', 'Bonus Sheet Link', 'Bonus Stylus Link'],
        ...(pods || [
            ['N II', '0', '0', '0', '0', '0', '0', '0', '0', '0', 'https://docs.google.com/spreadsheets/d/POD_SHEET_ID/edit', 'N II', '', ''],
            ['N I', '0', '0', '0', '0', '0', '0', '0', '0', '0', '', '', '', '']
        ])
    ];
    const threadRows = [
        ['Pod', 'Stylus', 'Thread', 'ID#', 'Player 1 (On the Play)', 'Player 2 (On the Draw)', 'Outcome', 'Red Analysis', 'Red Guru', 'Blue Analysis', 'Blue Guru', 'Green Analysis', 'Green Guru', 'Raw URL'],
        ...(threads || [
            ['N II', '1', 'LINK', '1', 'Deck A', 'Deck B', '1', '1', 'alice', '1', 'bob', '1', 'carol', 'https://discord.com/channels/1/2'],
            ['N I', '1', 'LINK', '1', 'Deck A', 'Deck B', '1', '1', 'alice', '1', 'bob', '1', 'carol', 'https://discord.com/channels/3/4']
        ])
    ];

    return makeSpreadsheet({
        title: 'Guru Hub',
        sheets: [
            { title: 'Totals', sheetId: 900, cells: cellsFromRows(totalsRows) },
            { title: 'All Threads', sheetId: 901, cells: cellsFromRows(threadRows) }
        ]
    });
}

/**
 * Combine modelled spreadsheets into one. The stub does not key sheets by
 * spreadsheet id, so a pod and its hub can live in the same model.
 */
export function mergeSpreadsheets(...spreadsheets) {
    return makeSpreadsheet({
        title: spreadsheets[0]?.title || 'Test Pod',
        sheets: spreadsheets.flatMap(sheet => sheet.sheets)
    });
}
