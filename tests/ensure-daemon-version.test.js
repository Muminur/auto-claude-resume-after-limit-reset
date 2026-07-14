/**
 * Tests for T4 (2026-07-14 incident):
 *
 *  - RC5/F5: shouldRestartForVersion's upgrade-only matrix lives in
 *    version-resolution.test.js alongside the rest of that function's tests.
 *    This file covers compareVersions directly, plus...
 *  - M3: findDaemonPath must not cold-start an old build from a stale
 *    CLAUDE_PLUGIN_ROOT when a newer build is sitting in the plugin cache.
 *
 * Uses REAL fs and REAL temp directories (no jest.mock('fs')) so fixture
 * daemon files with a genuine `const VERSION = 'x.y.z'` line are read by the
 * actual readDaemonFileVersion implementation, not a mock of it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  compareVersions,
  findDaemonPath
} = require('../scripts/ensure-daemon-running');

function writeDaemonFixture(dir, contents) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'auto-resume-daemon.js');
  fs.writeFileSync(file, contents);
  return file;
}

function writeVersionedDaemon(dir, version) {
  return writeDaemonFixture(dir, `const VERSION = '${version}';\nmodule.exports = { VERSION };\n`);
}

describe('compareVersions (shared MAJOR.MINOR.PATCH triple parser)', () => {
  test('returns a positive number when a > b', () => {
    expect(compareVersions('1.24.0', '1.22.1')).toBeGreaterThan(0);
  });

  test('returns a negative number when a < b', () => {
    expect(compareVersions('1.22.1', '1.24.0')).toBeLessThan(0);
  });

  test('returns 0 when the triples are equal', () => {
    expect(compareVersions('1.24.0', '1.24.0')).toBe(0);
  });

  test('ignores prerelease/build suffixes (triple-only)', () => {
    expect(compareVersions('1.24.0-beta.1', '1.24.0')).toBe(0);
  });

  test('returns null when either side fails to parse', () => {
    expect(compareVersions('not-a-version', '1.24.0')).toBeNull();
    expect(compareVersions('1.24.0', 'not-a-version')).toBeNull();
    expect(compareVersions(null, '1.24.0')).toBeNull();
    expect(compareVersions('1.24.0', null)).toBeNull();
    expect(compareVersions(null, null)).toBeNull();
  });
});

describe('findDaemonPath (M3: highest-version cold start)', () => {
  let tempRoot;
  let fakeHome;
  let originalPluginRoot;
  let homedirSpy;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-daemon-version-'));
    fakeHome = path.join(tempRoot, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(fakeHome);

    originalPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.CLAUDE_PLUGIN_ROOT;
  });

  afterEach(() => {
    homedirSpy.mockRestore();
    if (originalPluginRoot === undefined) {
      delete process.env.CLAUDE_PLUGIN_ROOT;
    } else {
      process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function cachePluginDir(name) {
    return path.join(fakeHome, '.claude', 'plugins', 'cache', name);
  }

  test('plugin-root 1.22.1 vs cache 1.24.0 -> returns the cache path (never cold-start a stale plugin root)', () => {
    // This is the exact 2026-07-14 M3 scenario: a stale session's
    // CLAUDE_PLUGIN_ROOT points at an old extraction while a newer build has
    // already been installed into the plugin cache.
    const pluginRootDir = path.join(tempRoot, 'plugin-root');
    process.env.CLAUDE_PLUGIN_ROOT = pluginRootDir;
    const pluginDaemon = writeVersionedDaemon(pluginRootDir, '1.22.1');

    const cacheDaemon = writeVersionedDaemon(cachePluginDir('auto-resume-1.24.0'), '1.24.0');

    const result = findDaemonPath();

    expect(result).toBe(cacheDaemon);
    expect(result).not.toBe(pluginDaemon);
  });

  test('plugin-root 1.24.0 vs cache 1.23.0 -> returns the plugin root path', () => {
    const pluginRootDir = path.join(tempRoot, 'plugin-root');
    process.env.CLAUDE_PLUGIN_ROOT = pluginRootDir;
    const pluginDaemon = writeVersionedDaemon(pluginRootDir, '1.24.0');

    writeVersionedDaemon(cachePluginDir('auto-resume-1.23.0'), '1.23.0');

    const result = findDaemonPath();

    expect(result).toBe(pluginDaemon);
  });

  test('a sole (unparseable) candidate is still returned', () => {
    const pluginRootDir = path.join(tempRoot, 'plugin-root');
    process.env.CLAUDE_PLUGIN_ROOT = pluginRootDir;
    // No `const VERSION = ...` line at all -> readDaemonFileVersion returns null.
    const daemonFile = writeDaemonFixture(pluginRootDir, 'module.exports = {};\n');

    const result = findDaemonPath();

    expect(result).toBe(daemonFile);
  });
});
