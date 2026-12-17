/**
 * The handoff to the hub's feedback page.
 *
 * The apps and the hub share `barbuz.github.io`, so `localStorage` crosses
 * between them: this module writes the log under the agreed key and names the
 * app in the URL, and the page reads it, shows it, and sends it with the report.
 * Pure apart from nothing at all — the caller does the writing.
 */

import { formatDiagnosticLog } from './diagnosticLog.js';

/** Must match the `?app=` slug on the hub's feedback page. */
export const FEEDBACK_APP = 'the-stylus';
export const FEEDBACK_URL = `https://barbuz.github.io/feedback/?app=${FEEDBACK_APP}`;

/** The key `/feedback/` reads; see the hub's AGENTS.md. */
export const ATTACHMENT_KEY = 'barbuz_feedback_attachment';

/**
 * Build what the page will read: the whole redacted log, plus enough for the
 * page to name it and to ignore a stale one.
 *
 * The whole log goes, not a summary. It is user-initiated, it is redacted at
 * capture time, and the page shows it in full before anything is sent — so the
 * reporter can read it and drop it, which is a better guard than a truncation
 * nobody can see.
 */
export function buildFeedbackAttachment(entries = [], meta = {}) {
    const at = meta.at instanceof Date ? meta.at.getTime() : Date.now();

    return {
        app: FEEDBACK_APP,
        at,
        version: String(meta.version ?? 'unknown'),
        label: 'diagnostic log',
        text: formatDiagnosticLog(entries, { ...meta, generatedAt: new Date(at) })
    };
}
