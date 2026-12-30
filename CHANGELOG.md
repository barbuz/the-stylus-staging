# Changelog

The Stylus is versioned by CalVer: `YYYY.MM`, with `YYYY.MM.PATCH` for a fix
shipped between monthly releases.

The top release heading is the release identity. The release workflow reads it
and tags that commit `v<version>`. Add a new `## [YYYY.MM]` section when cutting
a release; `## [Unreleased]` may sit above it and is ignored.

Each release lists what changed for a guru, with the PR number that carried it.
Compare this file between the two deployments to see what production is missing.

## [Unreleased]

### Added

- **Claim match** is now a single button shown only on unclaimed matches, beside
  an always-available **Bulk claim** menu for **This deck** (every match with the
  current Player 1 deck) and **Inverses** (every match where that deck is Player
  2). Picking a scope performs the claim directly, and the menu stays reachable
  even when the current match is already claimed

### Fixed

- The **Claim match** button no longer stays stuck on "Claiming..." after you
  claim a match and then unclaim it
- On mobile, Win / Tie / Loss now sit above the claim and unclaim controls
- When a match is claimed by another guru, the current colour's line shows the
  colour and the claiming guru's signature instead of "You"

### Changed

- The **Log** button in the footer and on the analysis screen is now
  **Report a bug**. It carries the whole diagnostic log to the feedback page
  instead of downloading a `.txt`: the page shows the log, lets you drop it, and
  sends it with your description, so there is no file to find and attach and no
  step to remember

## [2026.12] - 2026-12-17

Monthly promotion to production. It carries the day/night theme, the fan content
disclaimer, the cached hub pod list, and the batched reads that make loading,
claiming and scoring faster.

### Added

- A **Day / Night** switch, available in the header and in the analysis and
  deck-notes controls. The app follows your device's light/dark preference by
  default and remembers an explicit choice. Night is a cool blue-black face;
  day keeps the existing light layout with the same blue family
- A **fan content disclaimer** in the footer. The Stylus is unofficial Fan
  Content and uses Wizards of the Coast art, and the footer now says so in
  Wizards' own wording

### Changed

- A month's hub opens from its saved pod list straight away and refreshes in
  the background. While that refresh runs each pod tile shows its own spinner,
  so you know the list may be out of date without the rest of the grid moving,
  and if the refresh fails the saved list stays with a stale marker on each
  tile. Opening a match also reads the hub's thread links once instead of twice,
  and only the rows that actually exist, which makes the hub much quicker to
  load at the start of a session
- Loading and scoring are much faster. A pod load asks Google Sheets for all its
  ranges in one request and keeps the tab list for the session, so claiming a
  deck no longer re-reads it, and starting guruing after the clocks gate re-reads
  the pod in two requests instead of eight. Scoring a match re-reads the pod in
  two requests instead of seven. The clocks gate only polls while it is on
  screen, the scoring buttons no longer wait for the Discord thread link, and
  Claim deck sends only the matches that are still unclaimed

### Fixed

- A new service worker no longer reloads the page mid-session. The reload could
  orphan Google's sign-in popup in Firefox and leave it stuck open, and it could
  interrupt a match you were scoring. The update applies on your next visit
  instead

## [2026.11] - 2026-11-15

Monthly promotion to production. It carries the session-lifecycle fixes (silent
sign-in restore, in-place token refresh, no double-claim on resume),
generation-guarded rendering, the Unclaim All button and a leaner diagnostic
log.

### Added

- An **Unclaim All (N)** button, shown next to Unclaim Match while a match you
  have claimed is open. It releases every match you have claimed but not yet
  scored, in one action, so you can hand back claims you have not got to
  (#23, #24)

### Changed

- The downloaded diagnostic log is much smaller and easier to read. The scoring
  session is now identified by a short id, so every write says which session
  made it (and what value it wrote), and the log records each app boot and each
  phone lock/unlock. Whole sheet dumps and other repeated noise are no longer
  included, so the file a guru attaches to a bug report keeps the events that
  explain the problem instead of being pushed out by detail (#26)

### Fixed

- Signing in from the installed app works again. A change meant to keep a
  long session alive also stopped the app signing a remembered guru back in when
  it reopened, so an installed app (which has no browser tab to fall back to)
  was left on the sign-in screen and the sign-in button could sit on
  "Signing in..." with nothing happening. Reopening the app now restores your
  session silently, exactly as it used to, and if a sign-in ever does not
  complete the button is released and you are told what to do (#28)
- Reopening the app (for example after locking the phone) no longer claims
  matches you did not touch. A resume re-ran the login flow, which treated the
  unchanged signature as a change, tore the open pod down and reopened it as a
  second session while the first was still listening — so one tap on Claim Deck
  or a score ran twice, each time on a different match (#25)
- Scoring a match no longer briefly flashes the match you were just on, and
  moving quickly through matches no longer shows a previous match's cards: an
  overlapping background refresh or a slow card load could paint its row over
  the one you had moved to. Renders are now generation-guarded, so only the
  newest one writes after an await (#22)
- A silent Google sign-in refresh no longer drops you back to the home screen or
  strands you on a Google page. The refresh used to re-run the whole login flow,
  which reset the open pod; it now renews the token in place and leaves you
  exactly where you are. Because the browser only allows that refresh with a
  recent tap or keypress, it waits for your next interaction instead of trying
  (and failing, or hanging on a Google screen) while your phone is locked
- Scoring a match on the very tap that renews your sign-in now waits for the new
  token before writing, so the score lands on a valid session instead of being
  sent with the expired one and failing. The same applies if you come back to
  the app after it has been in the background past the expiry: the first tap
  renews the sign-in, and the action that tap performs still completes. If the
  renewal is slow, a "Renewing your sign-in..." note appears so the pause is
  explained rather than looking like a frozen button (#27)

## [2026.10.1] - 2026-11-10

### Fixed

- Clear My Result and Unclaim Match sit after Next again, as they did before the
  analysis-screen split moved them
- The "Choose Your Guru Color" screen no longer appears twice when a pod load is
  started twice in quick succession (a double-click or double Enter), or when a
  double-click on Start guruing hands off from the deck-notes gate with an
  unknown signature

## [2026.10] - 2026-10-23

First monthly promotion to production. It carries the whole analysis-screen
refactor plus the deck-notes gate, the guru-colour registry, the diagnostic log
and the preview deployment switch.

### Added

- Deck Notes gate: one deck at a time, with clocks, notes and goldfish
  signatures, shown before guruing starts (#11, #12, #13, #14)
- A jump-to-deck table on the gate, and card preloading for neighbouring decks
  (#13, #16)
- A downloadable diagnostic log for bug reports, redacted and versioned (#8)
- A preview deployment switch in the footer, with deep-link routing (#28)
- The guru-colour registry, so the sheet schema derives from one definition

### Changed

- The analysis screen is split into an app-shell state object and view modules
  (#23)
- The guru signature is a single immutable session value
- Recent pods and hubs persist `spreadsheetId`; legacy `sheetId` is still read

### Fixed

- Win/Tie/Loss writes no longer send the tab id where the file id belongs
- Deck notes no longer truncated when a decklist starts with a number (#12)
- Next no longer snaps back while guruing, and status refreshes immediately
  (#15)
