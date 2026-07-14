/**
 * Tests for ensureHookCopyFresh — the v1.23.1 stable-hook-copy content refresh.
 *
 * Bug: ensureStopHookRegistered() kept the settings.json POINTER at the stable
 * copy (~/.claude/hooks/rate-limit-hook.js) healthy, but never refreshed the
 * copy's CONTENT — so a months-stale hook kept running forever after updates.
 *
 * Uses real fs in a temp directory (never touches live ~/.claude state).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  ensureHookCopyFresh,
  ensureStopHookRegistered,
} = require('../scripts/ensure-daemon-running');

describe('ensureHookCopyFresh', () => {
  let testDir;
  let sourcePath;
  let destPath;
  let consoleErrorSpy;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-copy-test-'));
    sourcePath = path.join(testDir, 'plugin', 'hooks', 'rate-limit-hook.js');
    destPath = path.join(testDir, 'home', '.claude', 'hooks', 'rate-limit-hook.js');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('copies the source when the dest is missing, with matching content', () => {
    fs.writeFileSync(sourcePath, 'FRESH HOOK CONTENT v1.23.1', 'utf8');

    const result = ensureHookCopyFresh(sourcePath, destPath);

    expect(result).toBe('copied');
    expect(fs.readFileSync(destPath, 'utf8')).toBe('FRESH HOOK CONTENT v1.23.1');
    // Atomic write convention: no leftover .tmp file
    expect(fs.existsSync(destPath + '.tmp')).toBe(false);
  });

  it('auto-creates the dest directory chain when absent', () => {
    fs.writeFileSync(sourcePath, 'CONTENT', 'utf8');
    const nestedDest = path.join(testDir, 'no', 'such', 'dirs', 'rate-limit-hook.js');

    const result = ensureHookCopyFresh(sourcePath, nestedDest);

    expect(result).toBe('copied');
    expect(fs.readFileSync(nestedDest, 'utf8')).toBe('CONTENT');
  });

  it('refreshes the dest when its content is stale (differs from source)', () => {
    fs.writeFileSync(sourcePath, 'FRESH HOOK CONTENT v1.23.1', 'utf8');
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, 'STALE HOOK CONTENT from April', 'utf8');

    const result = ensureHookCopyFresh(sourcePath, destPath);

    expect(result).toBe('refreshed');
    expect(fs.readFileSync(destPath, 'utf8')).toBe('FRESH HOOK CONTENT v1.23.1');
    expect(fs.existsSync(destPath + '.tmp')).toBe(false);
  });

  it('leaves an identical dest untouched — no rewrite at all', () => {
    fs.writeFileSync(sourcePath, 'IDENTICAL CONTENT', 'utf8');
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, 'IDENTICAL CONTENT', 'utf8');

    // Backdate the dest so any rewrite would visibly bump mtime
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.utimesSync(destPath, past, past);
    const mtimeBefore = fs.statSync(destPath).mtimeMs;

    const result = ensureHookCopyFresh(sourcePath, destPath);

    expect(result).toBe('unchanged');
    expect(fs.statSync(destPath).mtimeMs).toBe(mtimeBefore);
    expect(fs.readFileSync(destPath, 'utf8')).toBe('IDENTICAL CONTENT');
  });

  it('returns missing-source without throwing and leaves the dest untouched', () => {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, 'EXISTING COPY', 'utf8');
    const missingSource = path.join(testDir, 'does-not-exist', 'rate-limit-hook.js');

    let result;
    expect(() => {
      result = ensureHookCopyFresh(missingSource, destPath);
    }).not.toThrow();

    expect(result).toBe('missing-source');
    expect(fs.readFileSync(destPath, 'utf8')).toBe('EXISTING COPY');
  });

  it('returns missing-source for a null source path without throwing', () => {
    let result;
    expect(() => {
      result = ensureHookCopyFresh(null, destPath);
    }).not.toThrow();

    expect(result).toBe('missing-source');
    expect(fs.existsSync(destPath)).toBe(false);
  });
});

describe('ensureStopHookRegistered — stable-copy content refresh wiring', () => {
  let homeDir;
  let homedirSpy;
  let savedPluginRoot;
  let consoleErrorSpy;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-copy-home-'));
    homedirSpy = jest.spyOn(os, 'homedir').mockReturnValue(homeDir);
    savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    homedirSpy.mockRestore();
    if (savedPluginRoot !== undefined) {
      process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
    }
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('refreshes a stale stable copy from the active cached plugin hook while validating the pointer', () => {
    // The live bug: settings.json faithfully points at the stable copy, but the
    // copy's content is months old (April) while the plugin cache holds the
    // active version's hook.
    const stableCopy = path.join(homeDir, '.claude', 'hooks', 'rate-limit-hook.js');
    fs.mkdirSync(path.dirname(stableCopy), { recursive: true });
    fs.writeFileSync(stableCopy, 'STALE APRIL DETECTION LOGIC', 'utf8');

    const cacheHook = path.join(
      homeDir, '.claude', 'plugins', 'cache',
      'auto-claude-resume', 'auto-resume', '1.23.1', 'hooks', 'rate-limit-hook.js'
    );
    fs.mkdirSync(path.dirname(cacheHook), { recursive: true });
    fs.writeFileSync(cacheHook, 'ACTIVE PLUGIN DETECTION LOGIC', 'utf8');

    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        Stop: [{
          matcher: '',
          hooks: [{
            type: 'command',
            command: `node "${stableCopy.replace(/\\/g, '\\\\')}"`,
            timeout: 15,
          }],
        }],
      },
    }, null, 2), 'utf8');

    ensureStopHookRegistered();

    // The pointer alone was never the problem — the copy's CONTENT must now
    // match the active plugin version's hook.
    expect(fs.readFileSync(stableCopy, 'utf8')).toBe('ACTIVE PLUGIN DETECTION LOGIC');
  });

  it('keeps the existing stable copy when no plugin source can be found (missing-source)', () => {
    const stableCopy = path.join(homeDir, '.claude', 'hooks', 'rate-limit-hook.js');
    fs.mkdirSync(path.dirname(stableCopy), { recursive: true });
    fs.writeFileSync(stableCopy, 'ONLY COPY IN EXISTENCE', 'utf8');

    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: {} }, null, 2), 'utf8');

    expect(() => ensureStopHookRegistered()).not.toThrow();

    // A missing source must never clobber or remove the working copy
    expect(fs.readFileSync(stableCopy, 'utf8')).toBe('ONLY COPY IN EXISTENCE');
  });
});
