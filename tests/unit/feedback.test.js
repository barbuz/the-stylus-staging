import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ATTACHMENT_KEY,
    FEEDBACK_APP,
    FEEDBACK_URL,
    buildFeedbackAttachment
} from '../../js/domain/feedback.js';
import { formatLogArguments } from '../../js/domain/diagnosticLog.js';

const entry = (message) => ({
    timestamp: '2026-12-17T22:00:00.000Z',
    level: 'DEBUG',
    message
});

test('feedback: the page is named by the slug it reads', () => {
    assert.equal(FEEDBACK_APP, 'the-stylus');
    assert.equal(FEEDBACK_URL, 'https://barbuz.github.io/feedback/?app=the-stylus');
    assert.equal(ATTACHMENT_KEY, 'barbuz_feedback_attachment');
});

test('feedback: the attachment names the app and the moment it was taken', () => {
    const at = new Date(2026, 11, 17, 22, 0, 0);
    const attachment = buildFeedbackAttachment([entry('row 1 parsed')], {
        at,
        version: 'v20261212a'
    });

    assert.equal(attachment.app, 'the-stylus');
    assert.equal(attachment.at, at.getTime());
    assert.equal(attachment.version, 'v20261212a');
    assert.equal(attachment.label, 'diagnostic log');
});

test('feedback: the text is the whole log, header and entries', () => {
    const attachment = buildFeedbackAttachment([entry('row 1 parsed')], {
        version: 'v20261212a',
        deploymentLabel: 'production',
        url: 'https://barbuz.github.io/the-stylus/?pod=ABC',
        userAgent: 'test-agent',
        debug: false
    });

    assert.match(attachment.text, /^the stylus — diagnostic log/);
    assert.match(attachment.text, /Version: v20261212a \(production\)/);
    assert.match(attachment.text, /URL: https:\/\/barbuz\.github\.io\/the-stylus\/\?pod=ABC/);
    assert.match(attachment.text, /\[2026-12-17T22:00:00\.000Z\] DEBUG {2}row 1 parsed/);
});

test('feedback: a log with no entries still carries its header', () => {
    const attachment = buildFeedbackAttachment([], { version: 'v1' });

    assert.match(attachment.text, /\(no log entries\)/);
    assert.equal(attachment.version, 'v1');
});

test('feedback: an unknown version never reaches the page as undefined', () => {
    assert.equal(buildFeedbackAttachment([], {}).version, 'unknown');
});

test('feedback: the text is redacted before it leaves the app', () => {
    // Entries are redacted at capture time, so this mirrors the buffer's own path.
    const attachment = buildFeedbackAttachment([entry(formatLogArguments(['owner alice@example.com']))], {
        version: 'v1',
        userAgent: 'agent alice@example.com'
    });

    assert.doesNotMatch(attachment.text, /alice@example\.com/);
    assert.match(attachment.text, /\[redacted\]/);
});
