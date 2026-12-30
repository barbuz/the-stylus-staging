/**
 * Analysis actions.
 *
 * Owns the write/score workflows for the scoring screen: setting an analysis,
 * claiming / unclaiming a match, claiming a whole deck or its inverses,
 * clearing a result, refreshing in the background and saving a deck-notes
 * field. Each action mutates the controller's session state and asks the
 * controller to re-render, so the controller stays a thin wiring layer.
 *
 * The controller is passed as `host`; this class reads its state and calls its
 * render helpers rather than keeping its own copy.
 */
import {
    calculateOutcomeFromAnalyses,
    getGuruAnalysisValues,
    getAnalysisLabel
} from '../domain/analyses.js';
import {
    getCurrentColorAnalysis,
    getCurrentColorSignature,
    setColourAnalysis,
    setColourSignature
} from '../domain/guruColor.js';
import { findInverseRows, findMyIncompleteRows } from '../domain/matchRows.js';
import { logger } from '../utils/log.js';

// The deck-info field names used by the edit buttons -> deckNotes columnMap keys.
const DECK_INFO_COLUMNS = {
    clock: 'goldfishClock',
    notes: 'notes',
    additionalNotes: 'additionalNotes'
};

export class AnalysisActions {
    constructor(host) {
        this.host = host;
        // Coalesce concurrent reloads: a fetch already in flight must not win a
        // race with the user, and only the last requested position should land.
        this._reloadInFlight = null;
        this._reloadRequested = false;
        this._reloadPreservePosition = true;
    }

    get state() {
        return this.host.state;
    }

    get mergedGuruSheetIds() {
        return this.state.sheetData.sheets.find(s => s.title === 'Merged Gurus')?.guruSheetIds;
    }

    async setAnalysis(value) {
        const host = this.host;
        const state = this.state;
        if (state.rowIndex >= state.rows.length) return;

        const currentRow = state.currentRow;

        try {
            host.uiController.showStatus('Saving guru analysis...', 'loading');

            const analysisColIndex = host.getCurrentGuruColIndex('analysis');

            await host.writer.writeAnalysis({
                spreadsheetId: state.spreadsheetId,
                sheetId: currentRow.sheetId,
                row: currentRow.originalRowIndex,
                col: analysisColIndex,
                value,
                guruSheetIds: this.mergedGuruSheetIds
            });

            setColourAnalysis(currentRow, state.guruColor, value.toString());
            currentRow.outcomeValue = calculateOutcomeFromAnalyses(...getGuruAnalysisValues(currentRow));

            host.view.highlightAnalysisButton(value);
            // Update the row's outputs from local state now; reload() would only
            // do it once its re-fetch returns, a visible delay after a score.
            await host.refreshCurrentRow();

            host.uiController.showStatus(`Analysis saved: ${getAnalysisLabel(value)}`, 'success');

            if (host.isAnalysisComplete()) {
                host.showCompletionMessage();
                return;
            }

            host.reload();
        } catch (error) {
            logger.error('Error saving analysis:', error);
            host.uiController.showStatus(`Error saving analysis: ${error.message}`, 'error');
        }
    }

    async claimRow() {
        const host = this.host;
        const state = this.state;
        if (state.rowIndex >= state.rows.length) return;

        const currentRow = state.currentRow;
        const claimButton = host.view.beginSpinner('claim-button', 'Claiming...');

        try {
            host.uiController.showStatus('Claiming match...', 'loading');

            const result = await host.writer.claimRow({
                spreadsheetId: state.spreadsheetId,
                sheetId: currentRow.sheetId,
                row: currentRow.originalRowIndex,
                col: host.getCurrentGuruColIndex('signature'),
                signature: state.signature,
                guruSheetIds: this.mergedGuruSheetIds
            });

            // Release the spinner as soon as the write lands. The row refresh
            // below may keep the button hidden (the match is now owned), so
            // waiting for the next unclaimed render to reset it would leave it
            // stuck in the "Claiming..." state when the guru unclaims.
            host.view.endSpinner(claimButton);

            if (result && result.skippedCells > 0) {
                const skipped = (result.skipped || []).find(
                    item => item.row === currentRow.originalRowIndex + 1
                );
                host.uiController.showStatus('Match was already claimed by someone else', 'info');
                if (skipped) {
                    setColourSignature(currentRow, state.guruColor, skipped.currentValue);
                    await host.refreshCurrentRow();
                } else {
                    await host.reload();
                }
                return;
            }

            setColourSignature(currentRow, state.guruColor, state.signature);
            host.uiController.showStatus('Match claimed successfully!', 'success');
            await host.refreshCurrentRow();
        } catch (error) {
            logger.error('Error claiming match:', error);
            host.view.endSpinner(claimButton);
            host.uiController.showStatus(`Error claiming match: ${error.message}`, 'error');
        }
    }

    async unclaimRow() {
        const host = this.host;
        const state = this.state;
        if (state.rowIndex >= state.rows.length) return;

        const currentRow = state.currentRow;

        if (getCurrentColorSignature(currentRow, state.guruColor) !== state.signature) {
            host.uiController.showStatus('You can only unclaim matches that you have claimed.', 'error');
            return;
        }

        const currentAnalysis = getCurrentColorAnalysis(currentRow, state.guruColor);
        if (currentAnalysis && currentAnalysis.trim() !== '') {
            host.uiController.showStatus('Cannot unclaim a match that has already been scored.', 'error');
            return;
        }

        const unclaimButton = host.view.beginSpinner('unclaim-button', 'Unclaiming...');

        try {
            host.uiController.showStatus('Unclaiming match...', 'loading');

            await host.writer.clearCell({
                spreadsheetId: state.spreadsheetId,
                sheetId: currentRow.sheetId,
                row: currentRow.originalRowIndex,
                col: host.getCurrentGuruColIndex('signature'),
                guruSheetIds: this.mergedGuruSheetIds
            });

            setColourSignature(currentRow, state.guruColor, '');
            host.uiController.showStatus('Match unclaimed successfully!', 'success');
            await host.refreshCurrentRow();
        } catch (error) {
            logger.error('Error unclaiming match:', error);
            host.view.endSpinner(unclaimButton);
            host.uiController.showStatus(`Error unclaiming match: ${error.message}`, 'error');
        }
    }

    /**
     * Release every match the current guru has claimed but not yet scored.
     * Only the signature cell is cleared, so a guru can drop the matches they
     * picked up but have not got to. Scored matches keep their claim.
     */
    async unclaimIncompleteRows() {
        const host = this.host;
        const state = this.state;

        const rows = findMyIncompleteRows(state.rows, state.guruColor, state.signature);
        if (rows.length === 0) {
            host.uiController.showStatus('You have no incomplete matches to unclaim.', 'info');
            return;
        }

        const unclaimButton = host.view.beginSpinner('unclaim-incomplete-button', 'Unclaiming...');

        try {
            host.uiController.showStatus(`Unclaiming ${rows.length} incomplete matches...`, 'loading');

            await host.writer.unclaimRows({
                spreadsheetId: state.spreadsheetId,
                sheetId: rows[0].sheetId,
                rows: rows.map(row => row.originalRowIndex),
                col: host.getCurrentGuruColIndex('signature'),
                guruSheetIds: this.mergedGuruSheetIds
            });

            rows.forEach(row => setColourSignature(row, state.guruColor, ''));
            host.uiController.showStatus(`Unclaimed ${rows.length} incomplete matches.`, 'success');
            await host.refreshCurrentRow();
        } catch (error) {
            logger.error('Error unclaiming incomplete matches:', error);
            host.view.endSpinner(unclaimButton);
            host.uiController.showStatus(`Error unclaiming incomplete matches: ${error.message}`, 'error');
        }
    }

    async clearCurrentUserAnalysis() {
        const host = this.host;
        const state = this.state;
        if (state.rowIndex >= state.rows.length) return;

        const currentRow = state.currentRow;

        if (getCurrentColorSignature(currentRow, state.guruColor) !== state.signature) {
            host.uiController.showStatus('You can only clear results for matches you own.', 'error');
            return;
        }

        const currentAnalysis = getCurrentColorAnalysis(currentRow, state.guruColor);
        if (!currentAnalysis || currentAnalysis.trim() === '') {
            host.uiController.showStatus('No analysis to clear for this match.', 'info');
            return;
        }

        const clearButton = host.view.beginSpinner('clear-result-button', 'Clearing...');

        try {
            host.uiController.showStatus('Clearing your analysis...', 'loading');

            await host.writer.clearCell({
                spreadsheetId: state.spreadsheetId,
                sheetId: currentRow.sheetId,
                row: currentRow.originalRowIndex,
                col: host.getCurrentGuruColIndex('analysis'),
                guruSheetIds: this.mergedGuruSheetIds
            });

            setColourAnalysis(currentRow, state.guruColor, '');
            currentRow.outcomeValue = calculateOutcomeFromAnalyses(...getGuruAnalysisValues(currentRow));

            host.reload();
            host.uiController.showStatus('Your analysis was cleared.', 'success');

            await host.refreshCurrentRow();
        } catch (error) {
            logger.error('Error clearing analysis:', error);
            host.view.endSpinner(clearButton);
            host.uiController.showStatus(`Error clearing analysis: ${error.message}`, 'error');
        }
    }

    async claimDeckRows() {
        const host = this.host;
        const state = this.state;
        if (state.rowIndex >= state.rows.length) return;

        const currentRow = state.currentRow;
        const player1Deck = currentRow.player1;
        if (!player1Deck) return;

        const deckRows = state.rows.filter(row => row.player1 === player1Deck);
        if (deckRows.length === 0) {
            host.uiController.showStatus(`No matches found for deck "${player1Deck}".`, 'error');
            return;
        }

        await this._claimRowSet(deckRows, 'matches for this deck');
    }

    /**
     * Claim every match where the current row's Player 1 deck is played by
     * Player 2. The matching is independent of the other side: it takes any
     * game the deck appears in on the receiving end, including its mirror.
     */
    async claimInverseRows() {
        const host = this.host;
        const state = this.state;
        if (state.rowIndex >= state.rows.length) return;

        const currentRow = state.currentRow;
        const player1Deck = currentRow.player1;
        if (!player1Deck) return;

        const inverseRows = findInverseRows(state.rows, state.rowIndex);
        if (inverseRows.length === 0) {
            host.uiController.showStatus(`No inverse matches found for deck "${player1Deck}".`, 'error');
            return;
        }

        await this._claimRowSet(inverseRows, 'inverse matches');
    }

    /**
     * Claim every still-unclaimed row in `scopeRows`, sharing the checked-write
     * and skipped-winner handling between a deck claim and an inverse claim.
     */
    async _claimRowSet(scopeRows, description) {
        const host = this.host;
        const state = this.state;

        // Claiming is a checked write, so sending rows that are already claimed
        // only makes the request larger and slower. Send just the unclaimed
        // ones; the menu already counts them for the guru.
        const rowsToClaim = scopeRows.filter(row =>
            (getCurrentColorSignature(row, state.guruColor) || '').trim() === ''
        );
        const alreadyClaimed = scopeRows.length - rowsToClaim.length;

        if (rowsToClaim.length === 0) {
            host.uiController.showStatus(
                `All ${scopeRows.length} ${description} are already claimed.`,
                'info'
            );
            return;
        }

        const currentRow = state.currentRow;

        try {
            host.uiController.showStatus(`Claiming ${rowsToClaim.length} ${description}...`, 'loading');
            const result = await host.writer.claimRows({
                spreadsheetId: state.spreadsheetId,
                sheetId: currentRow.sheetId,
                rows: rowsToClaim.map(row => row.originalRowIndex),
                col: host.getCurrentGuruColIndex('signature'),
                signature: state.signature,
                guruSheetIds: this.mergedGuruSheetIds
            });

            if (!result || (result.skippedCells > 0 && !result.skipped?.length)) {
                // The write succeeded but did not report which cells changed;
                // fall back to a fresh read rather than guessing.
                await host.reload();
                return;
            }

            // Apply skipped winners even when updatedCells is 0: that is the
            // case where every row was already claimed by another guru, and it
            // is exactly when the screen must stop showing them as unclaimed.
            const skippedByRow = new Map(
                (result.skipped || []).map(item => [item.row, item.currentValue])
            );
            let actuallyClaimed = 0;
            rowsToClaim.forEach((row) => {
                const match = state.rows.find(r => r.originalRowIndex === row.originalRowIndex && r.sheetId === row.sheetId);
                if (!match) return;
                if (skippedByRow.has(row.originalRowIndex + 1)) {
                    setColourSignature(match, state.guruColor, skippedByRow.get(row.originalRowIndex + 1));
                } else {
                    setColourSignature(match, state.guruColor, state.signature);
                    actuallyClaimed++;
                }
            });

            const skippedNow = rowsToClaim.length - actuallyClaimed;
            const alreadyClaimedNote = (alreadyClaimed + skippedNow) > 0
                ? ` (${alreadyClaimed + skippedNow} already claimed)`
                : '';
            host.uiController.showStatus(
                `Claimed ${actuallyClaimed} of ${rowsToClaim.length} ${description}${alreadyClaimedNote}.`,
                'success'
            );
            await host.refreshCurrentRow();
        } catch (error) {
            logger.error(`Error claiming ${description}:`, error);
            host.uiController.showStatus(`Error claiming ${description}: ${error.message}`, 'error');
        }
    }

    /**
     * Re-fetch the pod and rebuild the row model. When `preservePosition` is
     * true, stay on the same match by its stable key (sheet id + original row
     * index) rather than a fuzzy four-field match. A failed refresh is
     * non-fatal: the screen keeps showing the data it already has.
     */
    async reload({ preservePosition = true } = {}) {
        const host = this.host;

        // If a refresh is already running, mark that another is wanted and let
        // the in-flight one re-run; starting a second fetch would let an older
        // response land after a newer one.
        this._reloadRequested = true;
        this._reloadPreservePosition = preservePosition;
        if (this._reloadInFlight) {
            return this._reloadInFlight;
        }

        this._reloadInFlight = (async () => {
            try {
                while (this._reloadRequested) {
                    this._reloadRequested = false;
                    const state = this.state;
                    const freshSheetData = await host.sheetsAPI.getSheetData(state.spreadsheetId);

                    // Resolve the position only once the fetch has landed. The
                    // user may have clicked Next (or another row) while it was in
                    // flight, so read the key now rather than before the fetch —
                    // otherwise the refresh would yank them back to the match
                    // they had already moved on from.
                    const key = this._reloadPreservePosition ? state.currentRowKey() : null;

                    state.setSheetData(freshSheetData);
                    host.parseSheets(freshSheetData);

                    const newRowIndex = state.findRowIndexByKey(key);
                    state.setRowIndex(newRowIndex >= 0 ? newRowIndex : 0);
                    await host.showCurrentRow();
                }
            } catch (error) {
                logger.warn('Background data refresh failed:', error);
            } finally {
                this._reloadInFlight = null;
            }
        })();

        return this._reloadInFlight;
    }

    async saveDeckInfoField(deckString, type, currentValue, newValue, span, entry = null) {
        const host = this.host;
        const state = this.state;
        host.uiController.showStatus(`Saving ${type} changes...`, 'loading');

        const grouped = entry
            || (state.deckNotesEntries || []).find(item => item.deckString === deckString)
            || null;
        const deckInfo = grouped?.deckInfo || state.deckNotesMap.get(deckString) || {};
        const rows = grouped?.rows || [deckInfo.row];
        const colMap = state.deckNotesColumnMap;
        const col = colMap[DECK_INFO_COLUMNS[type] ?? type];
        const deckNotesSheet = state.sheetData.sheets.find(sheet =>
            sheet.title && sheet.title.toLowerCase().includes('deck notes')
        );

        const result = await host.writer.saveDeckField({
            spreadsheetId: state.spreadsheetId,
            sheet: deckNotesSheet,
            rows,
            col,
            value: newValue,
            expectedValue: currentValue
        });

        if (result && result.skippedCells == 0) {
            this.applyDeckInfoChange(deckInfo, type, newValue, colMap, deckNotesSheet, rows);
            state.deckNotesMap.set(deckString, { ...deckInfo });
            host.view.updateDeckInfoValue(span, newValue);
            host.uiController.showStatus(`${type.charAt(0).toUpperCase() + type.slice(1)} saved successfully!`, 'success');
        } else {
            host.uiController.showStatus(`Failed to save ${type} changes. The original data may have been modified.`, 'info');
            logger.warn(`Failed to save ${type} changes:`, result);
        }
    }

    /**
     * Mirror a saved deck-info edit into the local model: the info object, the
     * raw sheet values (if held) and every grouped entry that shares the row.
     * A clock edit also writes the goldfish signature to column C across all
     * rows, matching the old single-row behaviour.
     */
    applyDeckInfoChange(deckInfo, type, newValue, colMap, deckNotesSheet, rows) {
        const host = this.host;
        const state = this.state;

        if (type === 'notes') deckInfo.notes = newValue;
        else if (type === 'additionalNotes') deckInfo.additionalNotes = newValue;
        else if (type === 'clock') {
            deckInfo.goldfishClock = newValue;
            if (colMap.goldfishSignature > -1) {
                host.writer.signGoldfishClock({
                    spreadsheetId: state.spreadsheetId,
                    sheet: deckNotesSheet,
                    rows,
                    col: colMap.goldfishSignature,
                    signature: state.signature
                });
                deckInfo.goldfishSignature = state.signature;
            }
        }

        for (const item of state.deckNotesEntries || []) {
            if (item.deckInfo && rows.includes(item.deckInfo.row)) {
                item.deckInfo = { ...item.deckInfo, ...deckInfo };
                if (type === 'clock' && colMap.goldfishSignature > -1) {
                    item.signatures = [state.signature];
                }
            }
        }

        this.writeDeckInfoToValues(deckInfo, type, newValue, colMap, rows);
    }

    /** Keep the raw Deck Notes values in step so a re-group sees the new data. */
    writeDeckInfoToValues(deckInfo, type, newValue, colMap, rows) {
        const values = this.state.deckNotesValues;
        if (!values) {
            return;
        }
        const col = colMap[DECK_INFO_COLUMNS[type] ?? type];
        if (col === undefined || col === -1) {
            return;
        }
        for (const row of rows) {
            if (!values[row]) values[row] = [];
            values[row][col] = newValue;
            if (type === 'clock' && colMap.goldfishSignature > -1) {
                values[row][colMap.goldfishSignature] = this.state.signature;
            }
        }
    }
}
