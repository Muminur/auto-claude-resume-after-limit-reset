/**
 * Tests for plugin-version resolution in the daemon/hook launcher.
 *
 * Regression: the plugin cache can hold several extracted versions side by side
 * (e.g. 1.16.3 and 1.19.0). The resolver did a depth-first search and returned
 * the FIRST auto-resume-daemon.js found; since directory listings are
 * alphabetical, the oldest version sorted first and permanently shadowed every
 * newer build — so installed updates never actually ran.
 */

const {
  sortEntriesPreferLatest,
  shouldRestartForVersion,
} = require('../scripts/ensure-daemon-running');

const names = (entries) => entries.map((e) => e.name);
const mk = (arr) => arr.map((name) => ({ name }));

describe('sortEntriesPreferLatest', () => {
  test('orders version directories highest-first', () => {
    const sorted = sortEntriesPreferLatest(mk(['1.16.3', '1.19.0', '1.18.0']));
    expect(names(sorted)).toEqual(['1.19.0', '1.18.0', '1.16.3']);
  });

  test('compares numerically, not alphabetically (1.20.0 > 1.9.0 > 1.19.0 order)', () => {
    // Alphabetically "1.20.0" < "1.9.0" and "1.19.0" < "1.9.0"; numerically the
    // opposite. This is the exact failure that pinned the daemon to an old build.
    const sorted = sortEntriesPreferLatest(mk(['1.9.0', '1.20.0', '1.19.0']));
    expect(names(sorted)).toEqual(['1.20.0', '1.19.0', '1.9.0']);
  });

  test('the original bug case: 1.16.3 must NOT sort before 1.19.0', () => {
    const sorted = sortEntriesPreferLatest(mk(['1.16.3', '1.19.0']));
    expect(names(sorted)[0]).toBe('1.19.0');
  });

  test('version directories sort before non-version names', () => {
    const sorted = sortEntriesPreferLatest(mk(['node_modules', '1.19.0', 'src', '1.20.0']));
    expect(names(sorted).slice(0, 2)).toEqual(['1.20.0', '1.19.0']);
    expect(names(sorted).slice(2).sort()).toEqual(['node_modules', 'src']);
  });

  test('sorts in place and returns the same array', () => {
    const entries = mk(['1.16.3', '1.19.0']);
    const result = sortEntriesPreferLatest(entries);
    expect(result).toBe(entries);
  });

  test('handles a single version and empty input', () => {
    expect(names(sortEntriesPreferLatest(mk(['1.19.0'])))).toEqual(['1.19.0']);
    expect(sortEntriesPreferLatest([])).toEqual([]);
  });
});

describe('shouldRestartForVersion (session-start update adoption, upgrade-only)', () => {
  test('restarts when the active version is newer than the running version (upgrade)', () => {
    // /plugin update activated 1.20.0 but the long-lived daemon still runs 1.16.3
    expect(shouldRestartForVersion('1.16.3', '1.20.0')).toBe(true);
  });

  test('does NOT restart when already on the active version (no loop)', () => {
    expect(shouldRestartForVersion('1.20.0', '1.20.0')).toBe(false);
  });

  test('does NOT restart on a downgrade (RC5 2026-07-14 incident: never revert to an older build)', () => {
    // A stale session's SessionStart hook (old CLAUDE_PLUGIN_ROOT) must not be
    // able to downgrade a newer running daemon to an older one — that's exactly
    // what happened at 13:36 on 2026-07-14, and the old code then missed a
    // genuine rate-limit event.
    expect(shouldRestartForVersion('1.23.1', '1.22.1')).toBe(false);
    expect(shouldRestartForVersion('1.24.0', '1.16.3')).toBe(false);
  });

  test('does NOT restart when either version is unknown (avoids false restarts)', () => {
    // An older daemon that never recorded its version must be left alone.
    expect(shouldRestartForVersion(null, '1.20.0')).toBe(false);
    expect(shouldRestartForVersion('1.20.0', null)).toBe(false);
    expect(shouldRestartForVersion(null, null)).toBe(false);
  });

  test('does NOT restart when either version is a non-semver string (unparseable)', () => {
    expect(shouldRestartForVersion('not-a-version', '1.20.0')).toBe(false);
    expect(shouldRestartForVersion('1.16.3', 'not-a-version')).toBe(false);
  });

  test('prerelease/build suffixes are ignored (triple-only comparison): 1.24.0-beta.1 vs 1.24.0 -> false', () => {
    // The version compare only looks at the leading MAJOR.MINOR.PATCH triple, so
    // "1.24.0-beta.1" is treated as equal to "1.24.0" — neither an upgrade nor a
    // downgrade, so no restart either direction.
    expect(shouldRestartForVersion('1.24.0-beta.1', '1.24.0')).toBe(false);
    expect(shouldRestartForVersion('1.24.0', '1.24.0-beta.1')).toBe(false);
  });
});
