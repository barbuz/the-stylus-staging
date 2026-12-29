import test from 'node:test';
import assert from 'node:assert/strict';

import { AnalysisActions } from '../../js/ui/analysisActions.js';
import { AppState } from '../../js/app/appState.js';
import { parsePodSheets, countMyDiscrepancies } from '../../js/domain/matchRows.js';
import { makeSheetData } from '../fixtures/sheetData.js';

/**
 * Host double for the write workflows. It records the render call order and can
 * hold the reload re-fetch open so we can prove the button flip does not wait
 * for it.
 */
function makeHost({ sheetData, holdReload = false } = {}) {
    const events = [];
    const host = {
        events,
        state: new AppState(),
        writer: {
            async writeAnalysis() { events.push('write'); return { success: true }; },
            async clearCell() { events.push('clear'); return { success: true }; },
            async unclaimRows(args) { events.push('unclaimRows'); this.lastUnclaim = args; return { success: true }; },
            async claimRow(args) { events.push('claimRow'); this.lastClaim = args; return { success: true, updatedCells: 1, skippedCells: 0, skipped: [] }; },
            async claimRows(args) { events.push('claimRows'); this.lastClaimRows = args; return { success: true, updatedCells: args.rows.length, skipped: [] }; }
        },
        sheetsAPI: {
            async getSheetData() {
                if (holdReload) await new Promise(() => {});
                return sheetData;
            }
        },
        uiController: { showStatus() {} },
        view: {
            highlightAnalysisButton() { events.push('highlight'); },
            beginSpinner() { return { style: {} }; },
            endSpinner() {}
        },
        getCurrentGuruColIndex() { return 4; },
        getCurrentColorAnalysis(row) { return row.redAnalysis; },
        getDeckStats() { return { totalMatches: 1, unclaimedMatches: 0 }; },
        isAnalysisComplete() { return false; },
        async refreshCurrentRow() { events.push('refreshCurrentRow'); },
        reload() { events.push('reload'); },
        parseSheets(fresh) {
            const { rows } = parsePodSheets(fresh);
            this.state.setRows(rows);
            this.state.setNumDiscrepancies(countMyDiscrepancies(rows, this.state.guruColor, this.state.signature));
        },
        async showCurrentRow() { events.push('showCurrentRow'); }
    };
    host.state.setSheetData(sheetData);
    host.state.setGuruColor('red');
    host.state.setSignature('alice');
    return host;
}

test('a score refreshes the row before the background reload returns', async () => {
    const sheetData = makeSheetData({ guruRows: [
        ['1', 'Deck A', 'Deck B', '', 'alice', '', '', '', '']
    ] });

    // Reload's re-fetch never resolves: if the row refresh depended on it,
    // 'refreshCurrentRow' would never appear in the event log.
    const host = makeHost({ sheetData, holdReload: true });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).setAnalysis(1.0);

    assert.ok(
        host.events.indexOf('refreshCurrentRow') < host.events.indexOf('reload'),
        'the row is re-rendered from local state before the reload runs'
    );
});

test('clearing a result updates the row model before reload', async () => {
    const sheetData = makeSheetData({ guruRows: [
        ['1', 'Deck A', 'Deck B', '1', 'alice', '', '', '', '']
    ] });

    const host = makeHost({ sheetData, holdReload: true });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).clearCurrentUserAnalysis();

    assert.equal(host.state.currentRow.redAnalysis, '', 'analysis cleared locally');
    assert.ok(host.events.includes('clear'));
});

test('unclaimIncompleteRows clears only my claimed-but-unscored rows', async () => {
    const sheetData = makeSheetData({ guruRows: [
        // alice claimed, unscored -> unclaimed
        ['1', 'Deck A', 'Deck B', '', 'alice', '', '', '', ''],
        // alice claimed and scored -> kept
        ['2', 'Deck A', 'Deck C', '1', 'alice', '', '', '', ''],
        // unclaimed -> untouched
        ['3', 'Deck C', 'Deck A', '', '', '', '', '', ''],
        // bob's claim -> untouched
        ['4', 'Deck D', 'Deck E', '', '', '1', 'bob', '', ''],
        // alice claimed, unscored -> unclaimed
        ['5', 'Deck D', 'Deck F', '', 'alice', '', '', '', '']
    ] });

    const host = makeHost({ sheetData });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).unclaimIncompleteRows();

    // Rows 0 and 4 carry originalRowIndex 1 and 5 (the first data row sits at
    // sheet row 2, i.e. index 1).
    assert.deepEqual(host.writer.lastUnclaim.rows, [1, 5]);
    assert.equal(host.state.rows[0].redSignature, '', 'my incomplete row is released');
    assert.equal(host.state.rows[1].redSignature, 'alice', 'my scored row keeps its claim');
    assert.equal(host.state.rows[4].redSignature, '', 'my other incomplete row is released');
    assert.equal(host.state.rows[3].blueSignature, 'bob', 'another guru\'s claim is untouched');
});

test('unclaimIncompleteRows writes nothing when there is nothing incomplete', async () => {
    const sheetData = makeSheetData({ guruRows: [
        ['1', 'Deck A', 'Deck B', '1', 'alice', '', '', '', '']
    ] });

    const host = makeHost({ sheetData });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).unclaimIncompleteRows();

    assert.ok(!host.events.includes('unclaimRows'), 'no write is attempted');
    assert.equal(host.events.includes('showCurrentRow'), false, 'no re-render either');
});

test('claimDeckRows sends only matches that are still unclaimed', async () => {
    const sheetData = makeSheetData({ guruRows: [
        // unclaimed -> sent
        ['1', 'Deck A', 'Deck B', '', '', '', '', '', ''],
        // already claimed and scored by alice -> skipped
        ['2', 'Deck A', 'Deck C', '1', 'alice', '', '', '', ''],
        // claimed by another guru in alice's colour -> skipped
        ['3', 'Deck A', 'Deck D', '', 'bob', '', '', '', ''],
        // a different deck -> skipped
        ['4', 'Deck E', 'Deck F', '', '', '', '', '', '']
    ] });

    const host = makeHost({ sheetData });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).claimDeckRows();

    assert.deepEqual(host.writer.lastClaimRows.rows, [1], 'only the unclaimed row is written');
    assert.ok(host.events.includes('refreshCurrentRow'), 'the row is refreshed locally');
    assert.equal(host.events.includes('showCurrentRow'), false, 'no full re-render is needed');
});

test('claimDeckRows writes nothing when every match is already claimed', async () => {
    const sheetData = makeSheetData({ guruRows: [
        ['1', 'Deck A', 'Deck B', '1', 'alice', '', '', '', ''],
        ['2', 'Deck A', 'Deck C', '1', 'alice', '', '', '', '']
    ] });

    const host = makeHost({ sheetData });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).claimDeckRows();

    assert.equal(host.events.includes('claimRows'), false, 'no write is attempted');
    assert.equal(host.events.includes('refreshCurrentRow'), false, 'no re-render either');
});

test('claimDeckRows applies skipped winners even when no row was claimed', async () => {
    const sheetData = makeSheetData({ guruRows: [
        ['1', 'Deck A', 'Deck B', '', '', '', '', '', ''],
        ['2', 'Deck A', 'Deck C', '', '', '', '', '', '']
    ] });

    const host = makeHost({ sheetData });
    host.writer.claimRows = async () => ({
        success: true,
        updatedCells: 0,
        skippedCells: 2,
        skipped: [
            { row: 2, col: 5, currentValue: 'bob' },
            { row: 3, col: 5, currentValue: 'carol' }
        ]
    });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).claimDeckRows();

    assert.equal(host.state.rows[0].redSignature, 'bob', 'the first winner is shown');
    assert.equal(host.state.rows[1].redSignature, 'carol', 'the second winner is shown');
    assert.ok(host.events.includes('refreshCurrentRow'), 'the row is refreshed locally');
    assert.equal(host.events.includes('reload'), false, 'no pod re-fetch is needed');
});

test('claimInverseRows sends matches where the current P1 deck is P2', async () => {
    const sheetData = makeSheetData({ guruRows: [
        // current row: Deck A opens, Deck B receives -> not an inverse of itself
        ['1', 'Deck A', 'Deck B', '', '', '', '', '', ''],
        // inverse: Deck A is Player 2 -> sent
        ['2', 'Deck C', 'Deck A', '', '', '', '', '', ''],
        // inverse: Deck A is Player 2 -> sent
        ['3', 'Deck B', 'Deck A', '', '', '', '', '', ''],
        // same P1 deck, but Deck A is not the opponent -> skipped
        ['4', 'Deck A', 'Deck D', '', '', '', '', '', ''],
        // inverse, but already claimed -> skipped
        ['5', 'Deck D', 'Deck A', '1', 'alice', '', '', '', '']
    ] });

    const host = makeHost({ sheetData });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).claimInverseRows();

    assert.deepEqual(host.writer.lastClaimRows.rows, [2, 3], 'only unclaimed inverse rows are written');
    assert.equal(host.state.rows[1].redSignature, 'alice', 'the first inverse is claimed');
    assert.equal(host.state.rows[2].redSignature, 'alice', 'the second inverse is claimed');
    assert.equal(host.state.rows[3].redSignature, '', 'the same-deck non-inverse row is untouched');
    assert.ok(host.events.includes('refreshCurrentRow'), 'the row is refreshed locally');
    assert.equal(host.events.includes('showCurrentRow'), false, 'no full re-render is needed');
});

test('claimInverseRows writes nothing when the deck never sits on the P2 side', async () => {
    const sheetData = makeSheetData({ guruRows: [
        ['1', 'Deck A', 'Deck B', '', '', '', '', '', ''],
        ['2', 'Deck C', 'Deck D', '', '', '', '', '', '']
    ] });

    const host = makeHost({ sheetData });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).claimInverseRows();

    assert.equal(host.events.includes('claimRows'), false, 'no write is attempted');
    assert.equal(host.events.includes('refreshCurrentRow'), false, 'no re-render either');
});

test('a contested claim uses the write result instead of reloading', async () => {
    const sheetData = makeSheetData({ guruRows: [
        ['1', 'Deck A', 'Deck B', '', '', '', '', '', '']
    ] });

    const host = makeHost({ sheetData });
    host.writer.claimRow = async () => ({
        success: true,
        updatedCells: 0,
        skippedCells: 1,
        skipped: [{ row: 2, col: 5, currentValue: 'bob' }]
    });
    host.parseSheets(sheetData);
    host.state.setRowIndex(0);

    await new AnalysisActions(host).claimRow();

    assert.equal(host.state.rows[0].redSignature, 'bob', 'the winning claim is shown');
    assert.ok(host.events.includes('refreshCurrentRow'), 'the row is refreshed locally');
    assert.equal(host.events.includes('reload'), false, 'no pod re-fetch is needed');
});
