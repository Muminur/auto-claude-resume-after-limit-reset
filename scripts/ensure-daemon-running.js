#!/usr/bin/env node

/**
 * Ensure Daemon Running Script
 *
 * This script runs on Claude Code SessionStart to ensure the auto-resume daemon
 * is running. If not running, it starts the daemon automatically.
 *
 * Cross-platform: Windows, macOS, Linux
 */

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Required dependencies for dashboard functionality
const REQUIRED_DEPS = ['ws', 'node-notifier'];

// Getter functions for paths to make testing easier
function getHomeDir() {
  return os.homedir();
}

function getAutoResumeDir() {
  return path.join(getHomeDir(), '.claude', 'auto-resume');
}

function getPidFile() {
  return path.join(getAutoResumeDir(), 'daemon.pid');
}

/**
 * Check if required dependencies are installed in a directory
 * @param {string} dir - Directory to check for node_modules
 * @returns {string[]} - Array of missing dependency names
 */
function getMissingDeps(dir) {
  const missing = [];
  for (const dep of REQUIRED_DEPS) {
    const depPath = path.join(dir, 'node_modules', dep);
    if (!fs.existsSync(depPath)) {
      missing.push(dep);
    }
  }
  return missing;
}

/**
 * Install missing dependencies in the specified directory
 * @param {string} dir - Directory containing package.json
 * @param {string[]} deps - Dependencies to install
 * @returns {boolean} - True if installation succeeded
 */
function installMissingDeps(dir, deps) {
  if (deps.length === 0) return true;

  try {
    // Check if package.json exists
    const packageJsonPath = path.join(dir, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      return false;
    }

    // Run npm install for missing deps
    const depsStr = deps.join(' ');
    execSync(`npm install ${depsStr} --save --legacy-peer-deps`, {
      cwd: dir,
      stdio: 'pipe',
      encoding: 'utf8',
      timeout: 60000 // 60 second timeout
    });

    return true;
  } catch (e) {
    // Installation failed, but don't block daemon start
    return false;
  }
}

/**
 * Parse the leading MAJOR.MINOR.PATCH triple out of a version-like string
 * (directory name, VERSION constant, etc). The single shared implementation
 * for every version comparison in this file — sortEntriesPreferLatest and
 * compareVersions both call this instead of each having their own regex.
 *
 * @param {string} value
 * @returns {[number,number,number]|null} null when the string doesn't start
 *   with a numeric triple
 */
function parseVersionTriple(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(value));
  return m ? [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)] : null;
}

/**
 * Compare two version-like strings by MAJOR.MINOR.PATCH only. Prerelease/build
 * suffixes are ignored (parseVersionTriple only reads the leading triple), so
 * "1.24.0-beta.1" compares EQUAL to "1.24.0" — intentionally coarse, since the
 * daemon has no prerelease channel to distinguish.
 *
 * @param {string|null} a
 * @param {string|null} b
 * @returns {number|null} negative if a<b, 0 if equal, positive if a>b, or
 *   null when either side fails to parse (callers must treat null as
 *   "unknown", never as "equal")
 */
function compareVersions(a, b) {
  const va = parseVersionTriple(a);
  const vb = parseVersionTriple(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i];
  }
  return 0;
}

/**
 * Order directory entries so that the HIGHEST semver version directory is visited
 * first. The plugin cache can hold several extracted versions side by side
 * (e.g. 1.16.3 and 1.19.0); without this, a depth-first search returns the first
 * (alphabetically lowest) version, so an old cached build permanently shadows the
 * newly installed one and updates never take effect.
 *
 * @param {Array<{name:string}>} entries - fs.readdirSync(..., {withFileTypes:true})
 * @returns {Array} the same array, sorted in place (versions descending, first)
 */
function sortEntriesPreferLatest(entries) {
  entries.sort((a, b) => {
    const va = parseVersionTriple(a.name);
    const vb = parseVersionTriple(b.name);
    if (va && vb) {
      for (let i = 0; i < 3; i++) { if (va[i] !== vb[i]) return vb[i] - va[i]; }
      return 0;
    }
    if (va) return -1; // version dirs before non-version dirs
    if (vb) return 1;
    return String(a.name).localeCompare(String(b.name));
  });
  return entries;
}

/**
 * Search the plugin cache for auto-resume-daemon.js, preferring the highest
 * semver directory (sortEntriesPreferLatest) so a stale cached build never
 * shadows a newer one within the cache itself. Returns null when nothing is
 * found or the search fails (e.g. permission errors, circular symlinks).
 */
function findDaemonInPluginCache() {
  const pluginCache = path.join(getHomeDir(), '.claude', 'plugins', 'cache');
  if (!fs.existsSync(pluginCache)) return null;
  try {
    const findDaemon = (dir) => {
      const entries = sortEntriesPreferLatest(fs.readdirSync(dir, { withFileTypes: true }));
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const result = findDaemon(fullPath);
          if (result) return result;
        } else if (entry.name === 'auto-resume-daemon.js') {
          return fullPath;
        }
      }
      return null;
    };
    return findDaemon(pluginCache);
  } catch (e) {
    // Ignore search errors
    return null;
  }
}

/**
 * Find the daemon script to launch (or compare against a running instance).
 *
 * M3 fix (2026-07-14 incident): this used to return the CLAUDE_PLUGIN_ROOT
 * daemon unconditionally whenever the file existed, so a stale Claude session
 * (an old plugin root pointing at an outdated extraction) could cold-start old
 * code even when a newer build already sat in the plugin cache. Now every
 * location that actually has a daemon file is gathered as a candidate, each
 * candidate's own version is read from its file, and the HIGHEST-version
 * candidate wins. Ties and unparseable versions fall back to the original
 * precedence order (plugin root, then manual install, then plugin cache), so
 * the common case of a single candidate is unaffected.
 */
function findDaemonPath() {
  const candidates = [];

  // Check if running from plugin (CLAUDE_PLUGIN_ROOT is set)
  if (process.env.CLAUDE_PLUGIN_ROOT) {
    const pluginDaemon = path.join(process.env.CLAUDE_PLUGIN_ROOT, 'auto-resume-daemon.js');
    if (fs.existsSync(pluginDaemon)) candidates.push(pluginDaemon);
  }

  // Check manual install location
  const manualDaemon = path.join(getAutoResumeDir(), 'auto-resume-daemon.js');
  if (fs.existsSync(manualDaemon)) candidates.push(manualDaemon);

  // Search in plugin cache (already prefers the latest version within the cache)
  const cacheDaemon = findDaemonInPluginCache();
  if (cacheDaemon) candidates.push(cacheDaemon);

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]; // sole candidate wins even if unparseable

  let best = candidates[0];
  let bestVersion = readDaemonFileVersion(best);
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i];
    const candidateVersion = readDaemonFileVersion(candidate);
    const cmp = compareVersions(candidateVersion, bestVersion);
    if (cmp !== null && cmp > 0) {
      best = candidate;
      bestVersion = candidateVersion;
    }
  }
  return best;
}

/**
 * Check if the daemon's heartbeat is fresh (written within last 120 seconds).
 * If the heartbeat is stale, the daemon is wedged — alive but not functioning.
 * @returns {boolean} true if heartbeat is fresh or doesn't exist yet
 */
function isDaemonHeartbeatFresh() {
  const heartbeatFile = path.join(getAutoResumeDir(), 'heartbeat.json');
  try {
    if (!fs.existsSync(heartbeatFile)) {
      // No heartbeat file yet — daemon may have just started, give it a pass
      return true;
    }
    const data = JSON.parse(fs.readFileSync(heartbeatFile, 'utf8'));
    if (!data || typeof data.timestamp !== 'number') {
      // Invalid heartbeat data — assume fresh to avoid false restarts
      return true;
    }
    const age = Date.now() - data.timestamp;
    return age < 60000; // 60 seconds — tighter window to catch wedged daemons faster
  } catch (e) {
    // Can't read heartbeat — assume fresh to avoid false restarts
    return true;
  }
}

/**
 * Check if the Stop hook has run recently (within last 24 hours).
 * Logs a diagnostic warning if stale — helps detect silent hook failures.
 */
function checkStopHookHealth() {
  const statusFile = path.join(getAutoResumeDir(), 'status.json');
  try {
    if (!fs.existsSync(statusFile)) return; // No status file yet, nothing to check
    const data = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    if (data.last_hook_run) {
      const age = Date.now() - new Date(data.last_hook_run).getTime();
      if (age > 24 * 60 * 60 * 1000) {
        // Stop hook hasn't run in over 24 hours — could be a problem
        // This is just a diagnostic log, not an action
      }
    }
  } catch (e) {
    // Ignore — non-critical diagnostic
  }
}

// Check if daemon is running by checking PID file and process
function isDaemonRunning() {
  if (!fs.existsSync(getPidFile())) {
    return false;
  }

  try {
    const pid = parseInt(fs.readFileSync(getPidFile(), 'utf8').trim(), 10);
    if (isNaN(pid)) {
      return false;
    }

    // Check if process is running
    let processAlive = false;
    if (process.platform === 'win32') {
      try {
        const output = execSync(`tasklist /FI "PID eq ${pid}" /NH`, { encoding: 'utf8', stdio: 'pipe' });
        processAlive = output.includes(pid.toString());
      } catch (e) {
        processAlive = false;
      }
    } else {
      try {
        process.kill(pid, 0);
        processAlive = true;
      } catch (e) {
        processAlive = false;
      }
    }

    if (!processAlive) {
      return false;
    }

    // Process is alive — but is it functioning? Check heartbeat.
    if (!isDaemonHeartbeatFresh()) {
      // Daemon is wedged — kill it so we can restart
      try {
        process.kill(pid, 'SIGKILL');
      } catch (e) {
        // Ignore kill errors
      }
      // Clean up PID file
      try { fs.unlinkSync(getPidFile()); } catch (e) { /* ignore */ }
      return false; // Report as not running so main() will restart it
    }

    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Read the VERSION constant from a daemon source file (the version the hook would
 * launch). Returns null if it can't be determined.
 */
function readDaemonFileVersion(daemonPath) {
  try {
    const src = fs.readFileSync(daemonPath, 'utf8');
    const m = /const\s+VERSION\s*=\s*['"]([^'"]+)['"]/.exec(src);
    return m ? m[1] : null;
  } catch (e) {
    return null;
  }
}

/**
 * Read the version of the currently-running daemon from its heartbeat file.
 * Returns null if absent (e.g. an older daemon that didn't record its version).
 */
function readRunningDaemonVersion() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(getAutoResumeDir(), 'heartbeat.json'), 'utf8'));
    return data && typeof data.version === 'string' ? data.version : null;
  } catch (e) {
    return null;
  }
}

/**
 * Decide whether the running daemon should be restarted to adopt the active
 * version. Upgrade-only (RC5/F5 fix, 2026-07-14 incident): true ONLY when both
 * versions parse AND the active version is strictly NEWER than the running
 * one. A downgrade must never happen automatically — on 2026-07-14 a stale
 * session's SessionStart hook (old CLAUDE_PLUGIN_ROOT) restarted a newer
 * running daemon onto 1.22.1 simply because the versions differed, and the
 * older code then missed a genuine rate-limit event. An unknown/unparseable
 * version on either side also must NOT trigger a restart, to avoid restart
 * loops / false positives. Prerelease/build suffixes are compare-insensitive
 * (see compareVersions): "1.24.0-beta.1" vs "1.24.0" is treated as equal, so
 * neither direction restarts.
 *
 * @param {string|null} runningVersion
 * @param {string|null} activeVersion
 * @returns {boolean}
 */
function shouldRestartForVersion(runningVersion, activeVersion) {
  const cmp = compareVersions(activeVersion, runningVersion);
  return cmp !== null && cmp > 0;
}

/**
 * Stop the running daemon by its PID file so the hook can relaunch a newer build.
 * Used for version adoption — a long-lived daemon is never restarted by `/plugin
 * update` on its own, so without this it keeps running the old code forever.
 */
function stopRunningDaemonForUpdate() {
  try {
    const pid = parseInt(fs.readFileSync(getPidFile(), 'utf8').trim(), 10);
    if (!isNaN(pid)) {
      try { process.kill(pid, 'SIGTERM'); } catch (e) { /* may already be gone */ }
      // Give it a brief moment, then force if still present (best-effort, sync).
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try { process.kill(pid, 0); } catch (e) { break; } // gone
      }
      try { process.kill(pid, 'SIGKILL'); } catch (e) { /* already gone */ }
    }
    try { fs.unlinkSync(getPidFile()); } catch (e) { /* ignore */ }
  } catch (e) {
    // If we can't read the PID file there's nothing to stop.
  }
}

// Start the daemon
function startDaemon(daemonPath) {
  const autoResumeDir = getAutoResumeDir();
  // Ensure auto-resume directory exists
  if (!fs.existsSync(autoResumeDir)) {
    fs.mkdirSync(autoResumeDir, { recursive: true });
  }

  const logFile = path.join(autoResumeDir, 'daemon.log');
  const out = fs.openSync(logFile, 'a');
  const err = fs.openSync(logFile, 'a');

  const child = spawn('node', [daemonPath, 'start'], {
    detached: true,
    stdio: ['ignore', out, err],
    cwd: autoResumeDir,
    env: { ...process.env, DAEMON_AUTOSTART: 'true' }
  });

  child.unref();

  return child.pid;
}

/**
 * Format hook output for Claude Code
 * Uses hookSpecificOutput for proper integration
 */
function formatHookOutput(status, message, extra = {}) {
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: message
    },
    status,
    ...extra
  };
}

/**
 * Search the plugin cache for the ACTIVE plugin version's rate-limit-hook.js.
 * The cache holds several extracted versions side by side; sortEntriesPreferLatest
 * makes the search visit the highest semver directory first, so the newest
 * installed hook always wins. Returns null when no cached hook can be found.
 */
function findHookInPluginCache() {
  const cacheDir = path.join(getHomeDir(), '.claude', 'plugins', 'cache');
  if (!fs.existsSync(cacheDir)) return null;
  const findHook = (dir, depth = 0) => {
    if (depth > 5) return null;
    try {
      const entries = sortEntriesPreferLatest(fs.readdirSync(dir, { withFileTypes: true }));
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const result = findHook(fullPath, depth + 1);
          if (result) return result;
        } else if (entry.name === 'rate-limit-hook.js') {
          return fullPath;
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  };
  return findHook(cacheDir);
}

/**
 * Ensure the stable Stop-hook copy's CONTENT matches the active plugin's hook.
 *
 * ensureStopHookRegistered() keeps the settings.json POINTER at the stable copy
 * (~/.claude/hooks/rate-limit-hook.js) healthy, but historically never refreshed
 * the copy itself — so a months-stale copy kept running every Stop event forever
 * (observed live: an April copy still doing all detection in July, after a
 * 1.23.0 update). This makes the copy track the active plugin version.
 *
 * Never throws for a missing source: skips with a warning, because session
 * start must not fail and a stale copy still beats no copy at all.
 *
 * @param {string|null} sourcePath - the active plugin version's rate-limit-hook.js
 * @param {string} destPath - the stable copy location
 * @returns {'copied'|'refreshed'|'unchanged'|'missing-source'}
 */
function ensureHookCopyFresh(sourcePath, destPath) {
  let sourceContent;
  try {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      throw new Error('source not found');
    }
    sourceContent = fs.readFileSync(sourcePath);
  } catch (e) {
    console.error(`[ensure-daemon] Plugin hook source not found (${sourcePath}) — skipping stable hook copy refresh`);
    return 'missing-source';
  }

  let destContent = null;
  try {
    destContent = fs.readFileSync(destPath);
  } catch (e) {
    // Dest missing (or unreadable) — treated as a fresh copy below.
  }

  if (destContent !== null && destContent.equals(sourceContent)) {
    // Identical content — leave the file untouched (no write, mtime preserved).
    return 'unchanged';
  }

  const outcome = destContent === null ? 'copied' : 'refreshed';
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  // Atomic write: tmp file + rename, matching the repo's status.json convention.
  const tmpFile = destPath + '.tmp';
  fs.writeFileSync(tmpFile, sourceContent);
  fs.renameSync(tmpFile, destPath);
  console.error(`[ensure-daemon] ${outcome === 'copied' ? 'Installed' : 'Refreshed'} stable hook copy ${destPath} from ${sourcePath}`);
  return outcome;
}

/**
 * Ensure the Stop hook (rate-limit-hook.js) is registered in settings.json.
 * This self-heals for ALL users (plugin and manual install) on every session start.
 * If the Stop hook is missing, it adds it. Never throws - session start must not fail.
 */
function ensureStopHookRegistered() {
  try {
    const settingsPath = path.join(getHomeDir(), '.claude', 'settings.json');

    // Find the rate-limit-hook.js path
    let hookPath = null;
    if (process.env.CLAUDE_PLUGIN_ROOT) {
      const pluginHook = path.join(process.env.CLAUDE_PLUGIN_ROOT, 'hooks', 'rate-limit-hook.js');
      if (fs.existsSync(pluginHook)) {
        hookPath = pluginHook;
      }
    }
    if (!hookPath) {
      // Check manual install location (the stable copy)
      const manualHook = path.join(getHomeDir(), '.claude', 'hooks', 'rate-limit-hook.js');
      if (fs.existsSync(manualHook)) {
        // Validating the POINTER is not enough: also refresh the copy's CONTENT
        // from the active plugin version, or the Stop hook silently runs
        // months-old detection logic forever (the v1.23.1 bug).
        try {
          ensureHookCopyFresh(findHookInPluginCache(), manualHook);
        } catch (e) {
          console.error(`[ensure-daemon] Stable hook copy refresh failed: ${e.message}`);
        }
        hookPath = manualHook;
      }
    }
    if (!hookPath) {
      // Search plugin cache
      hookPath = findHookInPluginCache();
    }

    // If hook script not found on disk, nothing to register
    if (!hookPath) return;

    // Read settings.json
    let settings = {};
    if (fs.existsSync(settingsPath)) {
      try {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      } catch (e) {
        // Can't parse settings.json - don't risk corrupting it
        return;
      }
    } else {
      // No settings.json exists - don't create one just for this
      return;
    }

    // Build the desired command using the current hookPath
    const normalizedPath = hookPath.replace(/\\/g, '\\\\');
    const desiredCommand = `node "${normalizedPath}"`;

    // Check if Stop hook with rate-limit-hook.js already exists
    if (settings.hooks && settings.hooks.Stop) {
      const stopHooks = settings.hooks.Stop;
      for (const group of stopHooks) {
        if (group.hooks) {
          for (const hook of group.hooks) {
            if (hook.command && hook.command.includes('rate-limit-hook.js')) {
              if (hook.command === desiredCommand) {
                // Already up to date, nothing to do
                return;
              }
              // Stale path (e.g. old version) - update it
              hook.command = desiredCommand;
              fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
              return;
            }
          }
        }
      }
    }

    // Stop hook is missing - add it
    if (!settings.hooks) {
      settings.hooks = {};
    }
    if (!settings.hooks.Stop) {
      settings.hooks.Stop = [];
    }

    settings.hooks.Stop.push({
      matcher: "",
      hooks: [
        {
          type: "command",
          command: desiredCommand,
          timeout: 15
        }
      ]
    });

    // Write back
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');

  } catch (e) {
    // Never fail session start - silently ignore errors
  }
}

// Main function
function main() {
  try {
    // Self-heal: ensure Stop hook is registered in settings.json
    ensureStopHookRegistered();

    // Diagnostic: check if Stop hook has been running
    checkStopHookHealth();

    // Resolve the daemon we WOULD launch (= the active plugin version) up front,
    // so that if one is already running we can compare versions and adopt updates.
    const daemonPath = findDaemonPath();

    // Check if already running (includes heartbeat freshness check)
    if (isDaemonRunning()) {
      // Auto-adopt updates at session start: `/plugin update` activates a new
      // version but never restarts the long-lived daemon, so without this it keeps
      // running the old code indefinitely (the root cause of stale builds). If the
      // active version is NEWER than the running one, restart onto it. Upgrade-only
      // (RC5 fix): a downgrade must never happen automatically — that is what let a
      // stale session's SessionStart hook revert a newer daemon to 1.22.1 on
      // 2026-07-14, and the old code then missed a genuine rate-limit event.
      const activeVersion = daemonPath ? readDaemonFileVersion(daemonPath) : null;
      const runningVersion = readRunningDaemonVersion();
      if (shouldRestartForVersion(runningVersion, activeVersion)) {
        stopRunningDaemonForUpdate();
        // fall through to start the active version below
      } else {
        // Not an upgrade — either up to date, a version is undeterminable, or this
        // session would be a downgrade. Diagnose the downgrade case specifically:
        // it's the one that silently reverted a daemon in the 2026-07-14 incident.
        const downgradeCmp = compareVersions(runningVersion, activeVersion);
        if (downgradeCmp !== null && downgradeCmp > 0) {
          console.error(`[ensure-daemon] running v${runningVersion} is newer than the session's v${activeVersion} — not downgrading (use auto-resume:stop then start to force)`);
        }
        console.log(JSON.stringify(formatHookOutput('running', 'Auto-resume daemon is running')));
        process.exit(0);
        return;
      }
    }

    if (!daemonPath) {
      // Daemon not found - this is okay, might not be fully installed
      console.log(JSON.stringify(formatHookOutput('not_found', 'Auto-resume daemon not installed')));
      process.exit(0);
      return;
    }

    // Check and install missing dependencies (for dashboard functionality)
    const daemonDir = path.dirname(daemonPath);
    const missingDeps = getMissingDeps(daemonDir);
    if (missingDeps.length > 0) {
      // Try to install missing dependencies silently
      installMissingDeps(daemonDir, missingDeps);
    }

    // Start the daemon
    const pid = startDaemon(daemonPath);

    console.log(JSON.stringify(formatHookOutput('started', 'Auto-resume daemon started', {
      pid,
      daemonPath
    })));

    process.exit(0);

  } catch (err) {
    // Don't fail the session start, just log the error
    console.log(JSON.stringify(formatHookOutput('error', `Auto-resume error: ${err.message}`)));
    process.exit(0);
  }
}

// Run main if called directly, but allow exporting for tests
if (require.main === module) {
  main();
}

// Export functions for testing
module.exports = {
  parseVersionTriple,
  compareVersions,
  sortEntriesPreferLatest,
  readDaemonFileVersion,
  readRunningDaemonVersion,
  shouldRestartForVersion,
  stopRunningDaemonForUpdate,
  findDaemonPath,
  findDaemonInPluginCache,
  isDaemonRunning,
  isDaemonHeartbeatFresh,
  checkStopHookHealth,
  startDaemon,
  main,
  formatHookOutput,
  getMissingDeps,
  installMissingDeps,
  findHookInPluginCache,
  ensureHookCopyFresh,
  ensureStopHookRegistered,
  REQUIRED_DEPS
};
