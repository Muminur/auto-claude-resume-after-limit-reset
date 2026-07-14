/**
 * Tests for the transcript poller's active-detection update rule (Task P2).
 *
 * The poller must no longer early-return whenever any detection is active.
 * Instead it applies the SAME rule as the watcher: replace an active
 * detection only when the new reset differs from the existing one by more
 * than 60s, and write atomically (.tmp + rename).
 *
 * The per-tick decision is extracted into `decideTranscriptPollWrite` and the
 * write into `writeStatusAtomic` so both are unit-testable without running the
 * 30s setInterval or touching live state.
 *
 * Run: npx jest tests/transcript-poll-active-detection.test.js
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// Redirect the home dir to a temp dir BEFORE requiring the daemon so the
// atomic write helper never touches the live ~/.claude/auto-resume state.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-test-home-'));
os.homedir = jest.fn().mockReturnValue(TEST_HOME);

const { decideTranscriptPollWrite, writeStatusAtomic } = require('../auto-resume-daemon');

const STATUS_FILE = path.join(TEST_HOME, '.claude', 'auto-resume', 'status.json');
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

// A fresh, non-stale reset time (1 hour out) reused across cases.
function freshReset(offsetMs = 60 * 60 * 1000) {
  return new Date(Date.now() + offsetMs).toISOString();
}

afterAll(() => {
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
});

describe('decideTranscriptPollWrite', () => {
  test('skips when the transcript yields no detection', () => {
    const d = decideTranscriptPollWrite(null, { detected: false }, { staleThresholdMs: TWO_HOURS_MS });
    expect(d.write).toBe(false);
  });

  test('skips (stale) when the reset is far in the past', () => {
    const result = { detected: true, reset_time: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(), timezone: 'UTC', message: 'x' };
    const d = decideTranscriptPollWrite(null, result, { staleThresholdMs: TWO_HOURS_MS });
    expect(d.write).toBe(false);
    expect(d.reason).toBe('stale');
  });

  test('writes a fresh detection when none is active', () => {
    const reset = freshReset();
    const result = { detected: true, reset_time: reset, timezone: 'UTC', message: 'limit' };
    const d = decideTranscriptPollWrite(null, result, { staleThresholdMs: TWO_HOURS_MS });
    expect(d.write).toBe(true);
    expect(d.status.detected).toBe(true);
    expect(d.status.reset_time).toBe(reset);
    expect(d.status.detection_source).toBe('transcript_poll');
  });

  test('updates an active detection when the new reset differs by more than 60s (later)', () => {
    const existingReset = freshReset(60 * 60 * 1000);
    const newReset = freshReset(60 * 60 * 1000 + 5 * 60 * 1000); // +5 min
    const current = { detected: true, reset_time: existingReset };
    const result = { detected: true, reset_time: newReset, timezone: 'UTC', message: 'limit' };
    const d = decideTranscriptPollWrite(current, result, { staleThresholdMs: TWO_HOURS_MS });
    expect(d.write).toBe(true);
    expect(d.reason).toBe('update-active');
    expect(d.status.reset_time).toBe(newReset);
  });

  test('updates an active detection when the new reset differs by more than 60s (earlier)', () => {
    const existingReset = freshReset(2 * 60 * 60 * 1000);
    const newReset = freshReset(60 * 60 * 1000); // 1h earlier
    const current = { detected: true, reset_time: existingReset };
    const result = { detected: true, reset_time: newReset, timezone: 'UTC', message: 'limit' };
    const d = decideTranscriptPollWrite(current, result, { staleThresholdMs: TWO_HOURS_MS });
    expect(d.write).toBe(true);
    expect(d.status.reset_time).toBe(newReset);
  });

  test('skips an active detection when the new reset is within 60s', () => {
    const existingReset = freshReset(60 * 60 * 1000);
    const newReset = new Date(new Date(existingReset).getTime() + 30 * 1000).toISOString();
    const current = { detected: true, reset_time: existingReset };
    const result = { detected: true, reset_time: newReset, timezone: 'UTC', message: 'limit' };
    const d = decideTranscriptPollWrite(current, result, { staleThresholdMs: TWO_HOURS_MS });
    expect(d.write).toBe(false);
    expect(d.reason).toBe('active-within-threshold');
  });

  test('replaces an active detection whose existing reset is missing/invalid', () => {
    const reset = freshReset();
    const current = { detected: true, reset_time: 'not-a-date' };
    const result = { detected: true, reset_time: reset, timezone: 'UTC', message: 'limit' };
    const d = decideTranscriptPollWrite(current, result, { staleThresholdMs: TWO_HOURS_MS });
    expect(d.write).toBe(true);
    expect(d.status.reset_time).toBe(reset);
  });

  test('carries fresh last_detected/message/detection_source on the written status', () => {
    const reset = freshReset();
    const result = { detected: true, reset_time: reset, timezone: 'Asia/Dhaka', message: 'fresh poll message' };
    const nowISO = '2026-07-14T00:00:00.000Z';
    const d = decideTranscriptPollWrite(null, result, { staleThresholdMs: TWO_HOURS_MS, nowISO });
    expect(d.status.message).toBe('fresh poll message');
    expect(d.status.timezone).toBe('Asia/Dhaka');
    expect(d.status.detection_source).toBe('transcript_poll');
    expect(d.status.last_detected).toBe(nowISO);
  });
});

describe('writeStatusAtomic', () => {
  beforeEach(() => {
    try { fs.unlinkSync(STATUS_FILE); } catch {}
    try { fs.unlinkSync(STATUS_FILE + '.tmp'); } catch {}
  });

  test('writes status.json and leaves no .tmp behind', () => {
    const status = {
      detected: true,
      reset_time: freshReset(),
      timezone: 'UTC',
      last_detected: new Date().toISOString(),
      message: 'poll limit',
      detection_source: 'transcript_poll',
    };
    writeStatusAtomic(status);
    expect(fs.existsSync(STATUS_FILE)).toBe(true);
    expect(fs.existsSync(STATUS_FILE + '.tmp')).toBe(false);
    const written = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    expect(written.detection_source).toBe('transcript_poll');
    expect(written.message).toBe('poll limit');
  });
});
