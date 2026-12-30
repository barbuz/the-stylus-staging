# AGENTS.md

Guidance for AI agents working in this repository.

## Project Overview

**The Stylus** is a browser-based tool that lets 3 Card Blind MTG "gurus" edit result sheets for matches hosted on [3cardblind.com](https://www.3cardblind.com). It is a pure client-side application: no backend, no build step, no server dependencies.

- **Stack:** HTML5, CSS3, native ES6 modules
- **External APIs:** Google Sheets API v4, Google Drive API v3, Google OAuth 2.0 (GIS), Scryfall API (card images)
- **Persistence:** Google Sheets (match data) and Google appData / browser `localStorage` (config, signatures, recent pods/hubs)
- **Hosting:** static files, also installable as a PWA (`site.webmanifest` + `sw.js`)

## Domain Logic (read this before touching scoring code)

A 3 Card Blind match is between two players, each with a 3-card deck. The outcome is decided by human **gurus** who analyse the match and score it **Win / Tie / Loss** (`ANALYSIS_VALUES` = 1.0 / 0.5 / 0.0 in `js/utils/constants.js`).

- Three gurus cover each match, one per colour: **Red, Blue, Green** — each scores from their own perspective.
- A guru must **claim** a match by entering their **guru signature** before scoring it. The signature is what other gurus see to know the match is taken.
- A guru can only analyse matches they have claimed.
- A **pod** is a group of matches; a **hub** aggregates threads/pods (see `HubManager`).
- Matches may also be scored as **goldfish** (a signature variant) — preserve this behaviour.

## Domain Layer (`js/domain/`)

Pure functions only: no DOM, no `gapi`, no `fetch`, no instance state. Everything
takes the data it needs (row, colour, signature, column indices) as arguments.
New pure logic belongs here, not in a UI class.

### The colour registry

`js/domain/guruColor.js` is the single source of truth for what a guru colour is.
`GURU_COLORS` drives the sheet schema, not just the field names:

- `guruSheetName` / `colourFromSheetTitle` derive tab naming and matching.
- `mergedGuruHeader` / `mergedColumnMapping` / `mergedLastColumn` derive the
  merged-sheet header and column layout.

`googleSheetsAPI.js` consumes these rather than hard-coding `'Red Gurus'`,
`'Red Analysis'` or the 3..8 column numbers. Adding a fourth colour is a change
to `GURU_COLORS` in this module, plus the real spreadsheet gaining that tab and
its columns; the API module should need no edit. `calculateOutcomeFromAnalyses`
takes one analysis per colour (via spread) and compares against
`GURU_COLORS.length`, so it follows too — but note the scoring policy itself
(majority/tie handling for an even guru count) is deliberately undecided until a
colour is actually added. Do not add a colour without deciding that policy.

### Hub reads and the saved pod list

The home screen must not wait on the hub spreadsheet to show its pods.
`HubManager` owns the two hub reads: `Totals` (the pod list) and `All Threads`
(the Discord links).

- `loadThreads()` / `loadPods()` memoise their in-flight promise, so a caller
  that starts a read and a renderer that awaits one share a single request.
  Do not add a call site that bypasses `getThreads()` / `getPods()`.
- `All Threads` is read with `values.get` over A:N and its plain-text `Raw URL`
  column. The sheet's grid extent is much larger than its data (thousands of
  styled empty rows), so a grid read is the fallback only, for older hubs with
  no `Raw URL`.
- The pod list is persisted through `js/domain/hubCache.js` (localStorage key
  `HUB_PODS_CACHE`). `RecentPodsManager` paints that snapshot immediately and
  refreshes in the background. The cue is per-tile: each saved pod tile carries
  its own spinner while the refresh runs, so the cue stays attached to the tile
  and does not shift the grid. A failed refresh keeps the saved list and replaces
  each spinner with a stale marker; it must not clear the list.

## App Shell (`js/app/`)

The analysis session's mutable state lives on one object, not on the controller.

- `AppState` is the single source of truth for the open pod: `sheetData`
  (and its derived `spreadsheetId`), `rows`, `rowIndex`, `guruColor`,
  `signature`, `numDiscrepancies`, the deck-notes map/column map, the grouped
  `deckNotesEntries`/`deckNotesValues`, the resolved per-colour `columnIndex` and
  the `hub`. Mutate it only through its setters;
  `reset()` clears the per-pod fields but deliberately keeps `signature`, which
  belongs to the session rather than the pod. `currentRowKey()` /
  `findRowIndexByKey()` give a stable row identity (tab id + original row index)
  so a reload does not depend on the player names.
- `AnalysisController.state` is that object; the views (`analysisView`,
  `analysisRowRenderer`, ...) and the services (`analysisActions`,
  `analysisNavigation`, `analysisSessionLoader`) read it via `host.state`.
- `reload({ preservePosition })` in `analysisActions.js` is the only reload
  path. A failed refresh is non-fatal by design: the screen keeps its data.
  Concurrent reloads coalesce rather than racing: a refresh already in flight
  re-runs with the latest requested position, and it resolves that position
  *after* the fetch lands, so a user who clicks Next while the write-triggered
  refresh is in flight is not yanked back to the match they just solved.
  The current row's outputs are not left to `reload()` alone: a score/clear
  calls `refreshCurrentRow()`, which recomputes the discrepancy tally from
  `state.rows` and re-renders the buttons, analysis list, outcome and tally
  in place (no card re-fetch), so Unclaim flips to Clear My Result immediately
  rather than after the reload re-fetch returns. `render()` and
  `refreshCurrentRow()` share `renderRowOutputs()` so the two cannot drift, and
  `parseSheets` derives its count from the live rows via `countMyDiscrepancies`
  rather than trusting the fetch.
- Rendering is asynchronous (the analysis list awaits its Discord thread link,
  the card slots await Scryfall), so two renders can overlap — a score's
  `refreshCurrentRow()` and a reload's `render()`, or a reload and a Next. A
  slower older render must not paint its row over the newer one, or the screen
  flashes between two matches. `AnalysisRowRenderer` therefore hands each render
  a generation token (`_beginRender` / `_isCurrent`) and bails after every await
  once a newer render has started; `CardPresenter` keeps the same per-player
  guard so a stale image load cannot fill the slots. Any new awaited step inside
  `render()` / `renderRowOutputs()` / `renderAnalysisDisplay()` must re-check the
  token before writing, and the deck-notes gate shares `CardPresenter`, so keep
  the guard inside it rather than at the call sites.
- `renderRowOutputs()` paints the outcome and the scoring controls *before* the
  analysis list awaits its thread link; only the analysis list is deferred.
  Do not move the buttons back behind that await: it made the controls wait on
  the network after a score.
- `EventBus` / `APP_EVENTS` carry the login / logout / signature flow.
  `main.js` subscribes in `setupEventSubscriptions()`; `AuthManager` and
  `GuruSignature` emit and subscribe through the bus they are handed. Handler
  registration in `main.js` is guarded by `_domBound` / `_signatureHandlersBound`
  so it is idempotent.
- The claim actions are two separate controls: a single **Claim match** button,
  shown only on an unclaimed row, and an always-visible **Bulk claim** menu
  (`This deck`, `Inverses`). The menu performs the claim directly, so opening it
  is not itself a write; it stays available on a row claimed by this guru or by
  another, so the rest of the deck can still be picked up. `AnalysisView`
  (`renderBulkClaimControls` / `setClaimMatchVisible`) owns the counts and the
  disabled scopes, and `setClaimMatchVisible(true)` clears any leftover
  "Claiming..." spinner so an unclaim leaves the button ready. The matching rules
  stay pure in `js/domain/matchRows.js`: `getDeckStats` (same Player 1 deck) and
  `findInverseRows` / `getInverseStats` (that deck as Player 2). `AnalysisActions`
  routes both bulk scopes through `_claimRowSet`, which owns the checked write and
  the skipped-winner handling shared with the old deck claim.

### Sheet reads, writes and the clocks gate

A pod load must stay cheap: the scoring screen re-fetches on every reload, so
an extra round trip is felt on every score.

- `GoogleSheetsAPI.getSheetData()` reads the metadata sheet, Deck Notes and
  every guru window in **one** `values.batchGet`. Keep new pod-wide reads in
  that request rather than adding a `values.get`; both the fake-gapi unit
  fixture and the e2e stub support full ranges through `batchGet`.
- `getSheetMetadata()` caches titles/ids per spreadsheet. `getSheetData()`
  forces a fresh read so a pod load sees the current tabs; checked writes
  (`checkedUpdateSheetData`, `clearCell`, `clearCells`, `unhideGuruSheets`)
  reuse the cache. Do not reintroduce a metadata fetch on every write.
  `unhideGuruSheets()` updates the cached hidden flags in place.
- The clocks gate's hand-off deliberately re-fetches the pod: the gate can
  stay open for minutes while other gurus work, so the values read at load may
  be stale. That re-fetch is now one metadata read plus one `batchGet`, not a
  second full download; keep it. `startGuruing()` guards against a double
  click.
- The gate polls Deck Notes every 3s while visible. `pullUpdates()` skips
  while the tab is hidden or a pull is already in flight, and a
  `visibilitychange` handler pulls once when the guru returns. Keep the 3s
  cadence while visible; do not lengthen it, because several gurus fill clocks
  in parallel.
- Bulk claim sends only rows whose current-colour signature is still empty. It
  must apply `result.skipped` even when `updatedCells` is 0; that is the
  all-taken case. A single contested claim reads the winning signature from
  `result.skipped` and refreshes the row locally instead of reloading the pod.

### The guru signature

The guru signature is session identity, not reactive state. It is set once,
persisted, and only changes in exceptional circumstances, so it is modelled as a
mostly immutable value rather than a live field.

- `GuruSignature` (`js/modules/guruSignature.js`) is the **single owner** of the
  current value. It keeps `this.signature` in memory and delegates persistence to
  `UserPreferences` (Google appData, with a `localStorage` fallback when
  preferences are unavailable). Nothing else stores a copy.
- `AuthManager` deliberately holds **no** signature string. `this.guruSignature`
  is the injected owner object, and `getGuruSignature()` reads through it, so
  there is no stale duplicate to keep in sync. `main.js` wires the owner in after
  constructing both.
- `initSignature()` takes no argument: the owner loads the persisted value
  itself. `main.js:onUserLoggedIn` calls it after `UserPreferences` initialises.
  It is **idempotent**: `USER_LOGGED_IN` can still arrive more than once for one
  session (a genuine re-login, a restored session), so `initSignature` may be
  called again with the same value. When `initialized` is already true and the
  value is unchanged it must do nothing and emit no `onSignatureSet` —
  re-announcing an unchanged value looks like a change, tears the open pod down,
  and reopens it as a *second* controller while the first is still listening.
  This guard is the last line of defence, not the first: the token refresh below
  must not re-emit `USER_LOGGED_IN` at all.
- **A token refresh is not a login.** The access token expires after an hour, so
  `AuthManager` renews it in the background. That path (`attemptAutoReauth` →
  `applyRefreshedToken`) must set the token, persist it and re-arm the expiry
  timer **only** — it must never render the shell, reset the open pod, or emit
  `USER_LOGGED_IN`. Routing a refresh through `handleAuthSuccess` re-runs the
  whole login flow and is what returned a guru to the home input mid-session.
  - The token request needs a **user gesture**, so the expiry timer does not
    fire it directly: `setupReauthTimer` arms a one-shot `pointerdown`/`keydown`
    listener (`_armRefreshOnGesture`) and the refresh runs on the guru's next
    interaction. Firing it from a bare timer opens a Google screen with no
    gesture to attach it to, which is what strands a phone user there.
  - The armed listener is **visibility-scoped, not time-limited**. A
    `visibilitychange` handler removes the gesture listener while the page is
    hidden and re-adds it when the page returns, so a phone left locked or a
    guru who switches apps never fires a request in the background — and, just
    as importantly, a guru who comes back *after the token expired* still has
    the refresh armed for their first tap. Do not replace this with a
    "listener expires after N minutes" timeout: that drops the listener while
    the page is hidden, which is exactly the long-absence case it needs to
    cover. The watcher is installed for the whole session by `saveTokens` (a tab
    frozen *before* the expiry timer fires would otherwise resume with no
    watcher) and re-decides from the stored expiry on each resume, so a resume
    after a successful refresh arms nothing. Only `clearStoredAuth` tears it
    down.
  - `attemptAutoReauth` refuses to request a token without `{ userGesture: true }`
    and coalesces concurrent callers onto one `refreshPromise`. This gate is for
    the **mid-session** refresh only, where a bare timer would open a Google
    screen the guru cannot act on. It is **not** the load-time path: the two are
    deliberately separate, and conflating them is what broke installed-app
    sign-in.
- **Coming back at load is a silent sign-in, not a gesture-gated refresh.**
  `checkAuthStatus` must sign a remembered guru back in on page load with a
  silent token request (`_attemptSilentLogin`, `prompt: 'none'`). Opening the app
  *is* the gesture, so this is safe unattended and is the auto-login the installed
  app depends on: a standalone window cannot complete the interactive sign-in
  popup, so it must never be the only route to a session. Keep the three load
  branches — stored-but-expired, no stored token, and stored-token validation
  failure — all falling back to `_attemptSilentLogin()` before showing the login
  screen. A guru who did not tick "Remember me" gets no silent request.
  - This is distinct from the refresh rule below. `attemptAutoReauth` is the
    *renewal* of a session already open; `_attemptSilentLogin` is the *restore*
    of a session at start-up. A refresh keeps the guru in place; a silent
    sign-in completes the normal login flow through `handleAuthSuccess`.
- **A sign-in that never reports back must not strand the button.** The GIS
  token client can fail without ever calling `callback`: the popup is blocked or
  closed, or it opens and never hands the token back. The login token client
  therefore passes an `error_callback` and `login()` arms a `LOGIN_TIMEOUT_MS`
  backstop; both route to `_handleLoginFailure`, which releases the button and
  shows a reason. The refresh token client deliberately does **not** get the same
  treatment — a refresh is silent by design and `ensureValidToken()` already
  covers a stall. `_isStandaloneApp()` is what lets the failure message point an
  installed-app guru at the browser. Never let a failed sign-in leave the button
  on "Signing in..." or fail without a captured `warn` line saying which reason
  it was. Do not reinstate a proactive "sign-in only works in the browser" hint
  on the login screen: it was added on a mistaken reading of the bug (a
  standalone window *does* have an opener, and the popup behaves identically
  there), and a remembered guru signs in from the installed app perfectly well.
- `AnalysisController` receives a **snapshot string** at construction
  (`main.js` passes `guruSignature.getSignature()`), stored in
  `AppState.signature`. There is no `setGuruSignature`; a pod that is open cannot
  have its signature changed underneath it.
- Changing the signature is therefore an explicit restart. The change affordance
  is the header's `#guru-signature-display`, and the header is hidden while a pod
  is open (`#sheet-editor` fullscreen). To change it a guru leaves the pod first;
  the next `loadSheet` resolves the colour and rows against the new value.
- **A closed controller must unbind.** The scoring and navigation buttons are
  shared DOM, not owned by one controller. `AnalysisController.destroy()` (called
  when a signature change closes the pod) must tear down everything that attached
  a listener to those elements: `AnalysisView.destroy()` removes the
  claim/unclaim/clear/claim-deck handlers and `AnalysisEventBinder.destroy()`
  removes the win/tie/loss, navigation and `current-row-info` handlers. A
  surviving listener means one tap drives two controllers, each on its own row,
  so a score or Claim Deck writes a match the guru never touched. Any new
  listener on a shared element must be registered so it can be removed again.
- `APP_EVENTS` needs only `USER_LOGGED_IN`, `USER_LOGGED_OUT` and
  `REQUEST_GURU_SIGNATURE_CHANGE`. Do not add per-value signature events: the
  owner object makes them unnecessary.

### The clocks & notes gate (`js/modules/deckNotesEditor.js`)

While the guru sheets are hidden, the app shows the Deck Notes screen one deck
at a time before guruing can start. It is a gate and a view at once:

- `groupDeckNotes(values, columnMap)` in `js/domain/deckNotes.js` collapses each
  run of consecutive rows with the same decklist **and** identical editable data
  (clock + notes + additional notes) into one entry with `rows[]` write targets.
  The goldfish signature is not part of the identity. Non-consecutive repeats
  stay separate.
- `allClocksFilled` is the gate predicate; `deckNotesProgress` feeds the
  "X of M clocks filled" line. Gating is clocks-only (the signature is shown,
  not required).
- `DeckNotesView` (`js/ui/deckNotesView.js`) is DOM-only and reuses the analysis
  shell (`match-details` + `content-sidebar`) so one deck's cards sit on the left
  with the controls on the right, stacking under them on mobile.
- The deck-info panel is shared with the analysis screen via
  `js/ui/deckInfoView.js`; the gate passes `variant: 'prominent'` for larger,
  full-width edit affordances. Each field is a `.deck-field` that is itself the
  edit target (the whole area is clickable); the pencil is only an affordance.
  In the `prominent` variant the field carries a visible dashed frame and a
  hover state. Hovering the clock shows its goldfish signature(s) with the
  analysis screen's `.guru-signature-tooltip`.
- Card slots are shared too: `js/ui/cardSlotsView.js` holds the three
  `renderCardSlots*` helpers, and both `AnalysisView` and `DeckNotesView`
  delegate to them. Card *loading* goes through one `CardPresenter` in each
  screen, whose `loadPlayerCards(playerId, deck)` contract is
  `<playerId>-cards` (the gate uses `playerId: 'deck-notes'`). Both screens
  preload the *neighbours*, not the deck they are already fetching: the
  analysis screen warms the next empty match plus the adjacent rows
  (`rowsToPreload`), the gate warms the adjacent entries plus the next
  clock-less deck (`decksToPreload` in `js/domain/deckNotes.js`, which mirrors
  `nextWithoutClock`'s wrap). The one shared `ScryfallAPI` instance means those
  images are already cached when the gate hands off to analysis, so the same
  cards are not re-fetched.
- Saves go through `AnalysisController.saveDeckInfoField` →
  `AnalysisActions.saveDeckInfoField`, which resolves the grouped entry's
  `rows[]` and writes them all in one call (a clock edit also signs column C on
  every row). The gate therefore reuses the analysis write path rather than
  owning one.
- `AnalysisController.openDeckNotes()` opens the same screen from an active
  session; the **Deck Notes** button in the analysis controls triggers it and the
  screen offers **Back to analysis** instead of **Start guruing**. It passes
  `startDeckString: state.currentRow?.player1`, so the screen lands on the deck
  the open match is about rather than the first entry.
- The gate hides **Next without clock** once `allClocksFilled` is true: there is
  no empty clock left to jump to.
- The header's **Deck N of M** line (`#deck-notes-progress`) is clickable and
  opens `DeckTablePresenter` (`js/ui/deckTablePresenter.js`) over the shared
  `OverviewTableModal`, so the gate gets a jump-to-deck table shaped like the
  analysis screen's match table. The modal is generic: a caller passes `headers`
  and `bodyHtml`; the analysis `MatchTablePresenter` builds its rows the same
  way.
  - The deck table is flat — one row per deck, **no** `deck-group-header`
    rows (a grouped entry is a single deck, so grouping would be redundant).
    Unlike the match table, the P1 deck is a normal column.
  - The clock column shows the clock's **value**, not a checkmark. The
    signature and both notes columns are tagged `overview-table-optional` and
    hidden below 1000px, reusing the match table's breakpoint.
  - A deck whose goldfish signature matches `state.signature` gets the same
    `current-guru-row` highlight as the match table.

## Day and night theme

The app has a light (day) and dark (night) face. It is a **theming layer over the
existing design**, not a redesign: the layout, type and controls are unchanged;
only the palette follows the theme. The night face is the barbuz cool blue-black;
the day face is the app's existing neutral-light palette, so the two are not a
straight brightness swap. **Blue is the one colour that crosses both** — day uses
the darker tone, night the brighter one.

- **One source of truth:** the token blocks at the top of `styles/main.css`
  (`:root` for day, `html[data-theme='dark']` for night). Every colour in that
  file must be a `var(--token)`. A raw hex value below the token blocks is a
  bug: the night face cannot follow it. Add a token rather than a one-off colour.
- **No flash:** the inline script in `index.html` sets `data-theme` and the
  browser-chrome `theme-color` before first paint. It reads the same
  `stylus_theme` key that `CONFIG.STORAGE_KEYS.THEME` exposes, so changing one
  means changing the other. The script cannot import modules, which is why the
  key is duplicated there.
- **A stored choice wins; otherwise follow the OS.** `js/domain/theme.js` is the
  pure resolver (`resolveTheme`, `nextTheme`). An explicit toggle persists
  `light`/`dark`; no stored value means `prefers-color-scheme`. The toggle also
  listens for OS changes while no choice is stored.
- **The switch:** `js/ui/themeToggle.js` owns the delegation and persistence.
  Buttons use `[data-theme-toggle]`; a screen marks a slot with
  `<span data-theme-toggle-slot></span>` and calls `mountThemeToggles(root)` if
  it builds its DOM later (`deckNotesView` does this). A single delegated click
  handler serves every switch, so a new screen must not bind its own. The
  thumb/label state is CSS-driven from `html[data-theme]`; only `aria-checked`
  is synced in JS.
- **Every screen with its own chrome needs a switch**, because the header is
  hidden while a pod is open: the analysis `editor-controls` and the deck-notes
  `editor-controls` both carry a slot. Do not put one in the footer; the footer
  deployment switch is tester-only.
- **Inline styles in JS are part of the theme too.** Use classes from
  `main.css` (as `threadModal.js` does) instead of `style="color: …"`, or the
  element will keep a day colour on the night face.
- **Dark-only assets:** an asset drawn for the light face (e.g. the black
  Discord glyph) gets an `html[data-theme='dark']` filter/override rather than a
  second file, unless it is genuinely two-colour artwork.
- **Contrast:** day and night each clear WCAG AA for body text and controls. The
  night accent (`#3D7BFF`) is bright, so filled controls use `--accent-ink`
  (near-black) rather than white; day uses the darker `--accent` with white.
  Keep that pair together when adding a filled control.
- **`color-scheme`** is set per face, so native inputs, scrollbars and form
  controls follow; still set `background`/`color` explicitly on any new input,
  as browser defaults vary.

## Characterization (intentional current quirks)

`tests/unit/characterization.test.js` pins these. Each is labelled CONTRACT
(must not change) or ACCIDENT (free to fix later, but only deliberately):

- **CONTRACT** — `calculateOutcomeFromAnalyses` compares raw strings, so `'1.0'`
  vs `'1'` is a `Discrepancy`.
- **CONTRACT** — `Incomplete` / `Discrepancy` are exact capitalised strings.
- **CONTRACT** — the app never reads columns D (Outcome) or K (Inverse Check);
  it fetches only `A1:C1000` and `E1:F1000` and recomputes the outcome locally.
- **ACCIDENT** — the metadata sheet is headerless, so the parser's "skip header
  if present" comment never fires on real data. A *headered* metadata sheet does
  produce a spurious `variableName` key; synthetic fixtures hit that, real sheets
  do not. Do not "fix" one case into breaking the other.
- **ACCIDENT** — every cell arrives as a FORMATTED_VALUE string (`"1"`, `"0.5"`,
  `"0"`), never a number. The exported `.xlsx` storing floats is a file-format
  artefact, not the wire format the app sees.

## Repository Structure

```
the-stylus/
├── index.html                  # Single-page app markup (loads Google APIs + js/main.js as a module)
├── js/
│   ├── main.js                 # Entry point: ThreeCardBlindGuruTool bootstrap + init flow
│   ├── config.js               # Google OAuth client ID, scopes, discovery docs, localStorage keys
│   ├── app/                    # App-shell plumbing (no DOM)
│   │   ├── appState.js         # Analysis session state: one object, explicit mutators + reset()
│   │   └── events.js           # Local pub/sub + APP_EVENTS (login / logout / signature)
│   ├── domain/                 # PURE: no DOM, no gapi, no fetch, no instance state
│   │   ├── analyses.js         # outcome calc, normalize, labels, css class, correction string
│   │   ├── deckNotes.js        # deck-notes parsing/grouping + per-colour statistics
│   │   ├── diagnosticLog.js    # diagnostic-log formatting + redaction (buffer cap, filename)
│   │   ├── guruColor.js        # colour registry: fields, sheet names, merged-column layout
│   │   ├── hubCache.js         # persisted hub pod-list snapshot shape
│   │   ├── inverseCheck.js     # inverse-error detection helpers
│   │   ├── matchRows.js        # row model build + find first incomplete/discrepancy/mirror, deck stats
│   │   ├── recentEntries.js    # recent-pod/hub record shape + legacy sheetId fallback
│   │   └── theme.js            # pure day/night resolution + browser-chrome colours
│   ├── modules/                # ES6 class-based feature modules
│   │   ├── authManager.js
│   │   ├── deckNotesEditor.js         # Deck Notes gate controller: grouping, index, poll, hand-off
│   │   ├── googleSheetsAPI.js
│   │   ├── guruSignature.js
│   │   ├── hubManager.js
│   │   ├── recentPods.js
│   │   ├── scryfallAPI.js
│   │   ├── uiController.js            # Centralised event handling / status UI
│   │   └── userPreferences.js
│   ├── ui/                     # View / controller split; state lives in js/app/
│   │   ├── analysisController.js      # Slim orchestrator: state + service calls + view.render
│   │   ├── analysisActions.js         # Write/score workflows (set, claim, clear, reload)
│   │   ├── analysisNavigation.js      # Row movement: next/prev, skips, mirror, next deck
│   │   ├── analysisSessionLoader.js   # Sheet -> session state: colour, rows, start row
│   │   ├── analysisRowRenderer.js     # Per-row render pipeline + URL/title sync
│   │   ├── analysisEventBinder.js     # Scoring/nav button + thread-modal event wiring
│   │   ├── analysisView.js            # All DOM rendering for the scoring screen
│   │   ├── analysisWriter.js          # All spreadsheet writes for the scoring screen
│   │   ├── cardPresenter.js           # Scryfall card loading + preloading
│   │   ├── cardSlotsView.js           # Shared card-slot renderers (both screens)
│   │   ├── deckInfoView.js            # Shared deck-info panel (compact / prominent)
│   │   ├── deckNotesView.js           # All DOM rendering for the one-deck gate screen
│   │   ├── deckTablePresenter.js      # Deck-list body for the shared table modal
│   │   ├── guruColorSelector.js       # Colour dropdown, owns its dismiss listeners
│   │   ├── matchStatus.js             # Pure match-status descriptors/markup
│   │   ├── overviewTableModal.js      # Generic jump-to-row table modal (matches/decks)
│   │   ├── matchTablePresenter.js     # Row/status options for the match table
│   │   ├── themeToggle.js             # Day/night switch: mount, delegated click, persistence
│   │   ├── threadModal.js             # Create-thread modal, open/close/destroy
│   │   └── threadPresenter.js         # Builds the Discord thread text for a row
│   ├── services/               # Small infrastructure helpers
│   │   └── storage.js          # localStorage/sessionStorage wrapper: get/set/remove + JSON, safe when unavailable
│   └── utils/                  # Pure helper functions
│       ├── constants.js        # STATUS_TYPES, ANALYSIS_VALUES, TIME_CONSTANTS
│       ├── domUtils.js         # Safe DOM access (getElement/waitForElement/addEventListenerSafe)
│       ├── log.js              # logger + bounded diagnostic buffer (debug gated by ?debug)
│       ├── podUtils.js         # pod name <-> code conversion
│       └── urlUtils.js         # Sheet URL validation/parsing/sanitising
├── styles/main.css             # All application styles + day/night token blocks
├── sw.js                       # Service worker: APP_VERSION, precache list, Scryfall cache
├── site.webmanifest            # PWA manifest
├── favicons/ images/           # Static assets
├── tests/
│   ├── unit/                   # node:test suites (node --test)
│   ├── e2e/                    # Playwright specs + in-browser Google/Scryfall stubs
│   └── fixtures/               # Shared sheet-data fixtures and fake gapi
├── CHANGELOG.md                # Release notes; top heading names the release
├── playwright.config.js        # Playwright config (dev-only; serves files statically)
├── .github/
│   ├── workflows/
│   │   ├── tests.yml           # CI: runs unit + e2e on push/PR to main
│   │   └── release.yml         # Tags the release named by CHANGELOG.md
└── package.json                # Metadata + dev-only test scripts (no runtime deps)
```

## Development Workflow

No install or build is required. Serve the files statically:

```bash
python -m http.server 8000   # then open http://localhost:8000
```

- Always start by reading `index.html` and `js/main.js`.
- Modules use ES6 `import`/`export`; follow the import chain to understand dependencies. Import paths are **case-sensitive**.
- Google APIs are loaded from CDN, so the app needs network access to fully run.
- Verify syntax without a build tool: `node -c <file>` (no ESLint config exists; `node --check` is equivalent).
- There is a CI workflow at `.github/workflows/tests.yml` that runs both suites
  on pushes and pull requests to `main`. Ask before adding further workflows.

### Testing

The app has no backend and the public app ships zero dependencies, so tests must
run without Google credentials, without network access, and without adding
anything to the shipped bundle. Playwright is a **devDependency only** — never
add a runtime dependency or reference test files from `index.html`/`sw.js`.

```bash
npm install                    # installs Playwright (dev only)
npm run test:e2e:install       # one-time Chromium + Firefox download
npm test                       # unit + e2e
npm run test:unit              # node:test only (fast, no browser)
npm run test:e2e               # Playwright only
```

**Unit tests** (`tests/unit/`, built-in `node:test`, no dependencies):
- `js/utils/*` and `js/domain/*` are pure and imported directly.
- `AnalysisController` UI-flow methods (e.g. `processDeckNotes`) are tested via
  `Object.create(AnalysisController.prototype)` and an explicit fake `this`. The
  constructor calls `bindEvents()` and needs a DOM, so do not `new` it in unit
  tests. Most scoring and row logic lives in `js/domain/` and is imported
  directly, so only a few UI-flow methods still need this scaffolding.
- `GoogleSheetsAPI` is tested against a fake global `gapi` (`tests/fixtures/fakeGapi.js`)
  that records requests. Tests assert on the requests and the transformations.
  Change the module to read `gapi` lazily; do not capture it at import time.
- `characterization.test.js` pins the intentional current quirks (labelled
  CONTRACT or ACCIDENT) so a behaviour change shows up as a test diff. Read the
  header before changing one of its expectations.

**E2E tests** (`tests/e2e/`): Playwright drives the real app in Chromium and
Firefox over `python -m http.server`. `tests/e2e/stubs.js` installs an
in-browser model of a spreadsheet plus stubs for `gapi`, Google Identity
Services, Drive appData and Scryfall images. The Google CDN scripts and OpenID
endpoints are blocked by `page.route`. Tests assert on real cells written by the
app, which is what catches off-by-one/column-mapping regressions.

`playwright.config.js` defines one project per engine, and both run as gates:
the app ships to Firefox users, and a Chromium-only run cannot catch a
Firefox-only regression. Playwright's Firefox is its own patched build, so it
is a close proxy for stock Firefox, not an exact one. Do not drop either
project to shorten CI without deciding the compatibility trade-off.

Notes:
- The stub replaces `navigator.serviceWorker` with an inert fake, so a test can
  dispatch `controllerchange` through
  `window.__stylus.dispatchControllerChange()` and prove the app does not reload
  the page under an open sign-in popup. Do not reload from `controllerchange`:
  the reload orphans an open Google sign-in popup (Firefox leaves it stuck) and
  can interrupt a scoring session. The new shell applies on the next load.
- Keep fixtures shaped like the real API payloads (ragged rows, header row at
  range index 0) so parsing paths stay honest.
- The stub's token client resolves synchronously by default, which hides any
  race between a refresh and a write. `deferTokenResponse()` /
  `resolveToken()` hold the response open so a test can prove a write waited for
  it (see `authRefresh.spec.js`, which scores a match on the refreshing tap).
- `popupToken()` makes the next token request open a real popup window whose
  Allow button returns the token through the client callback, so
  `loginFailure.spec.js` exercises the popup/opener path as well as the
  callback. The popup is still the stub, not Google: the suite never contacts
  the real OAuth endpoint.
- `clipboard.spec.js` reads the real clipboard. Chromium needs a
  `clipboard-read`/`clipboard-write` grant; Playwright's Firefox rejects that
  grant but allows the read after the click, so grant only on Chromium.
- Because the stub removes the service worker, the e2e suite does not cover
  registration or offline caching. Check that path separately (or add a
  dedicated spec) when touching `sw.js`.
- The stub records `spreadsheetId` but does not validate it, so a write that
  names the wrong spreadsheet still lands in the modelled cells. Assert on the
  batchUpdate `spreadsheetId` (as `app.spec.js` does) when touching a write
  path: the file id and the tab id are easy to swap and only the real API
  rejects the mix-up.
- The stub honours `updateSheetProperties` (sets the modelled `hidden` flag), so
  `unhideGuruSheets` is observable and the clocks gate can hand off to analysis.
  A synthetic fixture can seed hidden guru tabs with `realPodSpreadsheet({
  guruHidden: true })`.
- `values.batchGet` returns the full grid for each range, so it serves both the
  pod's window reads and a checked write's single-cell reads. Parsed A1 columns
  are 0-based, so it adds 1 when indexing the modelled cells. Keep that offset
  when adding a reader — an off-by-one here makes `checkedUpdateSheetData`'s
  precondition fail and silently skips the write.
- Some tests intentionally document current quirks rather than desired behaviour
  (look for the "Characterization:" comments). Update those deliberately.

**Real-pod fixtures** (`tests/fixtures/realPod.js`): a trimmed but structurally
faithful excerpt of a real exported pod workbook, used by `tests/unit/realPod.test.js`
and `tests/e2e/realPod.spec.js`. Hand-written fixtures encode guesses about the
sheet layout; these encode what a live sheet actually contains, and that is what
catches schema drift. Keep them in sync if the sheet format changes. Facts they
pin down, each of which a synthetic fixture had wrong or absent:
- Guru sheets are 13 columns wide (A:M). The app reads A:C (base, Red only) and
  E:F (per colour). Columns G:I mirror the other gurus; K/L are Inverse Check
  and Inverse ID#; M is a Discord thread link.
- Headers are prose ("Player 1 (On the Play)", "ID#"), matched by substring.
  Do not shorten them.
- The metadata sheet is **headerless**: row 1 is already data. The app's
  "skip header row" comment therefore never fires on real data, which is why
  the spurious `variableName` key seen with a headered fixture does not appear.
- Deck Notes header order is `Decklists | Goldfish Clock | Signature | Notes |
  Additional Notes`. "Signature" here is the *goldfish* signature; the app
  resolves it through its alias list.
- The real pod is **finished** — every row has three agreeing analyses. The
  completion path and the "nothing to write" path are only reachable with this
  fixture. To exercise scoring, blank a cell deliberately (see
  `blankFirstAnalysis` in `tests/e2e/realPod.spec.js`).
- **Derived columns are the trap when blanking.** The real sheet computes
  D (Outcome) and K (Inverse Check) from the E/G/I analysis cells, so clearing
  an analysis clears them via recalculation. The stub does not evaluate
  formulas, so deleting only column E leaves `Outcome = "1"` beside an empty
  analysis — a state the sheet cannot produce. Always blank through
  `clearAnalysisLikeRealSheet(sheet, row, analysisCol)`, which clears E, D and
  K together and leaves the hand-entered L (Inverse ID#) alone. `L` is a row
  reference, not derived.
- The app never reads D or K: it fetches only `A1:C1000` and `E1:F1000` and
  recomputes the outcome locally via `calculateOutcomeFromAnalyses`. The
  fixture's K values are modelled as `1 - mirror outcome` — they are not real
  sheet data, and exist purely so blanking stays honest. Do not write tests
  asserting that D or K affect the app — the app cannot see them.
- On write, the stub does not recompute D/K the way the real sheet would, so
  post-write assertions should target E/F (the columns the app actually writes).
- Cells arrive as FORMATTED_VALUE strings ("1", "0.5", "0"), never numbers. The
  exported .xlsx stores floats; that is a file-format artefact, not the wire
  format the app sees.
- Decklists are pipe-separated and rendered as separate card lines; the pipes
  are not shown to the user.

### Previewing changes with a local mock

When the user asks for a preview that bypasses Google login, build a temporary
mock outside the repository. Never put a login bypass in app code, `sw.js` or
`index.html` that ships: the only safe place for it is the throwaway copy.

The recipe that worked:

1. Copy the shipped static files to `/tmp/stylus-mock` — `index.html`, `sw.js`,
   `site.webmanifest`, `js/`, `styles/`, `images/`, `favicons/`.
2. In the copy's `index.html`, remove the two Google CDN `<script>` tags
   (`https://apis.google.com/js/api.js` and
   `https://accounts.google.com/gsi/client`) and add
   `<script src="mock-login.js"></script>` in `<head>`. It must run before the
   app's module script.
3. `mock-login.js` is a browser-side version of the in-page worker in
   `tests/e2e/stubs.js` (`installStubs`'s `addInitScript` body). If a previous
   copy exists at `/tmp/stylus-mock/mock-login.js`, reuse it; otherwise rebuild
   from that file. It must define:
   - `window.gapi` with `load`, `client.init`, `setToken`, and the modelled
     `sheets` (`spreadsheets.get`, `values.get` / `batchGet` / `batchUpdate` /
     `clear` / `batchClear`) and `drive.files` / `request` clients.
   - `window.google.accounts.oauth2.initTokenClient` returning a client whose
     `requestAccessToken` calls `callback` immediately with a mock
     `access_token` and a long `expires_in`.
   - A `fetch` override for `openidconnect.googleapis.com/v1/userinfo`
     returning a mock email.
   - `delete Navigator.prototype.serviceWorker`, so the real worker cannot
     serve a stale shell or reload the page mid-preview.
4. Seed a restored session before the app modules run:
   `access_token`, a future `token_expiry`, `remember_user=true`, `user_id`,
   `guru_signature` (use `alice` so the sample pod opens on the current guru's
   matches), and `recent_pods`. The Drive preference file must also return
   `{ guruSignature: 'alice', recentPods: [{ spreadsheetId: 'mock-pod-1',
   title: 'Test Pod', url, ... }], recentHubs: [], schemaVersion: 1 }`.
5. Model a sample pod with four guru rows, a `Deck Notes` sheet and no metadata
   sheet. Use real card names (`Black Lotus | Channel | Fireball`, etc.) so
   Scryfall serves real card art. Leave one row unscored for the current guru,
   one unclaimed row, and one row with disagreeing analyses so the discrepancy
   path is visible.
6. Serve the copy on a work-host port:
   `cd /tmp/stylus-mock && python3 -m http.server 12000 --bind 0.0.0.0`.
   The preview is the work-1 host; `/?pod=mock-pod-1` goes straight to analysis
   and `/` is the signed-in home with an **Open Test Pod** link.
7. Add a small mock banner only in the copy so a tester knows the data is fake.

Check light and night on the home header, analysis controls, deck notes and the
thread modal. The mock directory and `mock-login.js` are not committed, not
referenced by `index.html` / `sw.js`, and must stay outside the repository.

### CI billing

This repository is public, so standard GitHub-hosted runners are free and
unlimited for it; only the minutes cap applies to private repos. Storage is the
part that is *not* unlimited, even here. Consequences for the test workflow:

- Traces upload **only on failure** (`if: failure()`), with `retention-days: 7`.
  `trace: 'retain-on-failure'` means a green run writes no trace at all, and a
  failing test is ~500 KB, so this stays far inside the 500 MB GitHub Free
  allowance. Do not switch to uploading the HTML report on every run: it is
  ~4 MB per run and would accumulate.
- Artifacts share a pooled allowance with GitHub Packages and are billed by
  GB-hour. Keep `retention-days` low on any new upload step and set
  `if-no-files-found: ignore`.
- Avoid larger runners. They are always charged, even for public repositories or
  when plan quota is unused.
- The two-engine e2e run is the main wall-clock cost: Firefox adds a ~110 MB
  browser download (plus shared system libraries) and roughly doubles the e2e
  phase. Both stay inside the free public-repo runner allowance, so the cost is
  feedback time, not money. If that ever needs trimming, run Firefox only on
  pull requests or as a separate job rather than dropping the project.

Traces capture request and response bodies verbatim. That is fine while the E2E
suite runs against synthetic stubs, but pointing it at a real spreadsheet would
put real match data in a downloadable artifact.

Keep `runs-on: ubuntu-latest` (a standard runner) and the browser cache stays
under the separate 10 GB-per-repository cache allowance.

`release.yml` is the other workflow and is deliberately tiny: it runs only on a
push to `main` that touches `CHANGELOG.md`, takes no artifact, and uploads
nothing, so it costs a couple of minutes at most. It is the only workflow that
needs `contents: write` (to create the tag), and it is granted exactly that and
nothing else. Keep it that way — a release job that can also write packages or
deploy is a needless privilege.

### Updating the service worker cache

When you add, remove, or rename a file under `js/`, `styles/`, `images/`, or `favicons/`, you must keep the precache list in `sw.js` (`urlsToCache`) in sync, or the file will be missing offline.

### Bumping the version

`APP_VERSION` at the top of `sw.js` (format `vYYYYMMDD`, with a trailing letter
such as `vYYYYMMDDb` when more than one bump lands on the same day) is a
**service-worker cache token, not a release name**, and `main.js` parses it for
the footer. `README.md` covers when to bump it. The constraint that matters
here: do not read a release out of this string, and do not try to keep it in
step with the tag — a refactor with no user-visible effect legitimately leaves
the same value on more than one commit.

### Release identity and tagging

A **release** is named by CalVer `YYYY.MM` (`YYYY.MM.PATCH` for a fix between
monthly releases) and identified by an annotated git tag `vYYYY.MM`. The
human-facing procedure lives in `README.md`; this section records the mechanism
and its constraints.

- The single source of truth is the top release heading in `CHANGELOG.md`
  (`## [2026.10] - 2026-10-23`). A `## [Unreleased]` heading above it is ignored.
- The workflow matches the first `## [YYYY.MM]` heading itself, in one step, so
  the tag and the release notes come from the same line and cannot disagree.
  There is no helper module to keep in sync.
- It is idempotent: an existing tag means no-op, so a re-run, a docs-only edit
  or a replayed promotion is safe. `workflow_dispatch` is the escape hatch if a
  push run was missed. (The workflow itself is described under CI billing.)

The heading format is load-bearing, not cosmetic — see `README.md` for the
rule. An agent editing `CHANGELOG.md` must preserve it exactly.

Do not confuse the three version-like values:

| Value | Meaning | Bumped when |
| --- | --- | --- |
| `APP_VERSION` (`sw.js`) | Service-worker cache token | Any user-visible change |
| `vYYYY.MM` (git tag) | Release identity | Monthly, from `CHANGELOG.md` |
| `SCHEMA_VERSION` (`userPreferences.js`) | Persisted-data shape | The appData shape changes |

`package.json`'s `version` is unused and deliberately left alone; it is not
published, so aligning it would only create a third source of truth.

### Work happens in staging first, always

`barbuz/the-stylus-staging` is the working repository; `barbuz/the-stylus` is
production. **Do all work here first, get it tested, and only then merge to the
production repo.** This is the standing procedure for every change, not a
per-task choice:

1. Branch, implement and test in `the-stylus-staging`.
2. Merge to the staging `main` and let it deploy to the preview site.
3. Once the change has been verified on the preview, promote it to the
   production repo (`barbuz/the-stylus`) with the monthly merge described under
   "Promoting staging to production" below. Changes accumulate in staging and
   cross over together; do not hand-replay individual commits onto production
   unless something is urgent enough to skip the monthly cadence.

Do not open PRs against or push to the production repo until the staging copy has
been tested. The two repositories are independent copies (see below), so a change
merged in staging does not appear in production by itself.

**Agents do not merge PRs.** The procedure above describes the project's release
flow, not a grant of authority to an agent: opening a PR is the end of an agent's
job. Do not merge it or delete its branch unless the user explicitly asks. Leave
the PR open with its CI status for the user to review and merge themselves.

### Production and preview deployments

The app ships from two GitHub Pages project sites on the same origin
(`barbuz.github.io`), differing only by path. `README.md` lists them and
describes what a user sees; this section records why they are built that way and
what must not change.

Both use GitHub's *legacy* Pages build ("Deploy from a branch", `main` / root),
matching the app's no-build-step design: pushing to `main` is the deploy. Do not
add a Pages Actions workflow unless legacy builds are retired; the test workflow
in `tests.yml` is the only workflow the project needs.

`DEPLOYMENTS` in `js/config.js` is the source of truth for the paths and display
names; **if a path here is wrong, deep-link routing and the switch button break
silently**. It must agree with the two paths in `README.md`.

Sharing an origin is deliberate — it is what lets a user keep their session,
guru signature and recent pods across a switch — and it has consequences:

- The service-worker app-shell cache is namespaced by base path
  (`DEPLOYMENT_ID` in `sw.js`). Without that, one deployment's `activate` step
  evicts the other's shell once both run the same `APP_VERSION`.
- `preferred_deployment` in `localStorage` records which deployment *this
  browser* wants deep links to open in. It is only written by an explicit
  switch, never by merely visiting a site. Absent or unknown means "leave me
  where the link points", so ordinary visitors are never bounced. The routing
  rule itself is the pure `resolveDeploymentRedirect()` in `js/utils/urlUtils.js`.
- Shared links generated by the app (`showCreateThreadModal`) always point at the
  production path; the recipient's own preference decides where they land.

`js/main.js` calls `applyDeploymentPreference()` before authentication and
returns early when it redirects. Adding a third deployment means extending
`DEPLOYMENTS`; `alternateDeploymentUrl()` only knows how to flip between exactly
two, so it would need revisiting.

The preview deployment must stay reachable: do not gate it, and do not let
automation or a stale `preferred_deployment` strand a tester on production.
Leaving both deployments at the same `APP_VERSION` is fine, because the caches
are namespaced.

### Promoting staging to production (the monthly merge)

The repositories are **independent copies**, but their histories are connected,
so a promotion is an **ordinary merge** — do not reach for
`--allow-unrelated-histories`. Do it in a clone of the **production** repo, with
staging added as a remote named `staging`:

```bash
git fetch origin main && git fetch staging main

git checkout -B release/sync origin/main
git merge staging/main
```

That is the whole procedure. Merge it into `main` (a **merge commit** — see
below), and pushing `main` is the deploy; Pages rebuilds by itself. Staging is
the source of truth for the app.

**Merge commits, never squash or rebase.** The parent link is the mechanism: it
is what makes the next month an ordinary merge. A squash produces the right
*tree* but loses the link, resetting the merge base to the pre-sync commit, so
every later month conflicts on edits that are not really in conflict (production
touching one region, staging another). It also strands the promotion back on a
`read-tree` path that replaces production's tree wholesale and silently destroys
any production-only hotfix. Rebase is not available anyway: the branch carries
merge commits, so GitHub reports `rebaseable: false`.

Two things to check before opening the PR:

1. **That the merge is clean.** A plain merge should report no conflicts. If it
   conflicts, something was changed on production without being replayed on
   staging — resolve it on staging first, not in the merge, so the next month
   stays clean.
2. **Compare the trees** before opening a PR into production's `main`.

The full monthly sequence is therefore:

1. On **staging**, add the `## [YYYY.MM] - YYYY-MM-DD` section to `CHANGELOG.md`
   and merge it to staging `main`. That tags and releases `vYYYY.MM` in staging
   and deploys the preview.
2. Test on `https://barbuz.github.io/the-stylus-staging/?pod=<POD_ID>`.
3. On **production**, run the merge above and open the PR, including the
   release's `## [YYYY.MM]` section from `CHANGELOG.md` in the PR description
   so the reviewer can read the release notes without opening the file. Unwrap
   its hard-wrapped lines first (one line per paragraph and per list item):
   GitHub renders a single newline in a PR description as a hard break, so
   pasting the file verbatim turns every 80-column wrap into a broken line.
   Merging it tags and releases `vYYYY.MM` in production too, because the
   promotion carries the changelog entry that `release.yml` reads.

`CHANGELOG.md` needs no separate production commit: the promotion carries it,
which touches it, which triggers `release.yml`. Verify the tag and the release
appear in production, then check
`https://barbuz.github.io/the-stylus/?pod=<POD_ID>`.

`release.yml` requests `contents: write` to create the tag, so **Settings →
Actions → General → Workflow permissions** must be write in both repositories.
If a promotion fails with a 403 on the tag step, that setting is the first thing
to check.

**The preview repository is a manual copy.** GitHub cannot fork a repository into
the same owner account, so no git remote links it to production and pushing to
production does not update it. If a preview-only fix becomes permanent, it is a
change to the staging copy only and must be replayed on production by hand.

A promotion adds a production commit that staging does not have (the merge), so
production runs ahead of staging until the next promotion brings staging's work
across again. That is normal and is what the next month's merge resolves; it is
not a reason to push production's history back into staging.

### The deployment switch lives in the footer

The footer switch is a **convenience for testers, not a headline control**. It
belongs in the footer and nowhere else: the footer is below the fold, so a normal
user has to scroll to the very bottom to meet it and most never will. That is the
whole of the design intent — keep it out of the working area, don't go further.

- It offers a route to the *other* deployment and records the tester's choice, so
  the pod links they open afterwards land in the same version.
- It never appears on the login screen because `setupDeploymentSwitch()` runs
  from `bindEvents()` after authentication.
- Both deployments draw it (each offering the other), so a tester who followed a
  production link can still find their way back to preview.

Don't move it into the header or the scoring UI. Equally, don't gate it away or
fade it into invisibility: testers need to be able to find it once they know to
look, and hiding it outright strands them on whichever version a shared link
opened. If you add a third deployment, revisit `alternateDeploymentUrl()`, which
only flips between exactly two.

## Conventions

- **Indentation:** 4 spaces. Never tabs.
- **Quotes:** single quotes, with backticks for template literals. Double quotes only for HTML attributes inside template strings.
- **Modules:** `export class X` with a `constructor` that wires dependencies; shared helper functions live in `js/utils/` as named exports.
- **DOM access:** use helpers from `js/utils/domUtils.js` (`getElement`, `waitForElement`, `addEventListenerSafe`) rather than direct `document.getElementById`, so missing elements degrade gracefully.
- **Storage:** route browser persistence through `js/services/storage.js` (`getItem` / `setItem` / `removeItem` and the JSON variants) rather than calling `localStorage` directly; it degrades to a no-op when storage is unavailable or throws. Keys still come from `CONFIG.STORAGE_KEYS`.
- **Logging:** use `logger` from `js/utils/log.js`. `logger.debug` is suppressed from the console unless `?debug` is in the URL or `window.__stylusDebug = true`; `logger.warn` / `logger.error` always pass through, so keep genuine failure paths on those. Independently of the flag, every call is captured in a 500-entry ring buffer (oldest dropped) and mirrored into `sessionStorage`; a **Report a bug** button on the analysis screen and in the footer hands the whole redacted log to the hub's feedback page (`js/domain/feedback.js`, `js/domain/diagnosticLog.js`). Never log whole response objects, tokens or emails — capture redacts known-sensitive keys and email shapes, but the call site should not rely on it.
  - **The buffer is the scarce resource, not the console.** It is a fixed 500 entries and a working session produces far more, so a line that a bug report would not miss must not consume a slot — it evicts the setup and teardown lines that actually explain the bug. `logger.trace` is the escape hatch: it reaches the console under `?debug` like `debug`, but is **never captured**. A trace line is gone from the log a report carries, and a guru on a phone cannot open a console, so demote deliberately.
  - **Demote by volume, not by repetition.** The rule is not "moved to trace if it repeats"; it is "moved to trace if it is *large or valueless*". A line that is small and carries content stays on `debug` even if it fires many times (a hub title, a column mapping, a pod count), because a report needs the value and the line costs little. A line that is huge or carries nothing goes to `trace` even if it fires once (a whole-sheet dump). When a line is *both* large *and* carries content, **compact it instead of dropping it** — keep a one-line summary on `debug` and the full object on `trace` (e.g. the merged sheet logs its row count; the preferences dump logs its pod/hub counts and whether the signature is set).
  - **Never drop the only record of a value a report needs.** Before demoting, ask what the report would say without it: a write line without the written value, a load line without the row count, a signature line without the signature. Keep or compact those. Absence of a success line is only acceptable when a *failure* is logged on `warn`/`error` somewhere else, so a reader can still tell "did not happen" from "happened silently".
  - **Tag actor identity.** `AnalysisController` numbers itself (`this.label`, e.g. `#2`) and `AnalysisWriter` stamps every write with it, because the scoring screen is rebuilt on every pod open and a bug can leave two live at once. Keep new lifecycle lines tagged; when a write goes through `AnalysisWriter`, the single `✍️ <label> <action> -> <ranges> = <value>` line is the record — the full payload stays on `trace`. Do not re-add a second captured dump of the same write at the API layer.
  - **One line per event, ranges not cells.** `compressRanges` turns a 20-row claim into `71-90:5`. Prefer a compact summary line plus a `trace` detail over a captured per-cell dump.
  - **Log the branch, not just the outcome.** The resume double-claim bug lived in an early-return inside `GuruSignature.initSignature`; the fix is only diagnosable in a report if the log says *which* branch ran. Where a function has a path that a bug could take, log the path (e.g. `initSignature: unchanged, no-op` vs `initSignature: announcing …`).
- **Event handling:** register UI events in `uiController.js` / the owning module's setup method rather than inline `onclick` handlers.
- **Config:** `js/config.js` holds the public OAuth client ID and storage keys. Do not move secrets here; `public/js/config.local.js` is gitignored for local overrides.
- **Sheet ids:** `spreadsheetId` is the spreadsheet file id (the `batchUpdate` / `values.get` target); `sheetId` is the numeric tab id inside it (Google's own `updateCells.start.sheetId`). Never use `sheetId` for the file — passing the tab id where the file id belongs makes the real API 404, and the e2e stub does not catch it. The persisted recent-pods/hubs records are the one place the old key lingers: they are shared with production via localStorage and Drive appData, so new writes use `spreadsheetId` while reads still accept the legacy `sheetId` through `js/domain/recentEntries.js`. That fallback is temporary and marked `LEGACY`; drop it once no old records remain.
- **No new dependencies:** the project deliberately loads everything from CDNs and ships no bundler. Confirm with the user before adding a package. Playwright is the one agreed exception, and it is dev-only: it must never be imported by app code or added to `sw.js`/`index.html`.
- **Commits:** short imperative subjects, often `<Area>: <change>` (e.g. `Fix next button not going to current guru's matches first`).
- **Pull requests:** open a PR and stop there. Never merge it or delete its branch unless the user explicitly asks. See "Work happens in staging first" above.

## Keeping Docs in Sync

**One owner per fact.** `README.md` is written for humans — gurus and
contributors — and owns how to use the app, how to run it, how to cut a release
and what the two deployments are. This file is written for agents and owns the
constraints: what must not change, and why. Where the two overlap, README states
it plainly for a human and this file states the rule; neither restates the
other's version. Add the detail to whichever file owns it and leave the other
alone, rather than updating both.

Write constraints, not history. A rule earns its place by changing what a future
change does — "never squash a promotion" does; "we deleted X last month" does
not. When a file or feature is removed, drop the text that described it rather
than leaving a tombstone behind.

After code changes:

1. Update the Repository Structure above if files were added/removed/renamed.
2. Update `README.md` if user-facing behaviour or usage changed.
3. Bump `APP_VERSION` in `sw.js` if the change is user-visible.
4. Add a bullet to the top `## [YYYY.MM]` section of `CHANGELOG.md` for a
   user-visible change; the release workflow tags from that heading.

## Troubleshooting

- **`gapi is not defined` / `ERR_BLOCKED_BY_CLIENT`:** expected in sandboxed or offline environments where Google APIs cannot load. These are not app bugs; focus on whether the page structure and modules loaded.
- **Module fails to load:** check the exact path and casing of the import.
- **Stale behaviour after editing:** the service worker may be serving a cached build. Bump `APP_VERSION` and hard-reload, or unregister the worker in devtools.
- **Sheet fails to parse:** inspect the URL handling in `js/utils/urlUtils.js`; Discord-pasted links can carry trailing characters, which `sanitizeUrlParam` strips.
- **Syntax check:** `node -c <filename>`.