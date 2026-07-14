/**
 * Tests for the self-watchdog's hook-heartbeat check (Task P3).
 *
 * The 2026-07-13 rate-limit stall showed the watchdog warning
 * "[WATCHDOG] Stop hook has not fired..." every minute for 8.5 hours while
 * Claude was rate-limited — exactly when the Stop hook is expected to stay
 * silent (rate-limited sessions emit no Stop events).
 *
 * The Check 4 decision is extracted into `decideHookWatchdogWarning` so the
 * three fixes are unit-testable without running the 60s setInterval or
 * touching live state:
 *   1. No warning while status.json has an active detection.
 *   2. Reworded message that names the benign explanation.
 *   3. Rate-limited to at most once per hour.
 *
 * Run: npx jest tests/hook-watchdog.test.js
 */

const { decideHookWatchdogWarning } = require('../auto-resume-daemon');

const ONE_HOUR_MS = 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * ONE_HOUR_MS;
const NOW = Date.parse('2026-07-13T20:00:00.000Z');

function baseParams(overrides = {}) {
  return {
    heartbeatAgeMs: TWO_HOURS_MS + 30 * 60 * 1000, // 2.5h stale
    thresholdMs: TWO_HOURS_MS,
    claudeRunning: true,
    activeDetection: false,
    lastWarnedAtMs: null,
    nowMs: NOW,
    ...overrides,
  };
}

describe('decideHookWatchdogWarning', () => {
  test('warns when age > threshold, claude running, no active detection, not recently warned', () => {
    const d = decideHookWatchdogWarning(baseParams());
    expect(d.warn).toBe(true);
    expect(d.message).toBe(
      '[WATCHDOG] No Stop events in 2.5h — sessions may be idle, or the hook may be deregistered.'
    );
  });

  test('suppresses the warning while status.json has an active detection', () => {
    const d = decideHookWatchdogWarning(baseParams({ activeDetection: true }));
    expect(d.warn).toBe(false);
    expect(d.message).toBeUndefined();
  });

  test('suppresses the warning when last warned less than an hour ago', () => {
    const d = decideHookWatchdogWarning(
      baseParams({ lastWarnedAtMs: NOW - (ONE_HOUR_MS - 60 * 1000) })
    );
    expect(d.warn).toBe(false);
  });

  test('warns again once more than an hour has passed since the last warning', () => {
    const d = decideHookWatchdogWarning(
      baseParams({ lastWarnedAtMs: NOW - (ONE_HOUR_MS + 1000) })
    );
    expect(d.warn).toBe(true);
  });

  test('warns when exactly at the one-hour rate-limit boundary', () => {
    const d = decideHookWatchdogWarning(baseParams({ lastWarnedAtMs: NOW - ONE_HOUR_MS }));
    expect(d.warn).toBe(true);
  });

  test('formats the age to one decimal place', () => {
    const d = decideHookWatchdogWarning(
      baseParams({ heartbeatAgeMs: 8.5 * ONE_HOUR_MS + 3 * 60 * 1000 })
    );
    expect(d.warn).toBe(true);
    expect(d.message).toContain('8.6h');
  });

  test('does not warn when claude is not running', () => {
    const d = decideHookWatchdogWarning(baseParams({ claudeRunning: false }));
    expect(d.warn).toBe(false);
    expect(d.message).toBeUndefined();
  });

  test('does not warn when age is under the threshold', () => {
    const d = decideHookWatchdogWarning(baseParams({ heartbeatAgeMs: ONE_HOUR_MS }));
    expect(d.warn).toBe(false);
  });

  test('does not warn when age exactly equals the threshold', () => {
    const d = decideHookWatchdogWarning(baseParams({ heartbeatAgeMs: TWO_HOURS_MS }));
    expect(d.warn).toBe(false);
  });
});
