/**
 * Deck-notes gate controller.
 *
 * Orchestrates the one-deck-at-a-time clocks & notes screen: it owns the
 * grouped deck list, the current index, the resolved column map and the poll
 * timer, and delegates all DOM work to DeckNotesView and card loading to
 * CardPresenter. It reuses the analysis screen's deck-info panel (via the
 * shared deckInfoView) and its save workflow (analysisActions.saveDeckInfoField),
 * so the two screens share their presentation and write paths.
 *
 * When the guru sheets are hidden this is the pre-guruing gate: every goldfish
 * clock must be filled before "Start guruing" unhides the sheets and hands off
 * to analysis. The same screen can also be opened from an active analysis
 * session, in which case it offers "Back to analysis" instead.
 */
import {
    processDeckNotes,
    groupDeckNotes,
    allClocksFilled,
    deckNotesProgress,
    decksToPreload
} from '../domain/deckNotes.js';
import { getElement } from '../utils/domUtils.js';
import { logger } from '../utils/log.js';
import { DeckNotesView } from '../ui/deckNotesView.js';
import { CardPresenter } from '../ui/cardPresenter.js';
import { OverviewTableModal } from '../ui/overviewTableModal.js';
import { DeckTablePresenter } from '../ui/deckTablePresenter.js';
import { isDeckInfoEditing } from '../ui/deckInfoView.js';

export class DeckNotesEditor {
    constructor({ analysisInterface, uiController, scryfallAPI, sheetsAPI, spreadsheetId }) {
        this.analysisInterface = analysisInterface;
        this.uiController = uiController;
        this.scryfallAPI = scryfallAPI;
        this.sheetsAPI = sheetsAPI;
        this.spreadsheetId = spreadsheetId;

        this.notesData = null;
        this.columnMap = {};
        this.entries = [];
        this._starting = false;
        this._pullInFlight = false;
        this._pullFailed = false;
        this._onVisibilityChange = () => {
            if (!document.hidden) {
                this.pullUpdates();
            }
        };
        this.values = [];
        this.deckIndex = 0;
        this.sheetTitle = '';
        this.fromAnalysis = false;
        this._clockMessageShown = false;

        this.deckTableModal = new OverviewTableModal();
        this.deckTablePresenter = new DeckTablePresenter(this.deckTableModal);

        this.view = new DeckNotesView({
            onPrev: () => this.previousDeck(),
            onNext: () => this.nextDeck(),
            onNextEmptyClock: () => this.nextWithoutClock(),
            onShowDeckTable: () => this.showDeckTable(),
            onStart: () => this.startGuruing(),
            onBack: () => this.close(false),
            onExit: () => this.close(true)
        });
        this.cards = new CardPresenter(scryfallAPI, this.view);
    }

    /**
     * @param {object} notesData { title, sheetId, values }
     * @param {object} options
     * @param {string} options.sheetTitle
     * @param {boolean} [options.fromAnalysis] opened from an active session
     * @param {string} [options.startDeckString] decklist to open on, after grouping
     */
    show(notesData, { sheetTitle = '', fromAnalysis = false, startDeckString = null } = {}) {
        this.notesData = notesData;
        this._starting = false;
        this._pullFailed = false;
        this.spreadsheetId = this.analysisInterface.state.spreadsheetId || this.spreadsheetId;
        this.sheetTitle = sheetTitle;
        this.fromAnalysis = fromAnalysis;

        const values = notesData?.values || [];
        if (!values.length) {
            this.uiController.showStatus('No deck notes found. Check the spreadsheet.', 'error');
            return;
        }

        const sheetData = this.analysisInterface.state.sheetData || {
            sheets: [{ title: notesData.title || 'Deck Notes', sheetId: notesData.sheetId, values }]
        };
        const { deckNotesMap, columnMap } = processDeckNotes(sheetData);
        this.columnMap = columnMap;
        this.values = values;
        this.analysisInterface.state.setDeckNotes(deckNotesMap, columnMap);

        this.deckIndex = 0;
        this._regroup();
        if (startDeckString) {
            this.jumpToDeckString(startDeckString);
        }

        if (!this.view.ensureScreen()) {
            this.uiController.showStatus('Could not open the deck notes screen.', 'error');
            return;
        }

        this._clockMessageShown = allClocksFilled(this.entries, this.columnMap);
        this.renderCurrent();

        this.stopPeriodicUpdate();
        this._updateInterval = setInterval(() => {
            if (this.notesData) {
                this.pullUpdates();
            }
        }, 3000);
        // Keep the 3s cadence while the guru is on the screen, but do not poll
        // behind a hidden tab (a locked phone, a switched app) and catch up
        // immediately when they come back.
        document.addEventListener('visibilitychange', this._onVisibilityChange);
    }

    /** Jump to the entry for a Player 1 deck string, if present. */
    jumpToDeckString(deckString) {
        if (!deckString) {
            return;
        }
        const index = this.entries.findIndex(entry => entry.deckString === deckString);
        if (index >= 0) {
            this.deckIndex = index;
        }
    }

    /** Grouped deck list as a jump-to-deck table, opened from the header. */
    async showDeckTable() {
        await this.deckTablePresenter.open({
            entries: this.entries,
            currentRow: this.deckIndex,
            signature: this.analysisInterface.state.signature || '',
            onSelect: (idx) => {
                if (idx >= 0 && idx < this.entries.length) {
                    this.deckIndex = idx;
                    this.renderCurrent();
                }
            }
        });
    }

    /** Rebuild the grouped entries from the current values, keeping position. */
    _regroup() {
        const anchor = this.entries[this.deckIndex];
        this.entries = groupDeckNotes(this.values, this.columnMap);
        this.analysisInterface.state.setDeckNotesEntries(this.entries, this.values);

        if (anchor) {
            const index = this.entries.findIndex(
                entry => entry.deckString === anchor.deckString && entry.row === anchor.row
            );
            if (index >= 0) {
                this.deckIndex = index;
            }
        }
        if (this.deckIndex >= this.entries.length) {
            this.deckIndex = Math.max(0, this.entries.length - 1);
        }
    }

    /** Render the header, the current deck's cards and its info panel. */
    async renderCurrent() {
        if (!this.entries.length) {
            this.uiController.showStatus('No decks found in the notes sheet.', 'error');
            return;
        }

        const entry = this.entries[this.deckIndex];
        const total = this.entries.length;

        this.view.renderHeader({
            spreadsheetId: this.spreadsheetId,
            sheetTitle: this.sheetTitle,
            podName: this.analysisInterface.state.sheetData?.metadata?.podName
        });

        this.view.renderDeck({
            deckString: entry.deckString,
            deckInfo: entry.deckInfo,
            index: this.deckIndex,
            total,
            clockSignature: entry.signatures,
            onSaveField: async (deck, type, oldValue, newValue, span) => {
                await this.analysisInterface.saveDeckInfoField(deck, type, oldValue, newValue, span, entry);
                // A clock edit can flip the gate, so refresh the controls.
                this.renderChrome();
            }
        });

        this.renderChrome();
        this._renderCards(entry.deckString);
    }

    renderChrome() {
        const canStart = !this._starting && allClocksFilled(this.entries, this.columnMap);
        this.view.renderProgress(this.deckIndex, this.entries.length);
        this.view.renderClockProgress(deckNotesProgress(this.entries));
        this.view.renderNavigation({
            index: this.deckIndex,
            total: this.entries.length,
            canStart,
            showBack: this.fromAnalysis
        });

        if (canStart && !this._clockMessageShown) {
            this._clockMessageShown = true;
            this.uiController.showStatus('All goldfish clocks are filled. You can now start guruing!', 'success');
        }
    }

    async _renderCards(deckString) {
        // Warm the decks the guru is likely to open next (adjacent entries and
        // the next clock-less deck) rather than the current one, which
        // loadPlayerCards fetches directly. The ScryfallAPI cache is shared with
        // the analysis screen, so these cards are already in cache when the
        // session hands off.
        const neighbours = decksToPreload(this.entries, this.deckIndex);
        if (neighbours.length) {
            this.scryfallAPI.preloadCards(neighbours, { delay: 300, silent: true });
        }
        // The view's card container is #deck-notes-cards, i.e. playerId 'deck-notes'.
        await this.cards.loadPlayerCards('deck-notes', deckString);
    }

    async previousDeck() {
        if (this.deckIndex > 0) {
            this.deckIndex--;
            await this.renderCurrent();
        }
    }

    async nextDeck() {
        if (this.deckIndex < this.entries.length - 1) {
            this.deckIndex++;
            await this.renderCurrent();
        }
    }

    /** Jump to the next deck with an empty clock, wrapping to the first. */
    async nextWithoutClock() {
        const count = this.entries.length;
        for (let offset = 1; offset <= count; offset++) {
            const index = (this.deckIndex + offset) % count;
            if (!this.entries[index].deckInfo?.goldfishClock) {
                this.deckIndex = index;
                await this.renderCurrent();
                return;
            }
        }
        this.uiController.showStatus('Every clock is filled.', 'success');
    }

    /** Gate action: unhide the guru sheets and enter analysis. */
    async startGuruing() {
        if (this._starting) {
            return;
        }
        if (!allClocksFilled(this.entries, this.columnMap)) {
            this.uiController.showStatus('All goldfish clocks must be filled before guruing can begin.', 'info');
            return;
        }

        this._starting = true;
        const startButton = getElement('deck-notes-start-btn');
        if (startButton) {
            startButton.disabled = true;
            startButton.textContent = 'Starting...';
        }

        try {
            await this.unhideGuruSheets();
        } catch (error) {
            logger.error('Error starting guruing:', error);
            this.uiController.showStatus(`Error starting guruing: ${error.message}`, 'error');
            this._starting = false;
            if (startButton) {
                startButton.textContent = 'Start guruing';
            }
            this.renderChrome();
        }
    }

    close(backToHome = false) {
        this.stopPeriodicUpdate();
        this.deckTableModal.close();
        this.view.destroy();

        if (backToHome) {
            this.uiController.showSheetInputSection();
        }
    }

    stopPeriodicUpdate() {
        if (this._updateInterval) {
            clearInterval(this._updateInterval);
            this._updateInterval = null;
        }
        document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }

    /** Re-fetch the notes sheet and re-render without losing the current deck. */
    async pullUpdates() {
        if (!this.notesData || this._pullInFlight || document.hidden) {
            return;
        }

        this._pullInFlight = true;
        try {
            const updated = await this.sheetsAPI.getDeckNotes(this.spreadsheetId, this.notesData);
            this._pullFailed = false;
            if (!updated?.values?.length) {
                return;
            }
            this.notesData = updated;
            this.values = updated.values;
            this._regroup();

            // A re-render would tear out an in-progress inline edit, so hold off
            // while the guru is typing.
            if (this.view.screen && !isDeckInfoEditing(getElement('deck-notes-deck-info'))) {
                await this.renderCurrent();
            }
        } catch (error) {
            // A poll can fail every 3s while offline; log the first failure of
            // a streak so the diagnostic buffer keeps the setup lines.
            if (!this._pullFailed) {
                this._pullFailed = true;
                logger.warn('Deck notes refresh failed:', error);
            }
        } finally {
            this._pullInFlight = false;
        }
    }

    async unhideGuruSheets() {
        await this.sheetsAPI.unhideGuruSheets(this.spreadsheetId);
        this.close(false);

        // Re-read the pod before handing off: the gate can stay open for
        // minutes while other gurus claim and score, so the values fetched at
        // load may be stale. The metadata read is cached and the ranges go in
        // one batchGet, so this is two requests rather than a second download.
        const sheetData = await this.sheetsAPI.getSheetData(this.spreadsheetId);
        this.analysisInterface.loadData(sheetData);
    }
}
