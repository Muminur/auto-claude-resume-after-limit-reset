/**
 * Tests for the offset-aware transcript poller (2026-07-14 incident, T3-poller).
 *
 * The 30s poller is the redundant safety net behind the fs.watch watcher and
 * the Stop hook. These tests pin the fixes the incident required:
 *
 *   F1/C1  poller scans via scanFileTail (metadata-first classifyEntry) and
 *          wraps the result as {detected:true,...} — so the genuine metadata
 *          shape (error:"rate_limit" + assistant text) is finally visible.
 *   M5     detected_via is carried into the poll-written status.
 *   M4     tail reads are 64KB (an event beyond 16KB but within 64KB is found).
 *   F6     ALL recent .jsonl are scanned newest-first (not only the newest one).
 *   M2     a one-shot 2h catch-up window finds events older than 10 min.
 *   loop   offset map + last-handled marker prevent re-detecting/​re-resuming the
 *          same event — both when the poller detected it and when another
 *          component (watcher/hook) did and then cleared status.
 *
 * Run: npx jest tests/transcript-poll-scan.test.js
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// Redirect HOME to a temp dir BEFORE requiring the daemon so every path the
// daemon computes at load (projects dir, status.json, marker) is isolated.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-scan-home-'));
os.homedir = jest.fn().mockReturnValue(TEST_HOME);

const daemon = require('../auto-resume-daemon');

const PROJECTS_DIR = path.join(TEST_HOME, '.claude', 'projects');
const AUTO_DIR = path.join(TEST_HOME, '.claude', 'auto-resume');
const STATUS_FILE = path.join(AUTO_DIR, 'status.json');
const MARKER_FILE = path.join(AUTO_DIR, 'last-handled-reset.json');

const TEN_MIN_MS = 10 * 60 * 1000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

// --- fixture builders ------------------------------------------------------
// Fixture hygiene: build the "You've hit your ... limit · resets ..." sentence
// and the "type":"rate_limit_error" shape by concatenation so the raw source
// bytes never contain one contiguous matchable string.
function limitText(kindPrefix, resetClause, apostrophe = "'") {
  return 'You' + apostrophe + 've hit your ' + kindPrefix + 'limit' +
    (resetClause ? ' · resets ' + resetClause : '');
}

function genuineMetaLine(text) {
  return JSON.stringify({
    type: 'assistant',
    error: 'rate_limit',
    isApiErrorMessage: true,
    apiErrorStatus: 429,
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] },
  });
}

function serverSideLine() {
  // Server-side 429 that must NEVER be detected (not a usage limit).
  const text = 'API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited';
  return JSON.stringify({
    type: 'assistant', error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
}

function fileDumpPoisonLine() {
  // A Read-tool file dump (numbered cat -n lines) that merely quotes the API
  // error shape from source — the 2026-07-13 hardening must keep this inert.
  const shape = '"type": "rate_limit_' + 'error"';
  const dump = '1\tconst RATE = /x/;\n2\t' + shape + '\n3\treturn null;';
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', content: dump }] },
  });
}

function fillerLine(i) {
  // Ordinary assistant turn — no limit/usage/quota keyword, so scanFileTail's
  // quick pre-check skips it without a JSON parse. Padded to ~200 bytes.
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: 'ordinary reply number ' + i + ' ' + 'x'.repeat(150) }] },
  });
}

function writeTranscript(relPath, lines, mtimeAgeMs = 0) {
  const full = path.join(PROJECTS_DIR, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, lines.join('\n') + '\n', 'utf8');
  if (mtimeAgeMs > 0) {
    const t = new Date(Date.now() - mtimeAgeMs);
    fs.utimesSync(full, t, t);
  }
  return full;
}

function readStatusFile() {
  if (!fs.existsSync(STATUS_FILE)) return null;
  return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
}

function interval() { return daemon.runTranscriptPollPass({ windowMs: TEN_MIN_MS }); }
function catchup() { return daemon.runTranscriptPollPass({ windowMs: TWO_HOURS_MS }); }

beforeEach(() => {
  try { fs.rmSync(PROJECTS_DIR, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
  try { fs.unlinkSync(STATUS_FILE); } catch {}
  try { fs.unlinkSync(MARKER_FILE); } catch {}
  daemon._resetPollState();
});

afterAll(() => {
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
});

describe('poller: detection via scanFileTail (F1/C1/RC1)', () => {
  test('detects the genuine metadata shape the old hook path could not see', () => {
    const text = limitText('session ', '5:30pm (Asia/Dhaka)');
    writeTranscript('proj-a/s.jsonl', [genuineMetaLine(text)]);

    const r = interval();

    expect(r.wrote).toBe(true);
    const status = readStatusFile();
    expect(status).not.toBeNull();
    expect(status.detected).toBe(true);
    expect(status.detection_source).toBe('transcript_poll');
    expect(new Date(status.reset_time).getTime()).toBeGreaterThan(Date.now());
  });

  test('carries detected_via:"metadata" into the poll-written status (M5)', () => {
    const text = limitText('weekly ', '10am (Asia/Dhaka)');
    writeTranscript('proj-a/s.jsonl', [genuineMetaLine(text)]);

    expect(interval().wrote).toBe(true);
    expect(readStatusFile().detected_via).toBe('metadata');
  });

  test('does NOT detect a server-side 429 ("not your usage limit")', () => {
    writeTranscript('proj-a/s.jsonl', [serverSideLine()]);
    const r = interval();
    expect(r.wrote).toBe(false);
    expect(readStatusFile()).toBeNull();
  });

  test('does NOT detect a numbered file-dump quoting the error shape (07-13 hardening)', () => {
    writeTranscript('proj-a/s.jsonl', [fileDumpPoisonLine()]);
    const r = interval();
    expect(r.wrote).toBe(false);
    expect(readStatusFile()).toBeNull();
  });
});

describe('poller: 64KB tail reads (M4)', () => {
  test('finds an event ~40KB from the end (beyond a 16KB tail, within 64KB)', () => {
    const text = limitText('session ', '1am (Asia/Dhaka)');
    const lines = [genuineMetaLine(text)];
    // ~40KB of filler AFTER the event: out of a 16KB tail, inside a 64KB tail.
    for (let i = 0; i < 210; i++) lines.push(fillerLine(i));
    const full = writeTranscript('proj-a/s.jsonl', lines);
    expect(fs.statSync(full).size).toBeGreaterThan(20 * 1024);
    expect(fs.statSync(full).size).toBeLessThan(64 * 1024);

    expect(interval().wrote).toBe(true);
    expect(readStatusFile().detection_source).toBe('transcript_poll');
  });
});

describe('poller: multi-file scan, newest first (F6)', () => {
  test('detects an event in the second-newest file when the newest has none', () => {
    const text = limitText('session ', '5:30pm (Asia/Dhaka)');
    // Older file carries the event; newest file is event-free.
    writeTranscript('proj-old/s.jsonl', [genuineMetaLine(text)], 3000);
    writeTranscript('proj-new/s.jsonl', [fillerLine(1), fillerLine(2)], 0);

    const r = interval();
    expect(r.wrote).toBe(true);
    expect(r.file).toContain('proj-old');
  });

  test('a stale event in a NEWER file does not mask a fresh event in an older file (B)', () => {
    // Newest file: genuine limit but with a past ISO reset -> stale.
    const staleText = limitText('session ', '') + ' (2020-01-01T00:00:00.000Z)';
    writeTranscript('proj-new/s.jsonl', [genuineMetaLine(staleText)], 0);
    // Older file: fresh limit that rolls forward to a future reset.
    const freshText = limitText('session ', '5:30pm (Asia/Dhaka)');
    writeTranscript('proj-old/s.jsonl', [genuineMetaLine(freshText)], 3000);

    const r = interval();
    expect(r.wrote).toBe(true);
    expect(r.file).toContain('proj-old');
    expect(new Date(readStatusFile().reset_time).getTime()).toBeGreaterThan(Date.now());
  });
});

describe('poller: startup catch-up window (M2)', () => {
  test('2h catch-up finds an event written 30 min ago', () => {
    const text = limitText('session ', '5:30pm (Asia/Dhaka)');
    writeTranscript('proj-a/s.jsonl', [genuineMetaLine(text)], 30 * 60 * 1000);

    expect(catchup().wrote).toBe(true);
    expect(readStatusFile()).not.toBeNull();
  });

  test('the 10-min interval window ignores an event written 30 min ago', () => {
    const text = limitText('session ', '5:30pm (Asia/Dhaka)');
    writeTranscript('proj-a/s.jsonl', [genuineMetaLine(text)], 30 * 60 * 1000);

    expect(interval().wrote).toBe(false);
    expect(readStatusFile()).toBeNull();
  });

  test('a passed reset from a 90-min-old event stays PAST (anchored on the event timestamp, not rolled forward)', () => {
    // Incident shape: the event was written well before the daemon scanned it.
    // Anchored on the event's OWN timestamp, "try again in 30 minutes" resolves
    // to eventTs+30min (~60 min in the past) — inside the 2h non-stale window,
    // so the poller writes it and the daemon can resume immediately. Anchored on
    // 'now' (the pre-fix bug) it would instead land 30 min in the FUTURE.
    // "try again in N" keeps this assertion TZ/date-independent.
    const eventTs = new Date(Date.now() - 90 * 60 * 1000);
    const text = limitText('', '') + ' · ' + 'try again in ' + '30 minutes';
    const line = JSON.stringify({
      type: 'assistant', error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429,
      timestamp: eventTs.toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
    writeTranscript('proj-a/s.jsonl', [line], 90 * 60 * 1000);

    const r = catchup();
    expect(r.wrote).toBe(true);
    const resetMs = new Date(readStatusFile().reset_time).getTime();
    // Same-day past reset (event + 30 min), NOT now + 30 min.
    expect(resetMs).toBeLessThan(Date.now());
    expect(resetMs).toBeGreaterThan(Date.now() - 2 * 60 * 60 * 1000);
  });
});

describe('poller: no re-detection after a successful resume (loop guard)', () => {
  test('poller-detected path: offset map suppresses a second scan of the same bytes', () => {
    const text = limitText('session ', '5:30pm (Asia/Dhaka)');
    writeTranscript('proj-a/s.jsonl', [genuineMetaLine(text)]);

    expect(interval().wrote).toBe(true);   // pass 1 detects
    daemon.clearStatus();                  // simulate resume: status cleared, marker written
    expect(readStatusFile()).toBeNull();

    const r2 = interval();                 // pass 2, file unchanged
    expect(r2.wrote).toBe(false);
    expect(readStatusFile()).toBeNull();
  });

  test('cross-component path: marker suppresses a first poller sighting of an already-handled event', () => {
    // A DIFFERENT component (watcher/hook) detected and wrote status; the poller
    // never scanned this file, so its offset map is empty for it.
    const text = limitText('session ', '5:30pm (Asia/Dhaka)');
    const reset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    daemon.writeStatusAtomic({
      detected: true, reset_time: reset, timezone: 'Asia/Dhaka',
      last_detected: new Date().toISOString(), message: text, detection_source: 'process_watcher',
    });
    writeTranscript('proj-a/s.jsonl', [genuineMetaLine(text)]);

    daemon.clearStatus();                  // marker written from the active status
    daemon._resetPollState();              // simulate the file being first-seen by the poller

    const r = interval();                  // 30s tick right after the resume
    expect(r.wrote).toBe(false);
    expect(readStatusFile()).toBeNull();
  });
});

describe('last-handled marker', () => {
  test('clearStatus() records the handled reset (detected -> cleared)', () => {
    const text = limitText('session ', '5:30pm (Asia/Dhaka)');
    const reset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    daemon.writeStatusAtomic({
      detected: true, reset_time: reset, timezone: 'Asia/Dhaka',
      last_detected: new Date().toISOString(), message: text,
    });

    daemon.clearStatus();

    const marker = daemon.readLastHandledReset();
    expect(marker).not.toBeNull();
    expect(marker.message).toBe(text);
    expect(fs.existsSync(STATUS_FILE)).toBe(false);
  });

  test('resetStatus() (manual reset) records the handled reset too', () => {
    const text = limitText('weekly ', '10am (Asia/Dhaka)');
    const reset = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    daemon.writeStatusAtomic({
      detected: true, reset_time: reset, timezone: 'Asia/Dhaka',
      last_detected: new Date().toISOString(), message: text,
    });

    daemon.resetStatus();

    const marker = daemon.readLastHandledReset();
    expect(marker).not.toBeNull();
    expect(marker.message).toBe(text);
  });

  test('message key blocks a same-text event even when reset_time differs by >60s (roll-forward safe)', () => {
    const text = limitText('session ', '5:30pm (Asia/Dhaka)');
    // Marker reset is 25h off — a reset-only key would NOT match after the
    // parseResetTime roll-forward; the message key must still block it.
    daemon.writeLastHandledReset(text, new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString());
    writeTranscript('proj-a/s.jsonl', [genuineMetaLine(text)]);

    const r = catchup();
    expect(r.wrote).toBe(false);
    expect(r.reason).toBe('already-handled');
  });
});

describe('isAlreadyHandled', () => {
  const r1 = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  test('matches on message even with a far-apart reset_time', () => {
    const marker = { message: 'm', reset_time: new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString() };
    expect(daemon.isAlreadyHandled(marker, { message: 'm', reset_time: r1 })).toBe(true);
  });
  test('matches on reset within 60s even with a different message', () => {
    const near = new Date(new Date(r1).getTime() + 30 * 1000).toISOString();
    expect(daemon.isAlreadyHandled({ message: 'a', reset_time: r1 }, { message: 'b', reset_time: near })).toBe(true);
  });
  test('does not match on a different message and a far reset', () => {
    const far = new Date(new Date(r1).getTime() + 5 * 60 * 1000).toISOString();
    expect(daemon.isAlreadyHandled({ message: 'a', reset_time: r1 }, { message: 'b', reset_time: far })).toBe(false);
  });
  test('null marker is never a match', () => {
    expect(daemon.isAlreadyHandled(null, { message: 'm', reset_time: r1 })).toBe(false);
  });
});
