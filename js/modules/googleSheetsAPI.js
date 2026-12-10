import {
    GURU_COLORS,
    guruSheetName,
    colourFromSheetTitle,
    mergedGuruHeader,
    mergedColumnMapping,
    mergedLastColumn,
    GURU_SHEET_ANALYSIS_COLUMN,
    GURU_SHEET_SIGNATURE_COLUMN
} from '../domain/guruColor.js';
import { logger } from '../utils/log.js';

/**
 * Build a Sheets `userEnteredValue` for a cell.
 *
 * Auto-detection only treats a value as numeric when the *whole* trimmed string
 * is a number. `parseFloat` alone would accept a leading number and discard the
 * rest, so a free-text note like "2 mana, wins on turn 5" would be written as
 * `2`. An empty value is written as an empty string rather than NaN.
 */
const NUMERIC_PATTERN = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

function buildUserEnteredValue(valueType, value) {
    switch (valueType) {
        case 'number':
            return { numberValue: parseFloat(value) };
        case 'string':
            return { stringValue: value.toString() };
        case 'formula':
            return { formulaValue: value.toString() };
        case 'boolean':
            return { boolValue: value === 'true' || value === true };
        default: {
            // Auto-detection: only a value that is entirely a number is numeric.
            const str = value == null ? '' : value.toString();
            const trimmed = str.trim();
            if (trimmed !== '' && NUMERIC_PATTERN.test(trimmed)) {
                return { numberValue: parseFloat(trimmed) };
            }
            return { stringValue: str };
        }
    }
}

export class GoogleSheetsAPI {
    constructor(authManager) {
        this.authManager = authManager;
        // Titles and ids do not change during a session; caching the metadata
        // keeps every checked write from re-fetching it. getSheetData() forces a
        // fresh read on each pod load, so the cache cannot outlive a tab change.
        this.metadataCache = new Map();
    }

    /**
     * Ensure the session is authenticated before an API call.
     *
     * Awaits any in-flight token refresh, so a call made from the same gesture
     * that triggered the refresh (a score tap) cannot race it and run against
     * the token the refresh is replacing.
     */
    async _requireAuth() {
        await this.authManager.ensureValidToken?.();
        if (!this.authManager.isLoggedIn()) {
            throw new Error('User not authenticated');
        }
    }

    async getSheetData(spreadsheetId) {
        try {
            await this._requireAuth();

            // A pod load always needs the current sheet list, so force a fresh
            // metadata read instead of trusting the per-write cache.
            const metadata = await this.getSheetMetadata(spreadsheetId, { force: true });

            const metadataSheet = metadata.sheets.find(sheet =>
                sheet.title.toLowerCase() === 'metadata'
            );

            // Only process specific sheets needed for the application
            const requiredSheetNames = ['Deck Notes', ...GURU_COLORS.map(guruSheetName)];
            const sheetsToProcess = metadata.sheets.filter(sheet =>
                requiredSheetNames.some(requiredName =>
                    sheet.title.toLowerCase().includes(requiredName.toLowerCase())
                )
            );

            logger.debug(`Processing sheets: ${sheetsToProcess.map(s => s.title).join(', ')}`);

            // Separate Deck Notes and Guru sheets
            const deckNotesSheet = sheetsToProcess.find(sheet =>
                sheet.title.toLowerCase().includes('deck notes')
            );

            const guruSheets = sheetsToProcess.filter(sheet =>
                !sheet.title.toLowerCase().includes('deck notes')
            );

            const baseGuruSheet = guruSheets.find(sheet =>
                colourFromSheetTitle(sheet.title) === GURU_COLORS[0]
            );
            const metadataRange = metadataSheet ? `'${metadataSheet.title}'!A:C` : null;
            const deckNotesRange = deckNotesSheet ? `'${deckNotesSheet.title}'!A:E` : null;

            const ranges = [];
            if (metadataRange) ranges.push(metadataRange);
            if (deckNotesRange) ranges.push(deckNotesRange);
            if (baseGuruSheet) {
                ranges.push(`'${baseGuruSheet.title}'!A1:C1000`);
                for (const sheet of guruSheets) {
                    ranges.push(`'${sheet.title}'!E1:F1000`);
                }
            }

            // One request for every window the pod needs. Reading them one by
            // one cost five extra round trips on every load and every reload.
            const valuesByRange = await this._batchGetValues(spreadsheetId, ranges);

            const sheetPromises = [];
            if (deckNotesSheet) {
                sheetPromises.push(this.getDeckNotes(
                    spreadsheetId,
                    deckNotesSheet,
                    'A:E',
                    valuesByRange.get(deckNotesRange) || []
                ));
            }
            if (guruSheets.length > 0) {
                sheetPromises.push(this.mergeGuruSheets(spreadsheetId, guruSheets, valuesByRange));
            }

            const allSheetsData = await Promise.all(sheetPromises);

            if (guruSheets.length > 0) {
                const mergedGuruSheet = allSheetsData.find(sheet => sheet.title === 'Merged Gurus');
                if (mergedGuruSheet) {
                    logger.debug(`Merged Guru Sheets: ${mergedGuruSheet.values.length} rows, range ${mergedGuruSheet.range}`);
                    logger.trace('Merged Guru Sheets:', mergedGuruSheet);
                }
            }

            const customMetadata = metadataSheet
                ? await this.getCustomMetadata(
                    spreadsheetId,
                    metadataSheet,
                    valuesByRange.get(metadataRange) || []
                )
                : {};
            if (metadataSheet && Object.keys(customMetadata).length > 0) {
                logger.debug('📋 Found metadata sheet:', customMetadata);
            }

            return {
                spreadsheetId,
                title: metadata.title,
                sheets: allSheetsData,
                metadata: customMetadata
            };
        } catch (error) {
            logger.error('API Error:', error);
            throw new Error(error.message || 'Failed to fetch sheet data');
        }
    }

    /**
     * Read several A1 ranges in one request. The API returns valueRanges in
     * request order; keying by range keeps callers independent of that detail.
     */
    async _batchGetValues(spreadsheetId, ranges) {
        const valuesByRange = new Map();
        if (ranges.length === 0) {
            return valuesByRange;
        }

        const response = await gapi.client.sheets.spreadsheets.values.batchGet({
            spreadsheetId,
            ranges
        });
        const valueRanges = response.result.valueRanges || [];
        ranges.forEach((range, index) => {
            valuesByRange.set(range, valueRanges[index]?.values || []);
        });
        return valuesByRange;
    }

    /**
     * Fetches custom metadata from a "metadata" sheet.
     * The sheet should have rows with structure: [Variable Name, Checkmark, Value]
     * Returns an object with variable names as keys and their values.
     */
    async getCustomMetadata(spreadsheetId, metadataSheet, prefetchedValues = null) {
        try {
            const values = prefetchedValues !== null
                ? prefetchedValues
                : ((await gapi.client.sheets.spreadsheets.values.get({
                    spreadsheetId: spreadsheetId,
                    range: `'${metadataSheet.title}'!A:C`,
                })).result.values || []);
            const metadata = {};

            // Parse each row (skip header if present)
            for (let i = 0; i < values.length; i++) {
                const row = values[i];
                if (row && row.length >= 3) {
                    const variableName = row[0]?.trim();
                    // row[1] is the checkmark - we ignore it
                    const value = row[2]?.trim();

                    // Only add if we have both a variable name and value
                    if (variableName && value) {
                        // Convert to camelCase for consistency (e.g., "Pod Name" -> "podName")
                        const key = variableName
                            .split(' ')
                            .map((word, index) =>
                                index === 0
                                    ? word.toLowerCase()
                                    : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
                            )
                            .join('');

                        metadata[key] = value;
                    }
                }
            }

            return metadata;
        } catch (error) {
            logger.error('API Error (getCustomMetadata):', error);
            // Don't throw - just return empty object if metadata sheet can't be read
            return {};
        }
    }

    async mergeGuruSheets(spreadsheetId, guruSheets, prefetchedValues = null) {
        // Sort sheets into colour order (Red, Blue, Green) so the merge is stable.
        const sortedSheets = [...guruSheets].sort((a, b) =>
            GURU_COLORS.indexOf(colourFromSheetTitle(a.title)) -
            GURU_COLORS.indexOf(colourFromSheetTitle(b.title))
        );

        // Base data (ID, Player 1, Player 2) is shared and lives on the first colour's sheet.
        const baseGuruSheet = sortedSheets.find(
            sheet => colourFromSheetTitle(sheet.title) === GURU_COLORS[0]
        );

        if (!baseGuruSheet) {
            throw new Error('Red Gurus sheet not found');
        }

        const readRange = (range) => {
            if (prefetchedValues) {
                return Promise.resolve(prefetchedValues.get(range) || []);
            }
            return gapi.client.sheets.spreadsheets.values.get({
                spreadsheetId,
                range
            }).then(response => response.result.values || []);
        };

        // Run all queries in parallel for maximum performance
        const allPromises = [
            // Base data query (A:C from the base sheet, excluding outcome column D)
            readRange(`'${baseGuruSheet.title}'!A1:C1000`),
            // Analysis and signature queries for all guru sheets
            ...sortedSheets.map(async (sheet) => {
                const colour = colourFromSheetTitle(sheet.title);
                const values = await readRange(`'${sheet.title}'!E1:F1000`);

                return {
                    colour,
                    sheetId: sheet.sheetId,
                    values
                };
            })
        ];

        // Wait for all queries to complete
        const [baseValues, ...guruResults] = await Promise.all(allPromises);

        // Organize guru results by colour
        const guruData = {};
        guruResults.forEach(result => {
            guruData[result.colour] = {
                sheetId: result.sheetId,
                values: result.values
            };
        });

        // Prepare merged data structure
        const mergedValues = [];

        if (baseValues.length > 0) {
            // Base columns (A:C), then each colour's analysis/signature pair in order.
            const headerRow = [...baseValues[0], ...mergedGuruHeader()];
            mergedValues.push(headerRow);

            // Merge data rows
            for (let i = 1; i < baseValues.length; i++) {
                const baseRow = baseValues[i] || [];
                const mergedRow = [...baseRow];

                // Pad base row to 3 columns if needed
                while (mergedRow.length < 3) {
                    mergedRow.push('');
                }

                // Add analysis and signature from each guru sheet
                for (const colour of GURU_COLORS) {
                    const colourData = guruData[colour];
                    if (colourData && colourData.values[i]) {
                        mergedRow.push(colourData.values[i][0] || ''); // Analysis (column E)
                        mergedRow.push(colourData.values[i][1] || ''); // Signature (column F)
                    } else {
                        mergedRow.push(''); // Empty analysis
                        mergedRow.push(''); // Empty signature
                    }
                }

                mergedValues.push(mergedRow);
            }
        }

        const hidden = sortedSheets.some(sheet => sheet.hidden);

        return {
            title: 'Merged Gurus',
            sheetId: baseGuruSheet.sheetId, // Use the base (Red) Gurus sheet ID as primary
            values: mergedValues,
            range: `'${baseGuruSheet.title}'!A1:${mergedLastColumn()}${mergedValues.length}`,
            majorDimension: 'ROWS',
            columnMapping: this.getMergedGuruColumnMapping(),
            hidden: hidden,
            guruSheetIds: Object.fromEntries(
                GURU_COLORS.map(colour => [
                    colour,
                    sortedSheets.find(sheet => colourFromSheetTitle(sheet.title) === colour)?.sheetId
                ])
            )
        };
    }

    getMergedGuruColumnMapping() {
        return mergedColumnMapping();
    }

    /**
     * Resolve the target sheetId and column index for an update that may be against
     * the merged gurus sheet. The update.col is expected to be 1-indexed for the
     * merged sheet layout. Returns { targetSheetId, targetCol } where targetCol is
     * a 1-indexed column number appropriate for the target sheet.
     */
    resolveTargetForMergedUpdate(update) {
        let targetSheetId = update.sheetId;
        let targetCol = update.col;

        if (update.isMergedGuruUpdate) {
            const columnMapping = this.getMergedGuruColumnMapping();

            // Each colour's merged analysis/signature pair maps back to columns
            // E/F on that colour's own sheet.
            for (const colour of GURU_COLORS) {
                const analysisCol = columnMapping[`${colour}Analysis`] + 1;
                const signatureCol = columnMapping[`${colour}Signature`] + 1;
                if (update.col === analysisCol || update.col === signatureCol) {
                    targetSheetId = update.guruSheetIds[colour];
                    targetCol = update.col === analysisCol
                        ? GURU_SHEET_ANALYSIS_COLUMN
                        : GURU_SHEET_SIGNATURE_COLUMN;
                    return { targetSheetId, targetCol };
                }
            }

            if (update.col <= 3) {
                // Base columns (A:C) go to the first colour's sheet.
                targetSheetId = update.guruSheetIds[GURU_COLORS[0]];
                targetCol = update.col;
            }
        }

        return { targetSheetId, targetCol };
    }

    getColumnMapping(sheetTitle) {
        if (sheetTitle.toLowerCase().includes('deck notes')) {
            // Real Deck Notes sheets have five columns:
            // Decklists | Goldfish Clock | Signature | Notes | Additional Notes.
            // "Signature" is the goldfish signature, not a guru signature.
            return {
                decklists: 0,      // Column A
                clock: 1,          // Column B
                signature: 2,      // Column C
                notes: 3,          // Column D
                additionalNotes: 4 // Column E
            };
        } else {
            // Guru sheets (Red Gurus, Blue Gurus, Green Gurus)
            return {
                id: 0,             // Column A
                player1: 1,        // Column B
                player2: 2,        // Column C
                guruAnalysis: GURU_SHEET_ANALYSIS_COLUMN - 1,   // Column E
                guruSignature: GURU_SHEET_SIGNATURE_COLUMN - 1  // Column F
            };
        }
    }

    /**
     * Fetches the data from the Deck Notes sheet for the given spreadsheet ID.
     * Returns an object with title, sheetId, values, range, majorDimension, and columnMapping.
     */
    async getDeckNotes(spreadsheetId, deckNotesSheet, range = 'A:E', prefetchedValues = null) {
        try {
            const values = prefetchedValues !== null
                ? prefetchedValues
                : ((await gapi.client.sheets.spreadsheets.values.get({
                    spreadsheetId: spreadsheetId,
                    range: `'${deckNotesSheet.title}'!${range}`,
                })).result.values || []);

            return {
                title: deckNotesSheet.title,
                sheetId: deckNotesSheet.sheetId,
                values,
                range: `'${deckNotesSheet.title}'!${range}`,
                majorDimension: 'ROWS',
                columnMapping: this.getColumnMapping(deckNotesSheet.title)
            };
        } catch (error) {
            logger.error('API Error (getDeckNotes):', error);
            throw new Error(error.message || 'Failed to fetch Deck Notes sheet');
        }
    }

    async updateSheetData(spreadsheetId, updates) {
        try {
            await this._requireAuth();

            logger.trace('📝 Updating sheet data:', {
                spreadsheetId,
                updates: updates.updates.map(u => ({
                    sheetId: u.sheetId,
                    row: u.row,
                    col: u.col,
                    value: u.value,
                    valueType: u.valueType || 'auto-detected'
                }))
            });

            const requests = updates.updates.map(update => {
                // Handle merged guru sheet updates by routing to appropriate individual sheet
                let targetSheetId = update.sheetId;
                let targetCol = update.col;

                // Resolve target sheet/column for merged guru updates
                const resolved = this.resolveTargetForMergedUpdate(update);
                targetSheetId = resolved.targetSheetId;
                targetCol = resolved.targetCol;

                const userEnteredValue = buildUserEnteredValue(update.valueType, update.value);

                return {
                    updateCells: {
                        start: {
                            sheetId: targetSheetId,
                            rowIndex: update.row - 1,
                            columnIndex: targetCol - 1
                        },
                        rows: [{
                            values: [{
                                userEnteredValue: userEnteredValue
                            }]
                        }],
                        fields: 'userEnteredValue'
                    }
                };
            });

            const response = await gapi.client.sheets.spreadsheets.batchUpdate({
                spreadsheetId,
                resource: {
                    requests: requests
                }
            });

            logger.trace('✅ Sheet update successful:', {
                updatedCells: updates.updates.length,
                responseReplies: response.result.replies?.length || 0
            });

            return {
                success: true,
                updatedCells: updates.updates.length,
                response: response.result
            };
        } catch (error) {
            logger.error('API Error:', error);
            throw new Error(error.message || 'Failed to update sheet data');
        }
    }

    async checkedUpdateSheetData(spreadsheetId, updates) {
        try {
            await this._requireAuth();

            logger.trace('🔒 Performing checked update:', {
                spreadsheetId,
                updates: updates.updates.map(u => ({
                    sheetId: u.sheetId,
                    row: u.row,
                    col: u.col,
                    value: u.value,
                    expectedValue: u.expectedValue,
                    valueType: u.valueType || 'auto-detected'
                }))
            });

            // First, get current values to verify they match expected values
            const valuesToCheck = [];
            for (const update of updates.updates) {
                let targetSheetId = update.sheetId;
                let targetCol = update.col;
                let targetRow = update.row;

                // Resolve merged target mapping for consistency
                const resolved = this.resolveTargetForMergedUpdate(update);
                targetSheetId = resolved.targetSheetId;
                targetCol = resolved.targetCol;

                valuesToCheck.push({
                    originalUpdate: update,
                    targetSheetId,
                    targetRow,
                    targetCol
                });
            }

            // Get all sheet metadata once
            const metadata = await this.getSheetMetadata(spreadsheetId);

            // Build A1 ranges and map to checks
            const ranges = [];
            const checkToRange = [];
            for (const check of valuesToCheck) {
                const targetSheet = metadata.sheets.find(s => s.sheetId === check.targetSheetId);
                if (!targetSheet) {
                    throw new Error(`Target sheet with ID ${check.targetSheetId} not found`);
                }
                const columnLetter = String.fromCharCode(65 + check.targetCol - 1); // A=65
                const cellRange = `'${targetSheet.title}'!${columnLetter}${check.targetRow}`;
                ranges.push(cellRange);
                checkToRange.push({check, cellRange});
            }

            // Batch get all values
            const batchResponse = await gapi.client.sheets.spreadsheets.values.batchGet({
                spreadsheetId,
                ranges: ranges
            });

            // Map results back to checks
            const checkResults = checkToRange.map((item, idx) => {
                const valueArr = batchResponse.result.valueRanges[idx]?.values;
                const currentValue = valueArr && valueArr[0] && valueArr[0][0]
                    ? valueArr[0][0].toString()
                    : '';
                const expectedValue = item.check.originalUpdate.expectedValue || '';
                return {
                    update: item.check.originalUpdate,
                    currentValue,
                    expectedValue,
                    matches: currentValue === expectedValue,
                    targetSheetId: item.check.targetSheetId,
                    targetCol: item.check.targetCol,
                    targetRow: item.check.targetRow
                };
            });

            // Only proceed with updates that pass the check
            const passedChecks = checkResults.filter(result => result.matches);
            const failedChecks = checkResults.filter(result => !result.matches);

            // Proceed with the update using the existing updateSheetData logic for passing updates only
            const updateRequests = passedChecks.map(result => {
                const update = result.update;
                const userEnteredValue = buildUserEnteredValue(update.valueType, update.value);
                return {
                    updateCells: {
                        start: {
                            sheetId: result.targetSheetId,
                            rowIndex: result.targetRow - 1,
                            columnIndex: result.targetCol - 1
                        },
                        rows: [{
                            values: [{
                                userEnteredValue: userEnteredValue
                            }]
                        }],
                        fields: 'userEnteredValue'
                    }
                };
            });

            let response = null;
            if (updateRequests.length > 0) {
                response = await gapi.client.sheets.spreadsheets.batchUpdate({
                    spreadsheetId,
                    resource: {
                        requests: updateRequests
                    }
                });
            }

            logger.debug('✅ Checked sheet update complete:', {
                updatedCells: updateRequests.length,
                skippedCells: failedChecks.length,
                responseReplies: response?.result?.replies?.length || 0
            });

            return {
                success: true,
                updatedCells: updateRequests.length,
                skippedCells: failedChecks.length,
                skipped: failedChecks.map(check => ({
                    row: check.targetRow,
                    col: check.targetCol,
                    expectedValue: check.expectedValue,
                    currentValue: check.currentValue
                })),
                response: response?.result
            };

        } catch (error) {
            logger.error('Checked API Error:', error);
            throw new Error(error.message || 'Failed to perform checked update');
        }
    }

    async getSheetMetadata(spreadsheetId, { force = false } = {}) {
        if (!force && this.metadataCache.has(spreadsheetId)) {
            return this.metadataCache.get(spreadsheetId);
        }

        try {
            await this._requireAuth();

            const response = await gapi.client.sheets.spreadsheets.get({
                spreadsheetId,
                fields: 'properties.title,sheets.properties'
            });

            const metadata = {
                title: response.result.properties.title,
                spreadsheetId: spreadsheetId,
                sheets: response.result.sheets.map(sheet => ({
                    title: sheet.properties.title,
                    sheetId: sheet.properties.sheetId,
                    gridProperties: sheet.properties.gridProperties,
                    hidden: !!sheet.properties.hidden
                }))
            };
            this.metadataCache.set(spreadsheetId, metadata);
            return metadata;
        } catch (error) {
            logger.error('API Error:', error);
            throw new Error(error.message || 'Failed to fetch sheet metadata');
        }
    }

    async batchUpdate(spreadsheetId, requests) {
        try {
            await this._requireAuth();

            const response = await gapi.client.sheets.spreadsheets.batchUpdate({
                spreadsheetId,
                resource: {
                    requests: requests
                }
            });

            return {
                success: true,
                response: response.result
            };
        } catch (error) {
            logger.error('API Error:', error);
            throw new Error(error.message || 'Failed to perform batch update');
        }
    }

    /**
     * Unhides the Red, Blue, and Green Guru sheets in the spreadsheet.
     * Returns a promise that resolves when the operation is complete.
    */
    async unhideGuruSheets(spreadsheetId) {
        await this._requireAuth();
        // Get all sheet metadata
        const metadata = await this.getSheetMetadata(spreadsheetId);
        // Only match exact Guru sheet names (case-insensitive)
        const guruSheetNames = GURU_COLORS.map(guruSheetName);
        const guruSheets = metadata.sheets.filter(sheet =>
            guruSheetNames.some(name => sheet.title.trim().toLowerCase() === name.toLowerCase())
        );
        if (guruSheets.length === 0) {
            throw new Error('No Guru sheets found to unhide');
        }
        // Build requests to unhide each sheet
        const requests = guruSheets.map(sheet => ({
            updateSheetProperties: {
                properties: {
                    sheetId: sheet.sheetId,
                    hidden: false
                },
                fields: 'hidden'
            }
        }));
        // Send batch update
        const response = await this.batchUpdate(spreadsheetId, requests);
        // Keep the cached metadata in step: these entries are the cache's own
        // objects, so the next checked write sees the sheets as visible.
        guruSheets.forEach(sheet => { sheet.hidden = false; });
        return response;
    }

    /**
     * Clear a single cell's value using the Sheets API `spreadsheets.values.clear` endpoint.
     * spreadsheetId - the ID of the spreadsheet
     * targetSheetId - the numeric sheetId (not title) to identify which sheet to clear
     * row, col - 1-indexed coordinates of the cell to clear
     */
    /**
     * Clear a single cell's value.
     * Usage:
     *  - clearCell(spreadsheetId, updateObject) where updateObject is the same
     *    shape used in updateSheetData (must include isMergedGuruUpdate, col, row, sheetId, guruSheetIds)
     */
    /**
     * Clear a single cell's value using an update-like object.
     * clearCell(spreadsheetId, updateObject)
     * updateObject must include: row, col or isMergedGuruUpdate+col+guruSheetIds, sheetId
     */
    async clearCell(spreadsheetId, update) {
        try {
            await this._requireAuth();

            if (!update || typeof update !== 'object') {
                throw new Error('clearCell requires an update object');
            }

            if (!update.row) {
                throw new Error('Update object must include row');
            }

            // Use helper to resolve merged updates; otherwise, use provided sheetId and col
            const resolved = this.resolveTargetForMergedUpdate(update);
            const targetSheetId = resolved.targetSheetId;
            const col = resolved.targetCol;
            const row = update.row;

            const metadata = await this.getSheetMetadata(spreadsheetId);
            const targetSheet = metadata.sheets.find(s => s.sheetId === targetSheetId);
            if (!targetSheet) {
                throw new Error(`Target sheet with ID ${targetSheetId} not found`);
            }

            const columnLetter = String.fromCharCode(65 + col - 1);
            const range = `'${targetSheet.title}'!${columnLetter}${row}`;

            const response = await gapi.client.sheets.spreadsheets.values.clear({
                spreadsheetId,
                range,
                resource: {}
            });

            return {
                success: true,
                range,
                response: response.result
            };
        } catch (error) {
            logger.error('API Error (clearCell):', error);
            throw new Error(error.message || 'Failed to clear cell');
        }
    }

    /**
     * Clear several cells in one request. `updates` is the same shape used by
     * `clearCell`, one entry per cell. The ranges are resolved (merged-guru
     * coordinates included) and sent as a single `values.batchClear`, so a bulk
     * unclaim is one round trip rather than one per match.
     */
    async clearCells(spreadsheetId, updates) {
        try {
            await this._requireAuth();

            if (!Array.isArray(updates) || updates.length === 0) {
                throw new Error('clearCells requires at least one update');
            }

            for (const update of updates) {
                if (!update || typeof update !== 'object' || !update.row) {
                    throw new Error('Every clearCells update must include row');
                }
            }

            const metadata = await this.getSheetMetadata(spreadsheetId);

            const ranges = updates.map(update => {
                const resolved = this.resolveTargetForMergedUpdate(update);
                const targetSheet = metadata.sheets.find(s => s.sheetId === resolved.targetSheetId);
                if (!targetSheet) {
                    throw new Error(`Target sheet with ID ${resolved.targetSheetId} not found`);
                }
                const columnLetter = String.fromCharCode(65 + resolved.targetCol - 1);
                return `'${targetSheet.title}'!${columnLetter}${update.row}`;
            });

            const response = await gapi.client.sheets.spreadsheets.values.batchClear({
                spreadsheetId,
                resource: { ranges }
            });

            return {
                success: true,
                ranges,
                response: response.result
            };
        } catch (error) {
            logger.error('API Error (clearCells):', error);
            throw new Error(error.message || 'Failed to clear cells');
        }
    }
}
