#!/usr/bin/env node

/**
 * Claude Code Auto-Resume Daemon
 *
 * Background service that watches for rate limit status and automatically
 * resumes Claude Code terminal sessions when limits reset.
 *
 * Features:
 * - File-based status watching (~/.claude/auto-resume/status.json)
 * - Cross-platform terminal automation (Windows/Linux/macOS)
 * - Countdown timer with console display
 * - Process management (start/stop/status)
 * - PID file and logging
 * - Graceful shutdown handling
 *
 * @version 1.0.0
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execFile } = require('child_process');

// New tiered delivery modules
const { deliverResume } = require('./src/delivery/tiered-delivery');
const { verifyResumeByTranscript } = require('./src/verification/transcript-verifier');
const { RateLimitQueue } = require('./src/queue/rate-limit-queue');
// Shared active-detection update rule — the same helper the process watcher's
// writeStatus uses, so the poller and the watcher stay in lockstep. scanFileTail
// is the watcher's metadata-first, field-scoped scanner: the transcript poller
// reuses it so it finally sees the genuine metadata shape the Stop hook missed.
const { shouldReplaceActiveDetection, scanFileTail } = require('./src/watcher/process-watcher');

let hmacIntegrity = null;
try {
  hmacIntegrity = require('./src/modules/hmac-integrity');
} catch (_) {
  // HMAC module not available — skip verification
}

// Load modules with graceful fallback
let configManager = null;
let AnalyticsCollector = null;
let NotificationManager = null;

try {
  configManager = require('./src/modules/config-manager');
} catch (err) {
  // Module not available, will show error when command is used
}

try {
  AnalyticsCollector = require('./src/modules/analytics-collector');
} catch (err) {
  // Module not available, will show error when command is used
}

try {
  NotificationManager = require('./src/modules/notification-manager');
} catch (err) {
  // Module not available, will show error when command is used
}

let DashboardIntegration = null;
try {
  DashboardIntegration = require('./src/modules/dashboard-integration');
} catch (err) {
  // Module not available, will show error when command is used
}

let MetricsServer = null;
try {
  MetricsServer = require('./src/modules/metrics-server');
} catch (err) {
  // Module not available
}

let metricsServer = null;

const VERSION = '1.24.0';
const HOME_DIR = os.homedir();
const BASE_DIR = path.join(HOME_DIR, '.claude', 'auto-resume');
const STATUS_FILE = path.join(BASE_DIR, 'status.json');
const PID_FILE = path.join(BASE_DIR, 'daemon.pid');
const LOG_FILE = path.join(BASE_DIR, 'daemon.log');
const HEARTBEAT_FILE = path.join(BASE_DIR, 'heartbeat.json');
const HOOK_HEARTBEAT_FILE = path.join(BASE_DIR, 'hook-heartbeat.json');
const LOCK_FILE = path.join(BASE_DIR, 'daemon.lock');
// Records the last reset the daemon handled (detected -> cleared). Gates the
// transcript poller so an already-resumed event is never re-detected/re-resumed,
// most importantly after a restart when the poller's in-memory offset map is empty.
const LAST_HANDLED_FILE = path.join(BASE_DIR, 'last-handled-reset.json');

// ANSI color codes
const colors = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
};

// Log rotation settings
const MAX_LOG_SIZE_BYTES = 1 * 1024 * 1024; // 1MB
let logCallCount = 0;
const LOG_ROTATION_CHECK_INTERVAL = 100; // Check size every N log calls

// State management
let isRunning = false;
let watchInterval = null;
let countdownInterval = null;
let heartbeatInterval = null;
let selfWatchdogInterval = null;
let transcriptPollInterval = null;
let verificationCheckInterval = null;
let verificationAbortController = null;
let currentResetTime = null;
let lastStatusMtime = null;
let isBackgroundMode = false;  // Track if running detached (no stdout)
let isDryRun = false;          // Dry-run mode: detect rate limits but don't send keystrokes
let watchdogCycleCount = 0;    // Counter for watchdog version-check cadence
let lastHookWatchdogWarnAtMs = null;  // Last time the hook-deregistered warning was emitted (rate-limit gate)
let dashboard = null;  // Dashboard integration instance
let processWatcher = null;  // Process watcher for transcript file monitoring
let currentQueueEntryId = null;
let _isResumeInProgress = false;
// Transcript poller per-file byte offset. Like the watcher, the poller reads
// only bytes appended since it last looked, so it cannot re-detect (and
// re-resume) an event it already scanned. Reset only on daemon restart.
let _pollFileSizes = {};

/**
 * Safe stdout write - handles EPIPE errors when running detached
 */
function safeStdoutWrite(text) {
  try {
    if (!isBackgroundMode && process.stdout && process.stdout.writable) {
      process.stdout.write(text);
    }
  } catch (err) {
    // If we get EPIPE, switch to background mode silently
    if (err.code === 'EPIPE') {
      isBackgroundMode = true;
    }
  }
}

/**
 * Rotate log file if it exceeds MAX_LOG_SIZE_BYTES.
 * Keeps one backup: daemon.log -> daemon.log.1
 */
function rotateLogIfNeeded() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    const stats = fs.statSync(LOG_FILE);
    if (stats.size >= MAX_LOG_SIZE_BYTES) {
      const backupPath = LOG_FILE + '.1';
      try { fs.unlinkSync(backupPath); } catch (e) { /* no backup yet — first rotation */ }
      fs.renameSync(LOG_FILE, backupPath);
    }
  } catch (err) {
    // Use console.error here to avoid recursive log() call inside rotateLogIfNeeded
    console.error(`[auto-resume] Log rotation failed: ${err.message}`);
  }
}

/**
 * Logging utility - handles background mode gracefully
 */
function log(level, message) {
  const timestamp = new Date().toISOString();
  const prefix = {
    info: `${colors.cyan}[INFO]${colors.reset}`,
    success: `${colors.green}[SUCCESS]${colors.reset}`,
    warning: `${colors.yellow}[WARNING]${colors.reset}`,
    error: `${colors.red}[ERROR]${colors.reset}`,
    debug: `${colors.blue}[DEBUG]${colors.reset}`,
  };

  const logMessage = `[${timestamp}] ${level.toUpperCase()}: ${message}`;
  const consoleMessage = `${prefix[level] || ''} ${message}`;

  // Write to console (safely, handles EPIPE)
  if (!isBackgroundMode) {
    try {
      console.log(consoleMessage);
    } catch (err) {
      if (err.code === 'EPIPE') {
        isBackgroundMode = true;
      }
    }
  }

  // Rotate log file periodically to prevent unbounded growth
  logCallCount++;
  if (logCallCount % LOG_ROTATION_CHECK_INTERVAL === 0) {
    rotateLogIfNeeded();
  }

  // Always write to log file (critical for background operation)
  try {
    fs.appendFileSync(LOG_FILE, logMessage + '\n');
  } catch (err) {
    // Use console.error to avoid recursive log() call
    console.error(`[auto-resume] Failed to write to log file: ${err.message}`);
  }
}

/**
 * Ensure required directories exist
 */
function ensureDirectories() {
  if (!fs.existsSync(BASE_DIR)) {
    fs.mkdirSync(BASE_DIR, { recursive: true });
    log('info', `Created directory: ${BASE_DIR}`);
  }
}

/**
 * Write PID file
 */
function writePidFile() {
  fs.writeFileSync(PID_FILE, process.pid.toString());
  log('debug', `PID file written: ${PID_FILE} (PID: ${process.pid})`);
}

/**
 * Remove PID file
 */
function removePidFile() {
  try {
    if (fs.existsSync(PID_FILE)) {
      fs.unlinkSync(PID_FILE);
      log('debug', 'PID file removed');
    }
  } catch (err) {
    log('error', `Failed to remove PID file: ${err.message}`);
  }
}

/**
 * Write lockfile with current PID and start timestamp.
 * Used to detect and prevent concurrent daemon instances.
 */
function writeLockFile() {
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, JSON.stringify({
      pid: process.pid,
      started_at: new Date().toISOString(),
    }));
    fs.closeSync(fd);
    log('debug', `Lock file written: ${LOCK_FILE} (PID: ${process.pid})`);
  } catch (err) {
    if (err.code === 'EEXIST') {
      // Lock already exists — check if holder is alive
      const existing = readLockFile();
      if (existing && isProcessRunning(existing.pid)) {
        log('warning', `Lock held by PID ${existing.pid} — cannot acquire`);
        return false;
      }
      // Dead lock holder — force overwrite, then inline single retry (no recursion)
      try { fs.unlinkSync(LOCK_FILE); } catch (e) { /* ignore */ }
      try {
        const retryFd = fs.openSync(LOCK_FILE, 'wx');
        fs.writeSync(retryFd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
        fs.closeSync(retryFd);
        return true;
      } catch (retryErr) {
        log('error', `Lock retry failed: ${retryErr.message}`);
        return false;
      }
    }
    log('error', `Failed to write lock file: ${err.message}`);
    return false;
  }
  return true;
}

/**
 * Remove lockfile on shutdown
 */
function removeLockFile() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      fs.unlinkSync(LOCK_FILE);
      log('debug', 'Lock file removed');
    }
  } catch (err) {
    log('error', `Failed to remove lock file: ${err.message}`);
  }
}

/**
 * Read lockfile and return {pid, started_at} or null.
 */
function readLockFile() {
  try {
    if (!fs.existsSync(LOCK_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    return (data && typeof data.pid === 'number') ? data : null;
  } catch {
    return null;
  }
}

/**
 * Write heartbeat file with current timestamp and PID.
 * Called every 30 seconds so SessionStart hook can detect wedged daemons.
 */
function writeHeartbeat() {
  try {
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({
      timestamp: Date.now(),
      pid: process.pid,
      version: VERSION
    }), 'utf8');
  } catch (err) {
    // Non-fatal — log but don't crash
    log('debug', `Failed to write heartbeat: ${err.message}`);
  }
}

/**
 * Start periodic heartbeat writes (every 30 seconds)
 */
function startHeartbeat() {
  writeHeartbeat(); // Write immediately on start
  heartbeatInterval = setInterval(writeHeartbeat, 30000);
  log('debug', `Heartbeat started (writing to ${HEARTBEAT_FILE} every 30s)`);
}

/**
 * Stop heartbeat interval
 */
function stopHeartbeat() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  // Clean up heartbeat file on clean shutdown
  try {
    if (fs.existsSync(HEARTBEAT_FILE)) {
      fs.unlinkSync(HEARTBEAT_FILE);
    }
  } catch (err) {
    log('debug', `Failed to remove heartbeat file: ${err.message}`);
  }
}

/**
 * Read PID from file
 */
function readPidFile() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      return isNaN(pid) ? null : pid;
    }
  } catch (err) {
    log('error', `Failed to read PID file: ${err.message}`);
  }
  return null;
}

/**
 * Check if process is running
 */
function isProcessRunning(pid) {
  try {
    // process.kill with signal 0 checks if process exists
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * Check if any Claude Code processes are currently running.
 * Uses platform-appropriate process listing.
 * @returns {boolean}
 */
function isClaudeRunning() {
  try {
    const { execSync } = require('child_process');
    if (process.platform === 'win32') {
      // Check for claude.exe or node.exe running claude
      const out = execSync('tasklist /FI "IMAGENAME eq claude.exe" /NH', {
        encoding: 'utf8', stdio: 'pipe', timeout: 5000
      });
      return out.toLowerCase().includes('claude.exe');
    } else {
      // POSIX: use pgrep for claude or node processes named claude
      try {
        const out = execSync('pgrep -f "claude" 2>/dev/null || true', {
          encoding: 'utf8', stdio: 'pipe', timeout: 5000
        });
        return out.trim().length > 0;
      } catch {
        return false;
      }
    }
  } catch {
    return false;
  }
}

/**
 * Stop daemon by PID
 */
function stopDaemon() {
  const pid = readPidFile();

  if (!pid) {
    log('warning', 'No PID file found. Daemon may not be running.');
    return false;
  }

  if (!isProcessRunning(pid)) {
    log('warning', `Process ${pid} is not running. Cleaning up...`);
    removePidFile();
    return false;
  }

  log('info', `Stopping daemon (PID: ${pid})...`);

  try {
    process.kill(pid, 'SIGTERM');

    // Wait for process to exit (with timeout)
    let attempts = 0;
    const maxAttempts = 50; // 5 seconds

    const waitForExit = setInterval(() => {
      attempts++;

      if (!isProcessRunning(pid)) {
        clearInterval(waitForExit);
        removePidFile();
        log('success', 'Daemon stopped successfully');
      }

      if (attempts >= maxAttempts) {
        clearInterval(waitForExit);
        log('warning', 'Daemon did not stop gracefully. Forcing...');
        try {
          process.kill(pid, 'SIGKILL');
          removePidFile();
          log('success', 'Daemon forcefully stopped');
        } catch (err) {
          log('error', `Failed to force stop: ${err.message}`);
        }
      }
    }, 100);

    return true;
  } catch (err) {
    log('error', `Failed to stop daemon: ${err.message}`);
    return false;
  }
}

/**
 * Get daemon status
 */
function getDaemonStatus() {
  const pid = readPidFile();

  if (!pid) {
    log('info', 'Daemon is not running (no PID file)');
    return { running: false };
  }

  if (!isProcessRunning(pid)) {
    log('warning', 'Daemon PID file exists but process is not running');
    log('info', 'Run "node auto-resume-daemon.js start" to start the daemon');
    return { running: false, stale: true };
  }

  log('success', `Daemon is running (PID: ${pid})`);

  // Try to read status file
  try {
    if (fs.existsSync(STATUS_FILE)) {
      const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
      log('info', `Status: ${JSON.stringify(status, null, 2)}`);
      return { running: true, pid, status };
    }
  } catch (err) {
    log('debug', `Could not read status file: ${err.message}`);
  }

  return { running: true, pid };
}

/**
 * Format time remaining as HH:MM:SS
 */
function formatTimeRemaining(ms) {
  if (ms < 0) return '00:00:00';

  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

function sendNotification(title, message) {
  if (NotificationManager) {
    try {
      const notifier = new NotificationManager();
      notifier.init({ enabled: true, sound: true });
      notifier.notify(title, message).catch(() => {});
    } catch (e) {
      log('debug', `Failed to send notification "${title}": ${e.message}`);
    }
  }
}

/**
 * Send keystrokes via xdotool or ydotool (Wayland-compatible fallback).
 * Used as Tier 3 fallback by the tiered delivery system.
 * Detects Wayland sessions and prefers ydotool when available.
 * @param {number|null} claudePid - Claude Code PID for targeted window finding
 * @returns {Promise<void>}
 */
function sendContinueViaXdotool(claudePid) {
  if (isDryRun) {
    log('info', '[DRY RUN] Would send keystrokes via xdotool/ydotool');
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const isWayland = process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY;

    // On Wayland, try ydotool first; fall back to xdotool (works under XWayland)
    const findToolCmd = isWayland
      ? 'which ydotool 2>/dev/null || which xdotool 2>/dev/null || command -v xdotool 2>/dev/null'
      : 'which xdotool 2>/dev/null || command -v xdotool 2>/dev/null';

    exec(findToolCmd, (error, toolPath) => {
      const tool = toolPath ? toolPath.trim() : null;
      if (error || !tool) {
        log('error', isWayland
          ? 'Neither ydotool nor xdotool found. Please install one:'
          : 'xdotool not found. Please install it:');
        log('info', '  Ubuntu/Debian: sudo apt-get install xdotool');
        if (isWayland) log('info', '  Wayland: sudo apt-get install ydotool');
        log('info', '  RHEL/CentOS: sudo yum install xdotool');
        log('info', '  Arch: sudo pacman -S xdotool');
        reject(new Error('xdotool/ydotool not found'));
        return;
      }

      const useYdotool = tool.includes('ydotool');
      log('debug', `Using ${useYdotool ? 'ydotool' : 'xdotool'} at: ${tool}`);

      // Write shell script to temp file to avoid exec escaping/buffer issues
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-auto-resume-'));
      const tempScript = path.join(tempDir, 'send.sh');
      const scriptLines = [
        '#!/bin/sh',
        'set +e',
        `XDOT="${tool}"`,
        `USE_YDOTOOL=${useYdotool ? '1' : '0'}`,
        'SENT=0',
        'STRATEGY=""',
        'WINDOW_IDS=""',
        '',
        '# Save current active window to restore focus later',
        'ORIG_WID=$($XDOT getactivewindow 2>/dev/null || true)',
      ];

      // Strategy 1: Find terminal window via saved Claude Code PID
      if (claudePid) {
        scriptLines.push(
          '',
          '# Strategy 1: Saved Claude PID process tree walk',
          `WALK_PID=${claudePid}`,
          'if kill -0 "$WALK_PID" 2>/dev/null; then',
          '  while [ -n "$WALK_PID" ] && [ "$WALK_PID" != "1" ] && [ "$WALK_PID" != "0" ]; do',
          '    WIDS=$($XDOT search --pid "$WALK_PID" 2>/dev/null)',
          '    if [ -n "$WIDS" ]; then',
          '      WINDOW_IDS="$WIDS"',
          '      STRATEGY="saved-pid"',
          '      break',
          '    fi',
          '    WALK_PID=$(ps -o ppid= -p "$WALK_PID" 2>/dev/null | tr -d " ")',
          '  done',
          'fi',
        );
      }

      // Strategy 2: Find live Claude Code processes
      scriptLines.push(
        '',
        '# Strategy 2: Live Claude process discovery',
        'if [ -z "$WINDOW_IDS" ]; then',
        `  DAEMON_PID=${process.pid}`,
        '  CLAUDE_PIDS=$(pgrep -f "claude-code|claude --" 2>/dev/null | grep -v "^$DAEMON_PID$" | grep -v "auto-resume-daemon" | head -10)',
        '  for cpid in $CLAUDE_PIDS; do',
        '    WALK_PID=$cpid',
        '    while [ -n "$WALK_PID" ] && [ "$WALK_PID" != "1" ] && [ "$WALK_PID" != "0" ]; do',
        '      WIDS=$($XDOT search --pid "$WALK_PID" 2>/dev/null)',
        '      if [ -n "$WIDS" ]; then',
        '        for wid in $WIDS; do',
        '          case " $WINDOW_IDS " in',
        '            *" $wid "*) ;;',
        '            *) WINDOW_IDS="$WINDOW_IDS $wid" ;;',
        '          esac',
        '        done',
        '        break',
        '      fi',
        '      WALK_PID=$(ps -o ppid= -p "$WALK_PID" 2>/dev/null | tr -d " ")',
        '    done',
        '  done',
        '  WINDOW_IDS=$(echo $WINDOW_IDS | xargs)',
        '  if [ -n "$WINDOW_IDS" ]; then',
        '    STRATEGY="live-pid"',
        '  fi',
        'fi',
      );

      // Strategy 3: All terminal windows (fallback)
      scriptLines.push(
        '',
        '# Strategy 3: All terminal windows (last resort)',
        'if [ -z "$WINDOW_IDS" ]; then',
        '  WINDOW_IDS=$($XDOT search --class "gnome-terminal|Gnome-terminal|konsole|Konsole|xterm|XTerm|terminator|Terminator|alacritty|Alacritty|kitty|Kitty|tilix|Tilix|foot|wezterm|WezTerm" 2>/dev/null)',
        '  if [ -z "$WINDOW_IDS" ]; then',
        '    WINDOW_IDS=$($XDOT search --name "Terminal|terminal|konsole|Konsole" 2>/dev/null)',
        '  fi',
        '  if [ -n "$WINDOW_IDS" ]; then',
        '    STRATEGY="all-terminals"',
        '  fi',
        'fi',
      );

      // Send keystrokes
      // IMPORTANT: Do NOT use --window flag with xdotool type/key.
      // --window uses XSendEvent which gnome-terminal (and many apps) silently ignore.
      // Without --window, xdotool uses XTEST extension which injects real keystrokes.
      scriptLines.push(
        '',
        'if [ -z "$WINDOW_IDS" ]; then',
        '  echo "ERROR: No terminal windows found"',
        '  exit 1',
        'fi',
        '',
        '# Filter to real terminal windows (must have WM_CLASS)',
        'VALID_WIDS=""',
        'for wid in $WINDOW_IDS; do',
        '  if xprop -id "$wid" WM_CLASS 2>/dev/null | grep -q "not found"; then',
        '    continue',
        '  fi',
        '  case " $VALID_WIDS " in',
        '    *" $wid "*) ;;',
        '    *) VALID_WIDS="$VALID_WIDS $wid" ;;',
        '  esac',
        'done',
        'VALID_WIDS=$(echo $VALID_WIDS | xargs)',
        '',
        'if [ -z "$VALID_WIDS" ]; then',
        '  echo "ERROR: No valid terminal windows found"',
        '  exit 1',
        'fi',
        '',
        '# Count terminal tabs: each bash child of gnome-terminal = one tab',
        'TAB_COUNT=1',
        'for wid in $VALID_WIDS; do',
        '  WM_CLASS=$(xprop -id "$wid" WM_CLASS 2>/dev/null || true)',
        '  case "$WM_CLASS" in',
        '    *gnome-terminal*|*Gnome-terminal*)',
        '      # Count bash children of gnome-terminal-server for tab count',
        '      GT_PID=$(xprop -id "$wid" _NET_WM_PID 2>/dev/null | grep -oP "\\d+" || true)',
        '      if [ -n "$GT_PID" ]; then',
        '        TC=$(ps --ppid "$GT_PID" -o comm= 2>/dev/null | grep -c bash || true)',
        '        if [ "$TC" -gt "$TAB_COUNT" ]; then TAB_COUNT=$TC; fi',
        '      fi',
        '      ;;',
        '  esac',
        'done',
        '',
        'for wid in $VALID_WIDS; do',
        '  # Activate window (raises and focuses it) with timeout to prevent hangs',
        '  timeout 2 $XDOT windowactivate --sync "$wid" 2>/dev/null || $XDOT windowfocus "$wid" 2>/dev/null',
        '  sleep 0.3',
        '',
        '  # Cycle through all tabs in this window and send keystrokes to each',
        '  TAB_IDX=0',
        '  while [ "$TAB_IDX" -lt "$TAB_COUNT" ]; do',
        '    if [ "$TAB_IDX" -gt 0 ]; then',
        '      # Switch to next tab',
        '      $XDOT key --clearmodifiers ctrl+Page_Down 2>/dev/null',
        '      sleep 0.5',
        '    fi',
        '    # Use XTEST (no --window flag) so keystrokes are not ignored by terminal',
        '    $XDOT key --clearmodifiers Escape 2>/dev/null',
        '    sleep 0.3',
        '    $XDOT key --clearmodifiers ctrl+u 2>/dev/null',
        '    sleep 0.3',
        '    $XDOT type --clearmodifiers --delay 50 "continue" 2>/dev/null',
        '    sleep 0.2',
        '    $XDOT key Return 2>/dev/null',
        '    sleep 0.3',
        '    SENT=$((SENT + 1))',
        '    TAB_IDX=$((TAB_IDX + 1))',
        '  done',
        'done',
        '',
        '# Restore original window focus',
        'if [ -n "$ORIG_WID" ]; then',
        '  timeout 2 $XDOT windowactivate --sync "$ORIG_WID" 2>/dev/null || $XDOT windowfocus "$ORIG_WID" 2>/dev/null || true',
        'fi',
        '',
        'echo "Sent to $SENT window(s) (strategy: $STRATEGY)"',
        'exit 0',
      );

      fs.writeFileSync(tempScript, scriptLines.join('\n'), { mode: 0o700, flag: 'wx' });

      execFile('/bin/sh', [tempScript], { timeout: 30000 }, (err, stdout, stderr) => {
        // Clean up temp file and directory
        try { fs.unlinkSync(tempScript); fs.rmdirSync(tempDir); } catch (e) { log('debug', `Failed to remove temp script ${tempScript}: ${e.message}`); }

        if (err) {
          log('error', `Failed to send keystrokes: ${err.message}`);
          if (stderr) log('debug', `stderr: ${stderr}`);
          reject(err);
        } else {
          const output = stdout.trim();
          if (output.startsWith('ERROR:')) {
            log('error', output);
            reject(new Error(output));
          } else {
            log('success', 'Sent: Escape, Ctrl+U, then continue + Enter to terminal windows');
            if (output) log('info', output);
            resolve();
          }
        }
      });
    });
  });
}

/**
 * Send keystrokes to Claude Code terminals
 * Handles the rate limit recovery flow:
 * 1. Press Escape to dismiss any open interactive menu (rate-limit-options)
 * 2. Press Ctrl+U to clear any stale input on the command line
 * 3. Type "continue" + Enter to resume the conversation
 *
 * The interactive menu (rate-limit-options) uses arrow keys + Enter navigation,
 * NOT number key selection. Option 1 is selected by default, but we dismiss
 * the menu with Escape instead to avoid state ambiguity.
 */
async function sendContinueToTerminals(opts = {}) {
  if (isDryRun) {
    log('info', `[DRY RUN] Would send "${getConfigValue('resumePrompt', 'continue')}" to ${os.platform()} terminals`);
    return Promise.resolve();
  }

  const escalateTier = opts.escalateTier || false;
  const platform = os.platform();

  return new Promise((resolve, reject) => {
    if (platform === 'win32') {
      // Windows: Use tiered delivery (WezTerm CLI → PowerShell window targeting)
      // On escalateTier, skip WezTerm/WT and go straight to PowerShell SendKeys.
      const resumeText = getConfigValue('resumePrompt', 'continue');
      deliverResume({
        resumeText,
        log,
        skipTiers: escalateTier ? ['wezterm-cli', 'wt-multi-tab'] : [],
        verify: getConfigValue('delivery.verifyTranscripts', true),
        verifyTimeoutMs: getConfigValue('delivery.verifyTimeoutMs', 25000),
      }).then((result) => {
        // Success = the resume reached >=1 session (result.success). We do NOT reject
        // on an unconfirmed transcript here: whether the resume truly landed is decided
        // downstream by verifyResumeByTranscript, which watches the SPECIFIC session's
        // transcript and is backoff-paced (10/20/40/60s). Rejecting on a delivery-layer
        // count would make sendWithRetry re-inject `continue` into an already-resumed
        // session within ~30s. `verified`/`total` are logged for observability only.
        if (result.success) {
          const vinfo = (result.verified != null && result.total != null)
            ? ` (verified ${result.verified}/${result.total})` : '';
          log('success', `Windows delivery succeeded via ${result.tiersAttempted.join(', ')}${vinfo}`);
          resolve();
        } else {
          const reason = result.error || 'Windows delivery failed';
          log('error', `Windows delivery failed: ${reason}`);
          reject(new Error(reason));
        }
      }).catch((err) => {
        log('error', `Windows delivery error: ${err.message}`);
        reject(err);
      });
    } else if (platform === 'darwin') {
      // macOS: Find Claude Code processes and write directly to their TTY devices
      // This avoids needing Accessibility permissions (osascript + System Events)
      exec('ps -eo pid,tty,comm,args', (err, stdout) => {
        if (err) {
          log('error', `Failed to list processes: ${err.message}`);
          reject(err);
          return;
        }
        const lines = stdout.trim().split('\n').slice(1); // skip header
        const claudeProcs = [];
        for (const line of lines) {
          const parts = line.trim().split(/\s+/);
          if (parts.length < 3) continue;
          const tty = parts[1];
          const comm = parts[2];
          const args = parts.slice(3).join(' ');
          // Match comm OR args — catches `node /usr/local/bin/claude` patterns
          if ((/claude/i.test(comm) || /claude/i.test(args)) && tty !== '??' && tty !== '?') {
            claudeProcs.push({ tty: '/dev/' + tty, comm });
          }
        }

        if (claudeProcs.length === 0) {
          log('warning', 'No Claude Code terminal sessions found');
          resolve();
          return;
        }

        const menuSelection = getConfigValue('menuSelection', '1');
        let sent = 0;
        for (const proc of claudeProcs) {
          try {
            // O_NOCTTY: don't adopt as controlling TTY; O_NONBLOCK: fail-fast if buffer full
            const fd = fs.openSync(proc.tty, fs.constants.O_WRONLY | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
            // Escape to dismiss any active modal/dialog
            fs.writeSync(fd, Buffer.from([0x1B]));
            // Menu option selection (resume) if Claude Code shows a numbered menu
            fs.writeSync(fd, menuSelection);
            // Clear line then type 'continue' + Enter (primary resume command)
            fs.writeSync(fd, Buffer.from([0x15])); // Ctrl+U clear line
            fs.writeSync(fd, 'continue\r');
            fs.closeSync(fd);
            sent++;
            log('success', `Sent resume to ${proc.tty} (${proc.comm})`);
          } catch (writeErr) {
            log('warning', `Failed to write to ${proc.tty}: ${writeErr.message}`);
          }
        }

        if (sent > 0) {
          log('success', `Delivered resume to ${sent} Claude session(s)`);
        } else {
          log('warning', 'Failed to deliver to any Claude sessions');
        }
        resolve();
      });
    } else {
      // Linux: Use tiered delivery (tmux > PTY > xdotool)
      // On escalateTier, skip tmux/PTY and go straight to xdotool fallback.
      const resumeText = getConfigValue('resumePrompt', 'continue');
      const menuSelection = getConfigValue('menuSelection', '1');
      if (escalateTier) {
        sendContinueViaXdotool(null).then(resolve).catch(reject);
        return;
      }
      deliverResume({
        resumeText,
        menuSelection,
        log,
        xdotoolFallback: () => sendContinueViaXdotool(null),
      }).then((result) => {
        if (result.success) {
          log('success', `Delivery succeeded (tried: ${result.tiersAttempted.join(', ')})`);
          resolve();
        } else {
          log('error', `All delivery tiers failed: ${result.error} (tried: ${result.tiersAttempted.join(', ')})`);
          reject(new Error(result.error || 'All delivery tiers failed'));
        }
      }).catch((err) => {
        log('error', `Tiered delivery error: ${err.message}`);
        reject(err);
      });
    }
  });
}

/**
 * Trigger manual resume from GUI or API
 * Sends keystrokes to terminal and clears status
 */
function triggerResume() {
  log('info', 'Manual resume triggered');
  sendContinueToTerminals()
    .then(() => {
      log('success', 'Manual resume completed!');
      clearStatus();
      currentResetTime = null;
      stopCountdown();
    })
    .catch((err) => {
      log('error', `Manual resume failed: ${err.message}`);
    });
}

/**
 * Persist the reset just handled so the transcript poller won't re-detect and
 * re-resume the same event. Keyed on the message string (not just reset_time):
 * parseResetTime rolls a past reset forward to tomorrow, so after the reset
 * boundary the same transcript line yields a different reset_time — but the
 * same message. The message is the stable identity across that roll-forward.
 *
 * @param {string|null} message - the handled rate-limit message
 * @param {string|null} resetTimeISO - the handled reset time (belt-and-suspenders)
 */
function writeLastHandledReset(message, resetTimeISO) {
  if (!message && !resetTimeISO) return;
  try {
    fs.mkdirSync(BASE_DIR, { recursive: true });
    const tmp = LAST_HANDLED_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({
      message: message || null,
      reset_time: resetTimeISO || null,
      handled_at: new Date().toISOString(),
    }), 'utf8');
    fs.renameSync(tmp, LAST_HANDLED_FILE);
  } catch (err) {
    log('debug', `Failed to write last-handled-reset marker: ${err.message}`);
  }
}

/**
 * Read the last-handled-reset marker, or null if absent/unreadable.
 */
function readLastHandledReset() {
  try {
    if (!fs.existsSync(LAST_HANDLED_FILE)) return null;
    const d = JSON.parse(fs.readFileSync(LAST_HANDLED_FILE, 'utf8'));
    return (d && (d.message || d.reset_time)) ? d : null;
  } catch {
    return null;
  }
}

/**
 * Capture the currently-active status (top-level or first queue entry) into the
 * last-handled marker. Called wherever status.json transitions detected->cleared
 * (clearStatus / resetStatus) so both the poller's catch-up and its interval can
 * recognise an already-handled event.
 */
function recordHandledResetFromStatus() {
  try {
    if (!fs.existsSync(STATUS_FILE)) return;
    const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    let message = status && typeof status.message === 'string' ? status.message : null;
    let resetTime = status && status.reset_time ? status.reset_time : null;
    if ((!message || !resetTime) && status && Array.isArray(status.queue)) {
      const active = status.queue.find(e => e && e.reset_time);
      if (active) {
        message = message || (typeof active.message === 'string' ? active.message : null);
        resetTime = resetTime || active.reset_time || null;
      }
    }
    if (message || resetTime) writeLastHandledReset(message, resetTime);
  } catch (err) {
    log('debug', `Failed to record handled reset: ${err.message}`);
  }
}

/**
 * Whether a freshly detected event was already handled (and must not be
 * re-resumed by the poller). Same gate for the catch-up and interval passes.
 * Matches on the message string (stable across parseResetTime's roll-forward)
 * OR a reset within 60s of the handled one. Over-blocking is benign: the poller
 * is the redundant net, so a genuinely new same-text limit is still caught live
 * by the watcher/hook.
 */
function isAlreadyHandled(marker, adapted) {
  if (!marker || !adapted) return false;
  if (marker.message && adapted.message && marker.message === adapted.message) return true;
  if (marker.reset_time && !shouldReplaceActiveDetection(marker.reset_time, adapted.reset_time)) return true;
  return false;
}

/**
 * Clear status file
 */
function clearStatus() {
  try {
    // Record what we're clearing first, so the poller won't re-detect and
    // re-resume this same event (esp. after a restart).
    recordHandledResetFromStatus();
    if (currentQueueEntryId) {
      const queue = new RateLimitQueue(STATUS_FILE);
      queue.updateEntryStatus(currentQueueEntryId, 'completed');
      currentQueueEntryId = null;
    } else if (fs.existsSync(STATUS_FILE)) {
      fs.unlinkSync(STATUS_FILE);
    }
    log('debug', 'Status cleared');
  } catch (err) {
    log('error', `Failed to clear status: ${err.message}`);
  }
}

/**
 * Reset status - user-facing command to clear stale rate limit status
 */
function resetStatus() {
  ensureDirectories();

  if (!fs.existsSync(STATUS_FILE)) {
    log('info', 'No rate limit status found. Nothing to reset.');
    return true;
  }

  try {
    // Read current status for logging
    const content = fs.readFileSync(STATUS_FILE, 'utf8');
    const status = JSON.parse(content);

    if (status.detected && status.reset_time) {
      const resetTime = new Date(status.reset_time);
      const now = new Date();

      if (resetTime > now) {
        log('warning', `Active rate limit found (resets at ${resetTime.toLocaleString()})`);
      } else {
        log('info', `Stale rate limit found (was set to reset at ${resetTime.toLocaleString()})`);
      }
    }

    // A manual reset counts as handling the event — record it so the poller
    // won't re-detect and re-resume it after a restart.
    recordHandledResetFromStatus();
    // Clear the status file
    fs.unlinkSync(STATUS_FILE);
    log('success', 'Rate limit status has been reset.');
    log('info', 'The daemon will now wait for new rate limit detection.');

    return true;
  } catch (err) {
    log('error', `Failed to reset status: ${err.message}`);
    return false;
  }
}

/**
 * Get a config value with fallback to default
 * @param {string} key - dot-notation config key
 * @param {*} defaultValue - fallback if config unavailable
 */
function getConfigValue(key, defaultValue) {
  if (!configManager) return defaultValue;
  try {
    const config = configManager.getConfig();
    const parts = key.split('.');
    let val = config;
    for (const part of parts) {
      if (val && typeof val === 'object' && part in val) {
        val = val[part];
      } else {
        return defaultValue;
      }
    }
    return val;
  } catch (e) {
    return defaultValue;
  }
}

/**
 * Send keystrokes with retry on failure.
 * @param {number} maxRetries - max retry attempts
 * @param {number} retryDelaySec - seconds between retries
 * @returns {Promise<boolean>} true if send succeeded
 */
async function sendWithRetry(maxRetries = 3, retryDelaySec = 10, opts = {}) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await sendContinueToTerminals(opts);
      return true;
    } catch (err) {
      log('error', `Keystroke send failed (attempt ${attempt}/${maxRetries}): ${err.message}`);
      if (attempt < maxRetries) {
        log('info', `Retrying in ${retryDelaySec} seconds...`);
        await new Promise(resolve => setTimeout(resolve, retryDelaySec * 1000));
      }
    }
  }
  log('error', `All ${maxRetries} keystroke send attempts failed`);
  return false;
}

/**
 * Attempt resume with post-send verification.
 * After sending keystrokes, watches status.json for re-detection.
 * If rate limit re-appears, retries with exponential backoff.
 */
async function attemptResume() {
  if (_isResumeInProgress) {
    log('info', 'Resume already in progress, skipping duplicate attemptResume() call');
    return;
  }

  // Lockfile check: confirm we're the active daemon instance before acting
  const lock = readLockFile();
  if (lock && lock.pid !== process.pid) {
    if (isProcessRunning(lock.pid)) {
      log('warning', `[LOCK] Another daemon (PID: ${lock.pid}) holds the lock — skipping resume to prevent conflict`);
      return;
    }
    // Dead lock holder — take over
    writeLockFile();
  }

  _isResumeInProgress = true;
  if (metricsServer) metricsServer.increment('resumes_attempted');

  try {
  const maxRetries = getConfigValue('resume.maxRetries', 4);
  const verificationWindowSec = getConfigValue('resume.verificationWindowSec', 90);
  const backoffDelays = [10, 20, 40, 60]; // seconds between resume retries

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = backoffDelays[Math.min(attempt - 1, backoffDelays.length - 1)];
      log('warning', `Resume attempt ${attempt + 1}/${maxRetries + 1} after ${delay}s backoff...`);
      await new Promise(resolve => setTimeout(resolve, delay * 1000));
    }

    log('info', 'Sending continue to terminals...');
    const sent = await sendWithRetry(3, 10, { escalateTier: attempt >= 2 });
    if (!sent) {
      log('error', 'Failed to send keystrokes, will retry resume cycle');
      continue;
    }

    // Read transcript path BEFORE clearing status (clearStatus deletes STATUS_FILE)
    let transcriptPath = null;
    try {
      if (fs.existsSync(STATUS_FILE)) {
        const statusData = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
        transcriptPath = statusData.transcript_path;
        if (!transcriptPath && statusData.queue) {
          const active = statusData.queue.find(e => e.transcript_path);
          if (active) transcriptPath = active.transcript_path;
        }
      }
    } catch (e) { log('debug', `Failed to read status file for transcript path: ${e.message}`); }

    // Clear status IMMEDIATELY after successful delivery to prevent re-firing
    // NOTE: Do NOT clear currentResetTime here — it guards watchStatusFile()
    // from starting new countdowns. It gets cleared in stopCountdown() later.
    log('info', 'Keystrokes delivered, clearing status to prevent duplicate sends');
    clearStatus();

    // Record the timestamp right after sending
    const sentAt = Date.now();

    if (transcriptPath && fs.existsSync(transcriptPath)) {
      log('info', 'Verifying resume via transcript activity...');
      const baselineStats = fs.statSync(transcriptPath);
      verificationAbortController = new AbortController();
      const verification = await verifyResumeByTranscript({
        transcriptPath,
        baselineMtime: baselineStats.mtimeMs,
        baselineSize: baselineStats.size,
        timeoutMs: getConfigValue('resume.activeVerificationTimeoutMs', 15000),
        pollIntervalMs: getConfigValue('resume.activeVerificationPollMs', 1000),
        signal: verificationAbortController.signal,
      });
      verificationAbortController = null;

      if (verification.verified) {
        log('success', `Auto-resume CONFIRMED! Transcript activity detected (+${verification.newBytes} bytes in ${verification.elapsedMs}ms)`);
        if (metricsServer) metricsServer.increment('resumes_succeeded');
        sendNotification('Claude Code Resumed', 'Auto-resume successful after rate limit reset.');
        currentResetTime = null;
        return;
      } else {
        log('warning', 'No transcript activity detected - delivery may have failed');
        continue; // Try next attempt
      }
    }
    // If no transcript path, fall through to existing passive verification

    // Watch for re-detection within the verification window
    log('info', `Verifying resume for ${verificationWindowSec}s...`);
    const reDetected = await new Promise((resolve) => {
      verificationCheckInterval = setInterval(() => {
        const elapsed = (Date.now() - sentAt) / 1000;
        if (elapsed >= verificationWindowSec) {
          clearInterval(verificationCheckInterval); verificationCheckInterval = null;
          resolve(false); // No re-detection — success!
        }

        try {
          if (fs.existsSync(STATUS_FILE)) {
            const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
            // Check if a NEW detection occurred after we sent keystrokes
            if (status.detected && status.last_detected) {
              const detectedAt = new Date(status.last_detected).getTime();
              if (detectedAt > sentAt) {
                clearInterval(verificationCheckInterval); verificationCheckInterval = null;
                resolve(true); // Re-detected — resume failed
              }
            }
          }
        } catch (e) {
          log('debug', `Read error during resume verification: ${e.message}`);
        }
      }, 10000); // Check every 10 seconds
    });

    if (!reDetected) {
      log('success', 'Auto-resume completed! No re-detection within verification window.');
      clearStatus();
      currentResetTime = null;
      return;
    }

    log('warning', 'Rate limit re-detected after resume attempt — API may not be ready yet');
  }

  // All attempts exhausted
  if (metricsServer) metricsServer.increment('resumes_failed');
  log('error', `Resume failed after ${maxRetries + 1} attempts`);
  if (NotificationManager) {
    try {
      const notifier = new NotificationManager();
      notifier.init({ enabled: true, sound: true });
      await notifier.notify('Auto-Resume Failed', `Failed to resume after ${maxRetries + 1} attempts. Manual intervention needed.`);
    } catch (e) {
      log('debug', `Failed to send failure notification: ${e.message}`);
    }
  }
  } finally {
    _isResumeInProgress = false;
  }
}

/**
 * Start countdown timer display
 */
function startCountdown(resetTime) {
  if (_isResumeInProgress) {
    log('info', 'Resume in progress, ignoring new countdown request');
    return;
  }
  if (countdownInterval) {
    clearInterval(countdownInterval);
  }

  currentResetTime = resetTime;
  const postResetDelaySec = getConfigValue('resume.postResetDelaySec', 10);

  countdownInterval = setInterval(() => {
    const now = new Date();
    const remaining = currentResetTime - now;

    if (remaining <= 0) {
      clearInterval(countdownInterval);
      countdownInterval = null;
      safeStdoutWrite(
        `\r${colors.green}[READY] Reset time reached! Waiting ${postResetDelaySec}s for API to fully reset...${colors.reset}\n`
      );
      log('info', `Reset time reached! Waiting ${postResetDelaySec} seconds for API to fully reset...`);

      // Wait for configurable delay after reset time before attempting resume
      setTimeout(() => {
        attemptResume();
      }, postResetDelaySec * 1000);
    } else {
      const formatted = formatTimeRemaining(remaining);
      safeStdoutWrite(
        `\r${colors.yellow}[WAITING] Resuming in ${formatted}...${colors.reset}`
      );
    }
  }, 1000);
}

/**
 * Stop countdown timer
 */
function stopCountdown() {
  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
    safeStdoutWrite('\n');
  }
  currentResetTime = null;
}

/**
 * Read and parse status file
 */
function readStatus() {
  try {
    if (!fs.existsSync(STATUS_FILE)) {
      return null;
    }

    const content = fs.readFileSync(STATUS_FILE, 'utf8');
    const status = JSON.parse(content);

    // Validate required fields
    if (!status.detected || !status.reset_time) {
      return null;
    }

    // Verify HMAC integrity if module available and status is signed
    if (hmacIntegrity && status._hmac) {
      const { valid } = hmacIntegrity.verifyStatus(status);
      if (!valid) {
        log('warning', 'Status file HMAC verification failed — possible tampering, skipping');
        return null;
      }
    }

    return status;
  } catch (err) {
    log('error', `Failed to read status file: ${err.message}`);
    return null;
  }
}

/**
 * Check for existing rate limit status on daemon startup
 */
function initialStatusCheck() {
  const status = readStatus();

  if (!status) {
    log('debug', 'No existing rate limit status found on startup');
    return;
  }

  log('info', 'Found existing rate limit status on startup');

  try {
    const resetTime = new Date(status.reset_time);
    const now = new Date();

    if (resetTime > now) {
      // Reset time is in the future - start countdown
      const remaining = resetTime - now;
      const formatted = formatTimeRemaining(remaining);
      log('info', `Rate limit active. Resuming in ${formatted}...`);
      startCountdown(resetTime);
    } else {
      // Reset time has already passed - check if it's stale
      const staleThresholdMs = getConfigValue('daemon.staleThresholdHours', 2) * 60 * 60 * 1000;
      if (isResetTimeStale(status.reset_time, staleThresholdMs)) {
        log('info', 'Stale rate limit status found on startup (reset_time > 2h ago), clearing');
        clearStatus();
        return;
      }
      // Recently passed - trigger resume immediately
      log('info', 'Reset time recently passed, triggering resume immediately');
      sendContinueToTerminals()
        .then(() => {
          log('success', 'Auto-resume completed for past rate limit!');
          clearStatus();
        })
        .catch((err) => {
          log('error', `Auto-resume failed: ${err.message}`);
        });
    }
  } catch (err) {
    log('error', `Failed to process existing status: ${err.message}`);
  }
}

/**
 * Watch status file for changes
 */
function watchStatusFile() {
  // Check status file every second
  watchInterval = setInterval(() => {
    if (_isResumeInProgress) {
      return; // Don't process status changes while resume is active
    }
    try {
      if (!fs.existsSync(STATUS_FILE)) {
        // No status file, stop countdown if running
        if (currentResetTime) {
          log('info', 'Status file removed, stopping countdown');
          stopCountdown();
        }
        return;
      }

      const stats = fs.statSync(STATUS_FILE);
      const currentMtime = stats.mtimeMs;

      // Check if file was modified
      if (lastStatusMtime && currentMtime === lastStatusMtime) {
        return; // No changes
      }

      lastStatusMtime = currentMtime;

      // Try queue-based reading first
      const queue = new RateLimitQueue(STATUS_FILE);
      const nextEntry = queue.getNextPending();

      if (nextEntry) {
        const resetTime = new Date(nextEntry.reset_time);
        if (isNaN(resetTime.getTime())) {
          log('error', `Invalid reset_time in queue: ${nextEntry.reset_time}`);
          return;
        }
        // Guard: reject stale queue entries
        const staleThresholdMs = getConfigValue('daemon.staleThresholdHours', 2) * 60 * 60 * 1000;
        if (isResetTimeStale(nextEntry.reset_time, staleThresholdMs)) {
          log('info', 'Stale rate limit detected (reset_time > 2h ago), clearing status file');
          try { fs.unlinkSync(STATUS_FILE); } catch (e) { log('debug', `Failed to remove stale status file: ${e.message}`); }
          return;
        }
        if (!currentResetTime || currentResetTime.getTime() !== resetTime.getTime()) {
          if (metricsServer) metricsServer.increment('rate_limits_detected');
          log('warning', '');
          log('warning', 'Rate limit detected!');
          log('info', `Reset time: ${resetTime.toLocaleString()}`);
          log('info', `Message: ${nextEntry.message || 'N/A'}`);
          currentQueueEntryId = nextEntry.id;

          if (dashboard) {
            dashboard.updateDaemonStatus({
              detected: true,
              reset_time: nextEntry.reset_time,
              message: nextEntry.message || 'Rate limit detected'
            });
          }

          startCountdown(resetTime);
        }
        return; // Queue handled it, skip old-format reading
      }

      // Read and parse status (old format fallback)
      const status = readStatus();

      if (!status) {
        return;
      }

      // Check if rate limit is detected
      if (status.detected && status.reset_time) {
        const resetTime = new Date(status.reset_time);

        if (isNaN(resetTime.getTime())) {
          log('error', `Invalid reset_time in status file: ${status.reset_time}`);
          return;
        }

        // Guard: reject stale reset times to prevent re-detection loops
        const staleThresholdMs = getConfigValue('daemon.staleThresholdHours', 2) * 60 * 60 * 1000;
        if (isResetTimeStale(status.reset_time, staleThresholdMs)) {
          log('info', 'Stale rate limit detected in status file (reset_time > 2h ago), auto-clearing');
          clearStatus();
          return;
        }

        // Only start new countdown if reset time changed
        if (!currentResetTime || currentResetTime.getTime() !== resetTime.getTime()) {
          log('warning', '');
          log('warning', 'Rate limit detected!');
          log('info', `Reset time: ${resetTime.toLocaleString()}`);
          log('info', `Message: ${status.message || 'N/A'}`);
          log('debug', `Timezone: ${status.timezone || 'N/A'}`);

          // Update dashboard with rate limit status
          if (dashboard) {
            dashboard.updateDaemonStatus({
              detected: true,
              reset_time: status.reset_time,
              message: status.message || 'Rate limit detected'
            });
          }

          startCountdown(resetTime);
        }
      } else if (!status.detected && currentResetTime) {
        // Rate limit cleared manually
        log('info', 'Rate limit cleared, stopping countdown');

        // Update dashboard with cleared status
        if (dashboard) {
          dashboard.updateDaemonStatus({
            detected: false,
            message: 'Rate limit cleared'
          });
        }

        stopCountdown();
      }
    } catch (err) {
      log('error', `Error watching status file: ${err.message}`);
    }
  }, 1000);

  log('success', 'Watching status file for changes...');
  log('info', `Status file: ${STATUS_FILE}`);
  log('info', 'Press Ctrl+C to stop daemon');
}

const HOOK_WATCHDOG_WARN_INTERVAL_MS = 60 * 60 * 1000; // rate-limit the hook-deregistered warning to once/hour

/**
 * Decide whether the self-watchdog should warn that the Stop hook may be
 * deregistered. Extracted as a pure function so Check 4's logic is
 * unit-testable without the 60s setInterval or live state (Task P3).
 *
 * A rate-limited session emits no Stop events, so an active detection in
 * status.json is exactly when the hook is expected to stay silent — that
 * must suppress the warning rather than trigger it. The warning is also
 * rate-limited to once/hour since the watchdog cycle runs every minute.
 *
 * @param {object} params
 * @param {number} params.heartbeatAgeMs - ms since the Stop hook last ran
 * @param {number} params.thresholdMs - configured staleness threshold
 * @param {boolean} params.claudeRunning - whether Claude Code processes appear to be running
 * @param {boolean} params.activeDetection - whether status.json currently has an active detection
 * @param {number|null} params.lastWarnedAtMs - ms timestamp of the last emitted warning, or null
 * @param {number} params.nowMs - current time in ms
 * @returns {{warn: boolean, message?: string}}
 */
function decideHookWatchdogWarning({ heartbeatAgeMs, thresholdMs, claudeRunning, activeDetection, lastWarnedAtMs, nowMs }) {
  if (heartbeatAgeMs <= thresholdMs) return { warn: false };
  if (!claudeRunning) return { warn: false };
  if (activeDetection) return { warn: false };
  if (lastWarnedAtMs != null && (nowMs - lastWarnedAtMs) < HOOK_WATCHDOG_WARN_INTERVAL_MS) return { warn: false };

  const ageHours = (heartbeatAgeMs / (60 * 60 * 1000)).toFixed(1);
  return {
    warn: true,
    message: `[WATCHDOG] No Stop events in ${ageHours}h — sessions may be idle, or the hook may be deregistered.`,
  };
}

/**
 * Self-watchdog: verify daemon's own health every 60 seconds.
 * Checks that watch interval is active, directories are writable,
 * and memory usage is within limits.
 */
function startSelfWatchdog() {
  selfWatchdogInterval = setInterval(() => {
    try {
      // Increment cycle counter for periodic sub-tasks
      watchdogCycleCount++;

      // Check 1: watch interval is still active
      if (isRunning && !watchInterval) {
        log('warning', '[WATCHDOG] Watch interval lost, restarting...');
        watchStatusFile();
      }

      // Check 2: base directory is writable
      try {
        fs.accessSync(BASE_DIR, fs.constants.W_OK);
      } catch (e) {
        log('error', `[WATCHDOG] Base directory not writable: ${BASE_DIR}`);
        // Attempt to recreate
        try { fs.mkdirSync(BASE_DIR, { recursive: true }); } catch (e2) { log('debug', `[WATCHDOG] Failed to recreate base dir ${BASE_DIR}: ${e2.message}`); }
      }

      // Check 3: memory usage < 200MB
      const memUsage = process.memoryUsage();
      const heapMB = Math.round(memUsage.heapUsed / 1024 / 1024);
      if (heapMB > 200) {
        log('error', `[WATCHDOG] Memory usage too high: ${heapMB}MB. Exiting for restart.`);
        process.exit(1); // SessionStart hook will restart us
      }

      // Check 4: hook heartbeat watchdog — warn if Stop hook hasn't fired while Claude is running
      try {
        const hookWatchdogThresholdHours = getConfigValue('daemon.hookWatchdogThresholdHours', 2);
        const thresholdMs = hookWatchdogThresholdHours * 60 * 60 * 1000;

        if (fs.existsSync(HOOK_HEARTBEAT_FILE)) {
          const hookHb = JSON.parse(fs.readFileSync(HOOK_HEARTBEAT_FILE, 'utf8'));
          const lastRun = hookHb && hookHb.last_hook_run ? new Date(hookHb.last_hook_run).getTime() : 0;
          const ageMs = Date.now() - lastRun;

          if (ageMs > thresholdMs) {
            // Only warn if Claude Code processes appear to be running
            const claudeRunning = isClaudeRunning();
            if (claudeRunning) {
              // A rate-limited session emits no Stop events, so an active
              // detection means the hook is expected to be silent — not warn.
              const activeDetection = !!readStatus();
              const decision = decideHookWatchdogWarning({
                heartbeatAgeMs: ageMs,
                thresholdMs,
                claudeRunning,
                activeDetection,
                lastWarnedAtMs: lastHookWatchdogWarnAtMs,
                nowMs: Date.now(),
              });
              if (decision.warn) {
                log('warning', decision.message);
                lastHookWatchdogWarnAtMs = Date.now();
              }
            }
          }
        }
      } catch (e) {
        // Non-fatal — hook heartbeat check is best-effort
      }

      // Check 5: version mismatch detection (every 5th cycle = ~5 minutes)
      if (watchdogCycleCount % 5 === 0) {
        try {
          const pluginJsonPath = path.join(__dirname, '.claude-plugin', 'plugin.json');
          if (fs.existsSync(pluginJsonPath)) {
            const pluginData = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
            if (pluginData.version && pluginData.version !== VERSION) {
              log('warning', `[WATCHDOG] Version mismatch: running v${VERSION}, disk has v${pluginData.version}. Restart daemon to apply update.`);
              sendNotification('Auto-Resume Update Available', `Running v${VERSION}, update v${pluginData.version} available. Restart daemon.`);
            }
          }
        } catch (e) {
          log('debug', `[WATCHDOG] Version check failed: ${e.message}`);
        }
      }
    } catch (err) {
      log('error', `[WATCHDOG] Self-check failed: ${err.message}`);
    }
  }, 60000);

  log('debug', 'Self-watchdog started (checking every 60s)');
}

/**
 * Atomic status write (.tmp + rename), matching the other status writers so a
 * crash mid-write can never leave a truncated status.json behind.
 *
 * @param {object} statusData - the status object to persist
 */
function writeStatusAtomic(statusData) {
  try { fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true }); } catch (_) {}
  const tmpFile = STATUS_FILE + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(statusData, null, 2), 'utf8');
  fs.renameSync(tmpFile, STATUS_FILE);
}

/**
 * Pure per-tick decision for the transcript poller — extracted from the
 * setInterval body so the update rule is unit-testable without file IO or the
 * 30s timer. Applies the staleness guard first, then the shared
 * active-detection update rule (replace only when the reset drifts >60s).
 *
 * @param {object|null} currentStatus - parsed active status.json, or null
 * @param {object|null} result - analyzeTranscript result
 * @param {object} [opts]
 * @param {number} [opts.staleThresholdMs] - staleness window (default 2h)
 * @param {string} [opts.nowISO] - timestamp for last_detected (default now)
 * @returns {{ write: boolean, reason: string, status: object|null }}
 */
function decideTranscriptPollWrite(currentStatus, result, opts = {}) {
  const staleThresholdMs = opts.staleThresholdMs != null
    ? opts.staleThresholdMs
    : 2 * 60 * 60 * 1000;
  const nowISO = opts.nowISO || new Date().toISOString();

  if (!result || !result.detected) {
    return { write: false, reason: 'no-detection', status: null };
  }
  if (isResetTimeStale(result.reset_time, staleThresholdMs)) {
    return { write: false, reason: 'stale', status: null };
  }

  const active = !!(currentStatus && currentStatus.detected);
  if (active && !shouldReplaceActiveDetection(currentStatus.reset_time, result.reset_time)) {
    return { write: false, reason: 'active-within-threshold', status: null };
  }

  const status = {
    detected: true,
    reset_time: result.reset_time,
    timezone: result.timezone,
    last_detected: nowISO,
    message: result.message,
    detection_source: 'transcript_poll',
  };
  // M5: carry the detection provenance ('metadata'|'prose') from scanFileTail.
  if (result.detected_via) status.detected_via = result.detected_via;
  return { write: true, reason: active ? 'update-active' : 'new', status };
}

// Poller tuning. The poller reads a 64KB tail (M4) — larger than the watcher's
// 16KB offset reads — so a rate-limit burst near the end of a stalled transcript
// is not missed. The steady-state interval only looks at files touched in the
// last 10 min; the one-shot startup catch-up looks back the full 2h stale window
// (M2) so an event written while the daemon was down is still recovered.
const POLL_TAIL_BYTES = 64 * 1024;
const POLL_INTERVAL_WINDOW_MS = 10 * 60 * 1000;
const POLL_CATCHUP_WINDOW_MS = 2 * 60 * 60 * 1000;
const POLL_MAX_FILES = 8;

/**
 * Collect .jsonl transcripts modified within `windowMs`, newest first, capped at
 * POLL_MAX_FILES. Walks the projects tree (depth-limited). Returns
 * [{ file, mtimeMs, size }].
 */
function collectRecentTranscripts(projectsDir, windowMs) {
  const cutoff = Date.now() - windowMs;
  const found = [];
  const scanDir = (dir, depth = 0) => {
    if (depth > 3) return; // Don't go too deep
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      log('debug', `[POLL] Cannot read directory ${dir}: ${e.message}`);
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath, depth + 1);
      } else if (entry.name.endsWith('.jsonl')) {
        try {
          const stats = fs.statSync(fullPath);
          if (stats.mtimeMs >= cutoff) {
            found.push({ file: fullPath, mtimeMs: stats.mtimeMs, size: stats.size });
          }
        } catch (e) { log('debug', `[POLL] Cannot stat transcript file ${fullPath}: ${e.message}`); }
      }
    }
  };
  scanDir(projectsDir);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, POLL_MAX_FILES);
}

/**
 * Offset-aware scan of one transcript. First sight of a file scans its 64KB
 * tail; thereafter only the bytes appended since last time are scanned. The
 * offset is recorded BEFORE returning (even when a detection is found) so the
 * same bytes are never scanned twice — this is what breaks the re-detection
 * loop after a resume. Returns the C1 adapter shape ({ detected: true, ... })
 * or null. parseResetTime was already applied inside scanFileTail — never
 * re-applied here.
 */
function scanTranscriptOffsetAware(file, size) {
  const lastSize = _pollFileSizes[file];
  let startOffset = null; // null => scanFileTail reads the 64KB tail (first sight)
  if (typeof lastSize === 'number') {
    if (size <= lastSize) {
      _pollFileSizes[file] = size; // truncated/rotated or unchanged — nothing new
      return null;
    }
    startOffset = lastSize; // only the appended bytes
  }
  _pollFileSizes[file] = size;
  const raw = scanFileTail(file, POLL_TAIL_BYTES, startOffset);
  if (!raw) return null;
  return { detected: true, ...raw };
}

/**
 * One transcript-polling pass over the recent files. Scans newest-first and
 * stops at the first ACTIONABLE (non-stale, not-already-handled) detection —
 * a stale event in a newer file must not mask a fresh one in an older file.
 * Writes status.json atomically when a new/updated detection is found.
 *
 * @param {object} [opts]
 * @param {number} [opts.windowMs] - freshness window (10 min interval / 2h catch-up)
 * @returns {{ wrote: boolean, reason: string, file: string|null }}
 */
function runTranscriptPollPass(opts = {}) {
  const windowMs = opts.windowMs != null ? opts.windowMs : POLL_INTERVAL_WINDOW_MS;
  const projectsDir = path.join(HOME_DIR, '.claude', 'projects');
  if (!fs.existsSync(projectsDir)) return { wrote: false, reason: 'no-projects-dir', file: null };

  // An active detection no longer short-circuits the poll: we still scan, then
  // apply the shared update rule so a genuine event with a materially different
  // reset can overwrite a bogus one (see decideTranscriptPollWrite).
  const currentStatus = readStatus();
  const staleThresholdMs = getConfigValue('daemon.staleThresholdHours', 2) * 60 * 60 * 1000;
  const marker = readLastHandledReset();

  let outcome = { wrote: false, reason: 'no-detection', file: null };

  for (const { file, size } of collectRecentTranscripts(projectsDir, windowMs)) {
    let adapted;
    try {
      adapted = scanTranscriptOffsetAware(file, size);
    } catch (e) {
      log('debug', `[POLL] Transcript scan error for ${file}: ${e.message}`);
      continue;
    }
    if (!adapted) continue;

    // A >2h-old limit in a newer file must not mask a fresh one in an older
    // file — keep scanning (this file's offset is already recorded).
    if (isResetTimeStale(adapted.reset_time, staleThresholdMs)) {
      log('debug', '[POLL] Ignoring stale rate limit (reset_time is more than 2h in the past)');
      outcome = { wrote: false, reason: 'stale', file };
      continue;
    }

    // Already resumed (possibly before a restart): the offset above already
    // advanced past these bytes, so this only fires on the first sighting.
    if (isAlreadyHandled(marker, adapted)) {
      log('debug', '[POLL] Skipping already-handled reset (marker match)');
      outcome = { wrote: false, reason: 'already-handled', file };
      continue;
    }

    // First actionable detection — decide and stop.
    const decision = decideTranscriptPollWrite(currentStatus, adapted, { staleThresholdMs });
    if (decision.write) {
      if (decision.reason === 'update-active') {
        log('warning', `[POLL] updating active detection: reset ${currentStatus.reset_time} → ${adapted.reset_time}`);
      } else {
        log('warning', '[POLL] Rate limit detected via transcript polling (Stop hook may have missed it)');
      }
      writeStatusAtomic(decision.status);
      return { wrote: true, reason: decision.reason, file };
    }
    return { wrote: false, reason: decision.reason, file };
  }

  return outcome;
}

/**
 * Redundant transcript polling — scans recent transcripts (metadata-first, via
 * the watcher's scanFileTail) as a fallback when the Stop hook doesn't fire.
 * Runs a one-shot 2h catch-up at startup (M2), then every 30s over a 10-min
 * window. Offset-aware + last-handled marker keep it from re-resuming an event
 * it (or another component) already handled.
 */
function startTranscriptPolling() {
  const enabled = getConfigValue('daemon.transcriptPolling', true);
  if (!enabled) {
    log('debug', 'Transcript polling disabled by config');
    return;
  }

  // One-shot startup catch-up over the full 2h stale window: recovers a limit
  // event written while the daemon was down/stale (the incident's 18:14 gap).
  try {
    const catchupResult = runTranscriptPollPass({ windowMs: POLL_CATCHUP_WINDOW_MS });
    if (catchupResult.wrote) {
      log('warning', `[POLL] Startup catch-up found an unhandled rate limit in ${path.basename(catchupResult.file)}`);
    }
  } catch (e) {
    log('debug', `[POLL] Startup catch-up scan error: ${e.message}`);
  }

  transcriptPollInterval = setInterval(() => {
    try {
      runTranscriptPollPass({ windowMs: POLL_INTERVAL_WINDOW_MS });
    } catch (err) {
      log('debug', `[POLL] Transcript scan error: ${err.message}`);
    }
  }, 30000); // Every 30 seconds

  log('debug', 'Transcript polling started (scanning every 30s)');
}

/**
 * Start daemon
 */
function startDaemon() {
  // Dry-run mode for CLI tests: validate command routing without starting daemon
  if (process.env.DAEMON_DRY_RUN === '1') {
    log('info', 'Dry run mode — exiting cleanly');
    process.exit(0);
  }

  // Crash-loop self-protection: refuse to start if we crashed too recently
  // This prevents rapid restart loops even without systemd StartLimitBurst
  const crashLockFile = path.join(BASE_DIR, '.last-start');
  const MIN_RESTART_INTERVAL_SEC = 30;
  try {
    if (fs.existsSync(crashLockFile)) {
      const lastStart = parseInt(fs.readFileSync(crashLockFile, 'utf8').trim(), 10);
      const elapsed = Math.floor(Date.now() / 1000) - lastStart;
      if (elapsed < MIN_RESTART_INTERVAL_SEC) {
        const wait = MIN_RESTART_INTERVAL_SEC - elapsed;
        log('warning', `Started ${elapsed}s ago (min interval: ${MIN_RESTART_INTERVAL_SEC}s). Waiting ${wait}s...`);
        // Sleep instead of exiting — avoids triggering systemd restart
        const sleepMs = wait * 1000;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
      }
    }
    fs.writeFileSync(crashLockFile, String(Math.floor(Date.now() / 1000)));
  } catch (e) {
    log('debug', `Failed to update crash lock file: ${e.message}`);
  }

  // Check if already running via PID file
  const existingPid = readPidFile();
  if (existingPid && isProcessRunning(existingPid)) {
    log('warning', `Daemon is already running (PID: ${existingPid})`);
    log('info', 'Run "node auto-resume-daemon.js stop" to stop it first');
    process.exit(1);
  }

  // Check lockfile for concurrent instance (catches near-simultaneous starts
  // that might both pass the PID check above before either writes daemon.pid)
  const existingLock = readLockFile();
  if (existingLock && isProcessRunning(existingLock.pid)) {
    log('warning', `Another daemon instance already holds the lock (PID: ${existingLock.pid}, started: ${existingLock.started_at})`);
    log('info', 'Run "node auto-resume-daemon.js stop" to stop it first');
    process.exit(1);
  }

  // Clean up stale PID file
  if (existingPid) {
    removePidFile();
  }

  // Ensure directories exist
  ensureDirectories();

  // Write lockfile before PID file so we claim ownership early
  if (!writeLockFile()) {
    try {
      const ageMs = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;
      if (ageMs > 5 * 60 * 1000) {
        fs.unlinkSync(LOCK_FILE);
        if (!writeLockFile()) {
          log('error', 'Lock acquisition failed after stale lock removal');
          process.exit(1);
        }
      } else {
        log('error', 'Daemon already running — lock held by live process');
        process.exit(1);
      }
    } catch (e) {
      log('error', `Lock check failed: ${e.message}`);
      process.exit(1);
    }
  }

  // Write PID file
  writePidFile();

  // Setup signal handlers
  setupSignalHandlers();

  // Show banner
  showBanner();

  // Startup diagnostics
  log('info', `Platform: ${os.platform()} (${os.arch()}) | Node ${process.version}`);
  log('info', `Delivery tier: ${detectDeliveryTier()}`);
  log('info', `HMAC: ${hmacIntegrity ? 'enabled' : 'disabled'} | Config: ${configManager ? 'loaded' : 'N/A'} | Analytics: ${AnalyticsCollector ? 'loaded' : 'N/A'} | Notifications: ${NotificationManager ? 'loaded' : 'N/A'}`);

  if (isDryRun) {
    log('warning', '============================================================');
    log('warning', '[DRY RUN] Mode active — rate limits detected but NO keystrokes sent');
    log('warning', '============================================================');
  }
  log('success', `Daemon started (PID: ${process.pid})`);
  log('info', `Log file: ${LOG_FILE}`);
  log('info', `PID file: ${PID_FILE}`);

  // Start heartbeat (so SessionStart hook can detect wedged daemons)
  startHeartbeat();

  // Start self-watchdog (periodic health check)
  startSelfWatchdog();

  // Start dashboard servers if available
  if (DashboardIntegration) {
    startDashboard();
  }

  // Start Prometheus metrics server if enabled
  if (MetricsServer && getConfigValue('metrics.enabled', false)) {
    startMetricsServer();
  }

  // Check for existing rate limit status before starting watcher
  initialStatusCheck();

  // Start transcript polling (redundant detection fallback)
  startTranscriptPolling();

  // Start watching
  isRunning = true;
  watchStatusFile();

  // Start process watcher as fallback detection
  try {
    const { ProcessWatcher } = require('./src/watcher/process-watcher');
    processWatcher = new ProcessWatcher({ logFn: log, debounceMs: 2000 });
    processWatcher.start();
  } catch (err) {
    log('warning', `Process watcher not available: ${err.message}`);
  }

  // Keep event loop alive when running as a service (no TTY / stdin closed).
  // Create a server on a random port as a guaranteed event loop anchor.
  // This is more reliable than setInterval alone in Node 25+.
  const net = require('net');
  const keepAlive = net.createServer();
  keepAlive.listen(0, '127.0.0.1', () => {
    log('debug', `Keep-alive server on port ${keepAlive.address().port}`);
  });
  keepAlive.on('error', () => {}); // Ignore port conflicts
}

/**
 * Start Prometheus metrics server
 */
async function startMetricsServer() {
  try {
    const port = getConfigValue('metrics.port', 9199);
    metricsServer = new MetricsServer({
      port,
      logger: { log: (level, msg) => log(level, msg) }
    });
    await metricsServer.start();
    log('success', `Metrics server started on http://127.0.0.1:${port}/metrics`);
  } catch (err) {
    log('warning', `Failed to start metrics server: ${err.message}`);
    metricsServer = null;
  }
}

/**
 * Start dashboard servers
 */
async function startDashboard() {
  try {
    // Create a simple config provider for the dashboard
    const dashboardConfig = {
      get: (key) => {
        const defaults = {
          'gui.enabled': true,
          'gui.port': 3737,
          'websocket.enabled': true,
          'websocket.port': 3847,
          'api.enabled': true,
          'api.port': 3848
        };
        return defaults[key];
      },
      getConfig: () => ({
        gui: { enabled: true, port: 3737 },
        websocket: { enabled: true, port: 3847 },
        api: { enabled: true, port: 3848 }
      })
    };

    dashboard = new DashboardIntegration({
      configManager: dashboardConfig,
      logger: {
        debug: (msg) => log('debug', msg),
        info: (msg) => log('info', msg),
        warn: (msg) => log('warning', msg),
        error: (msg) => log('error', msg)
      }
    });

    await dashboard.startServers();

    // Listen for action events from GUI
    dashboard.on('action:resume', (data) => {
      log('info', `Resume requested from GUI for session: ${data.sessionId}`);
      triggerResume();
    });

    dashboard.on('action:clear', (data) => {
      log('info', `Clear requested from GUI for session: ${data.sessionId}`);
      resetStatus();
    });

    dashboard.on('action:reset_status', () => {
      log('info', 'Reset status requested from GUI');
      resetStatus();
    });

    dashboard.on('action:config_update', (data) => {
      log('info', 'Config update received from GUI');
      // Config is stored in localStorage on client side
      // Could save to daemon config file here if needed
    });

    log('success', 'Dashboard servers started');
    log('info', '  GUI: http://localhost:3737');
    log('info', '  WebSocket: ws://localhost:3847');
    log('info', '  API: http://localhost:3848');
  } catch (error) {
    log('error', `Failed to start dashboard: ${error.message}`);
    // Continue daemon operation even if dashboard fails
  }
}

/**
 * Setup signal handlers for graceful shutdown
 */
function setupSignalHandlers() {
  const shutdown = async (signal) => {
    console.log('');
    log('info', `Received ${signal}, shutting down gracefully...`);

    // Stop watching
    if (watchInterval) {
      clearInterval(watchInterval);
      watchInterval = null;
    }

    // Stop countdown
    stopCountdown();

    // Stop heartbeat
    stopHeartbeat();

    // Stop self-watchdog
    if (selfWatchdogInterval) {
      clearInterval(selfWatchdogInterval);
      selfWatchdogInterval = null;
    }

    // Stop transcript polling
    if (transcriptPollInterval) {
      clearInterval(transcriptPollInterval);
      transcriptPollInterval = null;
    }

    // Stop passive verification interval if active
    if (verificationCheckInterval) {
      clearInterval(verificationCheckInterval);
      verificationCheckInterval = null;
    }

    // Cancel active transcript verifier if running
    if (verificationAbortController) {
      verificationAbortController.abort();
      verificationAbortController = null;
    }

    // Stop process watcher
    if (processWatcher) {
      processWatcher.stop();
      processWatcher = null;
    }

    // Stop dashboard servers
    if (dashboard) {
      try {
        await dashboard.stopServers();
        log('info', 'Dashboard servers stopped');
      } catch (error) {
        log('error', `Error stopping dashboard: ${error.message}`);
      }
    }

    // Stop metrics server
    if (metricsServer) {
      try {
        await metricsServer.stop();
        log('info', 'Metrics server stopped');
      } catch (error) {
        log('debug', `Error stopping metrics server: ${error.message}`);
      }
    }

    // Send death notification if this is an error shutdown
    if (signal === 'ERROR' && NotificationManager) {
      try {
        const notifier = new NotificationManager();
        notifier.init({ enabled: true, sound: false });
        await notifier.notify('Auto-Resume Daemon Crashed', `Daemon exited due to: ${signal}`);
      } catch (e) {
        log('debug', `Failed to send crash notification during shutdown: ${e.message}`);
      }
    }

    // Remove PID file and lockfile
    removePidFile();
    removeLockFile();

    log('success', 'Daemon stopped');
    process.exit(0);
  };

  process.on('SIGINT', () => {
    const forceExit = setTimeout(() => process.exit(1), 5000);
    forceExit.unref();
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    const forceExit = setTimeout(() => process.exit(1), 5000);
    forceExit.unref();
    shutdown('SIGTERM');
  });

  // Handle uncaught errors - but NOT EPIPE (that's expected in background)
  process.on('uncaughtException', async (err) => {
    // EPIPE is expected when running detached - just switch to background mode
    if (err.code === 'EPIPE') {
      isBackgroundMode = true;
      return;  // Don't crash, just continue
    }

    log('error', `Uncaught exception: ${err.message}`);
    log('error', err.stack);

    const forceExit = setTimeout(() => process.exit(1), 5000);
    forceExit.unref();

    // Last-gasp death notification
    if (NotificationManager) {
      try {
        const notifier = new NotificationManager();
        notifier.init({ enabled: true, sound: false });
        await notifier.notify('Auto-Resume Daemon Crashed',
          `Fatal error: ${err.message}. Daemon will restart on next Claude Code session.`);
      } catch (e) {
        log('debug', `Failed to send fatal error notification: ${e.message}`);
      }
    }

    shutdown('ERROR');
  });
}

/**
 * Detect the delivery tier that will be used for this platform/environment.
 * Uses only environment variables and os.platform() — no commands executed.
 * @returns {string} Human-readable delivery tier description
 */
function detectDeliveryTier() {
  if (os.platform() === 'win32') {
    // Windows delivery: WezTerm CLI → Windows Terminal multi-tab → PowerShell SendKeys
    if (process.env.WEZTERM_PANE != null || process.env.WEZTERM_EXECUTABLE) {
      return 'windows (WezTerm CLI)';
    }
    if (process.env.WT_SESSION) {
      return 'windows (Windows Terminal)';
    }
    return 'windows (PowerShell SendKeys)';
  }

  // Unix: tmux → pty → xdotool/ydotool
  if (process.env.TMUX) {
    return 'tmux';
  }

  const isWayland = process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY;
  if (isWayland) {
    return 'ydotool (Wayland)';
  }

  if (process.env.DISPLAY) {
    return 'xdotool (X11)';
  }

  return 'pty';
}

/**
 * Show banner
 */
function showBanner() {
  console.log('');
  console.log(
    `${colors.magenta}  ╔═══════════════════════════════════════════════════════════════╗${colors.reset}`
  );
  console.log(
    `${colors.magenta}  ║      Claude Code Auto-Resume Daemon v${VERSION}                 ║${colors.reset}`
  );
  console.log(
    `${colors.magenta}  ║      Background service for automatic session resume          ║${colors.reset}`
  );
  console.log(
    `${colors.magenta}  ╚═══════════════════════════════════════════════════════════════╝${colors.reset}`
  );
  console.log('');
}

/**
 * Run test mode - simulate countdown and send keystrokes
 * @param {number} seconds - Number of seconds to wait
 */
async function runTest(seconds) {
  showBanner();
  log('warning', `[TEST MODE] Simulating rate limit with ${seconds} second countdown`);
  log('warning', 'WARNING: This will send Escape + Ctrl+U + "continue" + Enter to terminal windows!');
  log('info', '');

  const resetTime = new Date(Date.now() + seconds * 1000);

  return new Promise((resolve) => {
    const testInterval = setInterval(() => {
      const now = new Date();
      const remaining = resetTime - now;

      if (remaining <= 0) {
        clearInterval(testInterval);
        safeStdoutWrite(
          `\r${colors.green}[TEST] Countdown complete! Sending keystrokes...${colors.reset}\n`
        );

        sendContinueToTerminals()
          .then(() => {
            log('success', '[TEST] Test completed successfully!');
            resolve();
          })
          .catch((err) => {
            log('error', `[TEST] Failed to send keystrokes: ${err.message}`);
            resolve();
          });
      } else {
        const formatted = formatTimeRemaining(remaining);
        safeStdoutWrite(
          `\r${colors.yellow}[TEST] Sending "continue" in ${formatted}...${colors.reset}`
        );
      }
    }, 1000);
  });
}

/**
 * Show current configuration
 */
function showConfig() {
  if (!configManager) {
    log('error', 'config-manager module not available');
    return false;
  }

  try {
    const config = configManager.getConfig();
    console.log(`${colors.cyan}Current Configuration:${colors.reset}`);
    console.log(JSON.stringify(config, null, 2));
    console.log(`\n${colors.blue}Config file:${colors.reset} ${configManager.getConfigPath()}`);
    return true;
  } catch (err) {
    log('error', `Failed to load config: ${err.message}`);
    return false;
  }
}

/**
 * Set a configuration value
 * @param {string} key - Configuration key (supports dot notation)
 * @param {string} value - Value to set
 */
function setConfigValue(key, value) {
  if (!configManager) {
    log('error', 'config-manager module not available');
    return false;
  }

  if (!key) {
    log('error', 'Usage: node auto-resume-daemon.js config set <key> <value>');
    log('info', 'Example: node auto-resume-daemon.js config set checkInterval 10000');
    log('info', 'Example: node auto-resume-daemon.js config set notifications.enabled true');
    return false;
  }

  try {
    // Parse value to appropriate type
    let parsedValue = value;
    if (value === 'true') parsedValue = true;
    else if (value === 'false') parsedValue = false;
    else if (!isNaN(value) && value !== '') parsedValue = Number(value);

    configManager.setConfigValue(key, parsedValue);
    log('success', `Set ${key} = ${JSON.stringify(parsedValue)}`);
    return true;
  } catch (err) {
    log('error', `Failed to set config value: ${err.message}`);
    return false;
  }
}

/**
 * Show analytics statistics
 */
function showAnalytics() {
  if (!AnalyticsCollector) {
    log('error', 'analytics-collector module not available');
    return false;
  }

  try {
    const analytics = new AnalyticsCollector();
    const stats = analytics.getStatistics();
    const prediction = analytics.getPrediction();

    console.log(`${colors.cyan}Analytics Summary:${colors.reset}\n`);

    console.log(`${colors.yellow}Last 7 Days:${colors.reset}`);
    console.log(`  Rate limits: ${stats.last7Days.rateLimitCount}`);
    console.log(`  Resumes: ${stats.last7Days.resumeCount} (${stats.last7Days.successfulResumes} successful)`);
    console.log(`  Avg wait time: ${stats.last7Days.avgWaitTimeMinutes} minutes`);

    console.log(`\n${colors.yellow}Last 30 Days:${colors.reset}`);
    console.log(`  Rate limits: ${stats.last30Days.rateLimitCount}`);
    console.log(`  Resumes: ${stats.last30Days.resumeCount} (${stats.last30Days.successfulResumes} successful)`);
    console.log(`  Daily average: ${stats.last30Days.dailyAverage.toFixed(1)} rate limits/day`);

    console.log(`\n${colors.yellow}All Time:${colors.reset}`);
    console.log(`  Total rate limits: ${stats.allTime.rateLimitCount}`);
    console.log(`  Total resumes: ${stats.allTime.resumeCount}`);

    console.log(`\n${colors.yellow}Prediction:${colors.reset}`);
    console.log(`  Confidence: ${prediction.confidence}`);
    console.log(`  ${prediction.message}`);

    return true;
  } catch (err) {
    log('error', `Failed to load analytics: ${err.message}`);
    return false;
  }
}

/**
 * Show daemon logs
 * @param {Object} options - Log options
 * @param {number} [options.lines=20] - Number of lines to show
 * @param {boolean} [options.follow=false] - Follow log file (not implemented for CLI)
 */
function showLogs(options = {}) {
  const lines = options.lines || 20;
  const logFile = path.join(BASE_DIR, 'daemon.log');

  if (!fs.existsSync(logFile)) {
    log('info', 'No log file found. The daemon may not have run yet.');
    console.log(`\n${colors.blue}Log file location:${colors.reset} ${logFile}`);
    return true;
  }

  try {
    const content = fs.readFileSync(logFile, 'utf8');
    const allLines = content.split('\n').filter(line => line.trim());

    if (allLines.length === 0) {
      log('info', 'Log file is empty');
      return true;
    }

    const displayLines = allLines.slice(-lines);

    console.log(`${colors.cyan}Daemon Logs${colors.reset} (last ${displayLines.length} of ${allLines.length} lines):`);
    console.log(`${colors.blue}Log file:${colors.reset} ${logFile}\n`);

    displayLines.forEach(line => {
      // Colorize log levels
      let coloredLine = line
        .replace(/\[ERROR\]/g, `${colors.red}[ERROR]${colors.reset}`)
        .replace(/\[WARNING\]/g, `${colors.yellow}[WARNING]${colors.reset}`)
        .replace(/\[INFO\]/g, `${colors.cyan}[INFO]${colors.reset}`)
        .replace(/\[SUCCESS\]/g, `${colors.green}[SUCCESS]${colors.reset}`)
        .replace(/\[DEBUG\]/g, `${colors.magenta}[DEBUG]${colors.reset}`);
      console.log(coloredLine);
    });

    return true;
  } catch (err) {
    log('error', `Failed to read log file: ${err.message}`);
    return false;
  }
}

/**
 * Test notification system
 * @param {Object} options - Notification options
 * @param {boolean} [options.preferMessageBox=false] - Use MessageBox instead of toast on Windows
 */
async function testNotification(options = {}) {
  if (!NotificationManager) {
    log('error', 'notification-manager module not available');
    return false;
  }

  try {
    // Read preferMessageBox from config if not explicitly passed
    let preferMessageBox = options.preferMessageBox || false;
    if (!options.preferMessageBox && configManager) {
      try {
        const config = configManager.getConfig();
        if (config.notifications && config.notifications.preferMessageBox) {
          preferMessageBox = true;
        }
      } catch (e) {
        log('debug', `Failed to read notification config, using defaults: ${e.message}`);
      }
    }

    const notifier = new NotificationManager();
    notifier.init({
      enabled: true,
      sound: true,
      useFallback: true,
      preferMessageBox
    });

    log('info', 'Sending test notification...');
    const result = await notifier.notify(
      'Auto-Resume Test',
      'This is a test notification from Claude Code Auto-Resume daemon.'
    );

    if (result) {
      log('success', 'Test notification sent successfully');
    } else {
      log('warning', 'Notification may not have been delivered (check if notifications are enabled in system settings)');
    }
    return result;
  } catch (err) {
    log('error', `Failed to send notification: ${err.message}`);
    return false;
  }
}


/**
 * Open GUI dashboard
 */
async function openGui() {
  // If dashboard integration is available, use it
  if (DashboardIntegration) {
    // Create dashboard if it doesn't exist
    if (!dashboard) {
      const dashboardConfig = {
        get: (key) => {
          const defaults = {
            'gui.enabled': true,
            'gui.port': 3737,
            'websocket.enabled': true,
            'websocket.port': 3847,
            'api.enabled': true,
            'api.port': 3848
          };
          return defaults[key];
        },
        getConfig: () => ({
          gui: { enabled: true, port: 3737 },
          websocket: { enabled: true, port: 3847 },
          api: { enabled: true, port: 3848 }
        })
      };

      dashboard = new DashboardIntegration({
        configManager: dashboardConfig,
        logger: {
          debug: (msg) => log('debug', msg),
          info: (msg) => log('info', msg),
          warn: (msg) => log('warning', msg),
          error: (msg) => log('error', msg)
        }
      });
    }

    try {
      await dashboard.openGui();
      log('success', 'GUI dashboard opened at http://localhost:3737');
      return true;
    } catch (error) {
      log('error', `Failed to open GUI via dashboard: ${error.message}`);
      // Fall through to legacy file-based approach
    }
  }

  // Open HTTP URL instead of file (server should be running via daemon)
  const guiUrl = 'http://localhost:3737';
  const platform = os.platform();

  log('info', `Opening GUI dashboard: ${guiUrl}`);

  const { execFile: guiExecFile } = require('child_process');
  let binary, args;
  if (platform === 'win32') {
    binary = 'cmd';
    args = ['/c', 'start', '""', guiUrl];
  } else if (platform === 'darwin') {
    binary = 'open';
    args = [guiUrl];
  } else {
    binary = 'xdg-open';
    args = [guiUrl];
  }

  guiExecFile(binary, args, (error) => {
    if (error) {
      log('error', `Failed to open GUI: ${error.message}`);
      log('info', `You can manually open: ${guiUrl}`);
      // Fallback info for local file
      const guiPath = path.join(__dirname, 'gui', 'index.html');
      if (fs.existsSync(guiPath)) {
        log('info', `Or open local file: ${guiPath}`);
      }
    } else {
      log('success', 'GUI dashboard opened in default browser');
    }
  });

  return true;
}

/**
 * Show help
 */
/**
 * Run a full-chain health check of the auto-resume system.
 * Validates hook registration, daemon liveness, heartbeat freshness,
 * directory writeability, HMAC availability, delivery tier, and modules.
 */
function runHealthCheck() {
  var PASS = colors.green + '[PASS]' + colors.reset;
  var FAIL = colors.red + '[FAIL]' + colors.reset;
  var INFO = colors.cyan + '[INFO]' + colors.reset;
  var WARN = colors.yellow + '[WARN]' + colors.reset;

  console.log('');
  console.log(colors.cyan + 'Auto-Resume Health Check' + colors.reset);
  console.log('--------------------------------------------------');

  // 1. Hook registered in settings.json
  try {
    var settingsPath = path.join(HOME_DIR, '.claude', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      var settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      var stopHooks = (settings.hooks && settings.hooks.Stop) ? settings.hooks.Stop : [];
      var hookList = Array.isArray(stopHooks) ? stopHooks : [stopHooks];
      var registered = hookList.some(function(h) {
        if (typeof h === 'string') return h.includes('rate-limit-hook');
        if (h.command) return String(h.command).includes('rate-limit-hook');
        // Nested format: { matcher: "...", hooks: [{type: "command", command: "..."}] }
        if (Array.isArray(h.hooks)) {
          return h.hooks.some(function(inner) {
            return inner && inner.command && String(inner.command).includes('rate-limit-hook');
          });
        }
        return false;
      });
      if (registered) {
        console.log(PASS + ' Stop hook registered in settings.json');
      } else {
        console.log(FAIL + ' Stop hook NOT found in settings.json hooks.Stop');
      }
    } else {
      console.log(FAIL + ' settings.json not found at ' + settingsPath);
    }
  } catch (e) {
    console.log(FAIL + ' Could not read settings.json: ' + e.message);
  }

  // 2. Daemon PID alive
  var pid = readPidFile();
  if (pid && isProcessRunning(pid)) {
    console.log(PASS + ' Daemon running (PID: ' + pid + ')');
  } else if (pid) {
    console.log(FAIL + ' PID file exists (PID: ' + pid + ') but process is not running');
  } else {
    console.log(FAIL + ' Daemon not running (no PID file)');
  }

  // 3. Heartbeat fresh (< 60 seconds)
  try {
    if (fs.existsSync(HEARTBEAT_FILE)) {
      var hbStats = fs.statSync(HEARTBEAT_FILE);
      var ageMs = Date.now() - hbStats.mtimeMs;
      if (ageMs < 60000) {
        console.log(PASS + ' Heartbeat fresh (' + Math.round(ageMs / 1000) + 's ago)');
      } else {
        var ageSec = Math.round(ageMs / 1000);
        var label = ageSec > 60 ? (Math.round(ageSec / 60) + 'm ago') : (ageSec + 's ago');
        console.log(FAIL + ' Heartbeat stale (last: ' + label + ')');
      }
    } else {
      console.log(WARN + ' Heartbeat file not found (daemon may not be running)');
    }
  } catch (e2) {
    console.log(FAIL + ' Could not check heartbeat: ' + e2.message);
  }

  // 4. Status directory writable
  try {
    fs.accessSync(BASE_DIR, fs.constants.W_OK);
    console.log(PASS + ' Status directory writable');
  } catch (e3) {
    console.log(FAIL + ' Status directory NOT writable: ' + BASE_DIR);
  }

  // 5. HMAC available
  if (hmacIntegrity) {
    console.log(PASS + ' HMAC verification available');
  } else {
    console.log(WARN + ' HMAC verification not available (optional)');
  }

  // 6. Delivery tier
  if (os.platform() === 'win32') {
    console.log(INFO + ' Delivery tier: windows (WezTerm CLI / PowerShell window targeting)');
  } else {
    var healthSync = require('child_process').execSync;
    var tier = 'xdotool (fallback)';
    try {
      healthSync('tmux -V', { stdio: 'pipe', timeout: 2000 });
      tier = 'tmux';
    } catch (e4) {
      try {
        healthSync('pgrep -f claude', { stdio: 'pipe', timeout: 2000 });
        tier = 'pty';
      } catch (e5) { /* fallback */ }
    }
    console.log(INFO + ' Delivery tier: ' + tier);
  }

  // 7. Modules loaded
  var moduleStatus = [];
  if (configManager) moduleStatus.push('config');
  if (AnalyticsCollector) moduleStatus.push('analytics');
  if (NotificationManager) moduleStatus.push('notifications');
  if (DashboardIntegration) moduleStatus.push('dashboard');
  if (hmacIntegrity) moduleStatus.push('hmac');
  if (moduleStatus.length > 0) {
    console.log(PASS + ' Modules: ' + moduleStatus.join(', '));
  } else {
    console.log(WARN + ' No optional modules loaded');
  }

  console.log('--------------------------------------------------');
  console.log('');
}

function showHelp() {
  showBanner();
  console.log(`
USAGE:
    node auto-resume-daemon.js <command>

COMMANDS:
    start       Start the daemon (foreground)
    monitor     Alias for start (used by systemd)
    stop        Stop the running daemon
    status      Check daemon status
    restart     Restart the daemon
    --reset     Clear stale rate limit status and recheck
    --dry-run   Dry-run mode: detect rate limits but do NOT send keystrokes
    --test <s>  Test mode: countdown for <s> seconds then send keystrokes
    health      Run full-chain health check (hook, daemon, heartbeat, modules)
    help        Show this help message

MODULE COMMANDS:
    config              Show current configuration
    config set <k> <v>  Set configuration value (e.g., config set checkInterval 10000)
    analytics           Show analytics and statistics
    notify              Send a test notification
    gui                 Open the GUI dashboard in browser

DAEMON BEHAVIOR:
    1. Watches: ${STATUS_FILE}
    2. When rate limit detected (status.detected = true):
       - Parses reset_time from status file
       - Shows countdown timer in console
       - When reset time arrives:
         - Finds all Claude Code terminal windows
         - Sends Escape + Ctrl+U + "continue" + Enter
         - Clears the status file
    3. Logs all activity to: ${LOG_FILE}

STATUS FILE FORMAT:
    {
      "detected": true,
      "reset_time": "2026-01-21T20:00:00.000Z",
      "message": "You've hit your limit · resets 8pm (Asia/Dhaka)",
      "timezone": "Asia/Dhaka"
    }

CROSS-PLATFORM SUPPORT:
    Windows: Uses PowerShell to find and control Claude windows
    Linux:   Uses xdotool (requires installation)
    macOS:   Uses osascript to control Terminal/iTerm

EXAMPLES:
    # Start daemon
    node auto-resume-daemon.js start

    # Check if running
    node auto-resume-daemon.js status

    # Stop daemon
    node auto-resume-daemon.js stop

    # Restart daemon
    node auto-resume-daemon.js restart

    # Test with 10 second countdown
    node auto-resume-daemon.js --test 10

    # Reset stale rate limit status
    node auto-resume-daemon.js --reset

FILES:
    Status:  ${STATUS_FILE}
    PID:     ${PID_FILE}
    Log:     ${LOG_FILE}

`);
}

/**
 * Main entry point
 */
function main() {
  const args = process.argv.slice(2);
  const command = args[0] || 'help';

  switch (command) {
    case 'start':
    case 'monitor':
    case '--monitor':
      startDaemon();
      break;

    case 'stop':
      stopDaemon();
      process.exit(0);
      break;

    case 'status':
      getDaemonStatus();
      process.exit(0);
      break;

    case 'restart':
      log('info', 'Restarting daemon...');
      stopDaemon();
      setTimeout(() => {
        startDaemon();
      }, 1000);
      break;

    case 'help':
    case '--help':
    case '-h':
      showHelp();
      process.exit(0);
      break;

    case '--test':
    case '-t':
    case 'test':
      const testSeconds = parseInt(args[1], 10) || 30;
      runTest(testSeconds).then(() => {
        process.exit(0);
      });
      break;

    case '--dry-run':
    case 'dry-run':
      isDryRun = true;
      log('warning', '[DRY RUN] Running in dry-run mode — no keystrokes will be sent');
      startDaemon();
      break;

    case '--reset':
    case '-r':
    case 'reset':
      resetStatus();
      process.exit(0);
      break;

    case '--config':
    case 'config':
      if (args[1] === 'set') {
        setConfigValue(args[2], args[3]);
      } else {
        showConfig();
      }
      process.exit(0);
      break;

    case '--analytics':
    case 'analytics':
      showAnalytics();
      process.exit(0);
      break;

    case '--logs':
    case 'logs':
      // Parse --lines option
      const linesIndex = args.indexOf('--lines');
      const logLines = linesIndex !== -1 ? parseInt(args[linesIndex + 1], 10) || 20 : 20;
      showLogs({ lines: logLines });
      process.exit(0);
      break;

    case '--notify-test':
    case '--notify':
    case 'notify':
      // Check for --prefer-messagebox or -m flag
      const preferMessageBox = args.includes('--prefer-messagebox') || args.includes('-m');
      testNotification({ preferMessageBox }).then(() => {
        process.exit(0);
      });
      break;

    case '--gui':
    case 'gui':
      openGui().then(() => {
        // Give a moment for the browser to launch before exiting
        setTimeout(() => process.exit(0), 500);
      }).catch((err) => {
        log('error', `Failed to open GUI: ${err.message}`);
        process.exit(1);
      });
      break;

    case 'health':
    case '--health':
      runHealthCheck();
      process.exit(0);
      break;

    case 'dry-run':
    case '--dry-run':
      isDryRun = true;
      log('warning', '[DRY RUN] Running in dry-run mode — no keystrokes will be sent');
      startDaemon();
      break;

    default:
      log('error', `Unknown command: ${command}`);
      log('info', 'Run "node auto-resume-daemon.js help" for usage');
      process.exit(1);
  }
}

/**
 * Check if a reset time is stale (too far in the past to act on).
 * Used by transcript poll and status watcher to reject old rate limit detections.
 * @param {string|null|undefined} resetTimeISO - ISO 8601 timestamp of the reset time
 * @param {number} thresholdMs - Maximum age in milliseconds (default: 2 hours)
 * @returns {boolean} true if the reset time is stale and should be ignored
 */
function isResetTimeStale(resetTimeISO, thresholdMs) {
  if (!resetTimeISO) return true;
  const resetTime = new Date(resetTimeISO);
  if (isNaN(resetTime.getTime())) return true;
  return resetTime.getTime() <= Date.now() - thresholdMs;
}

// Run main if called directly, allow importing for tests
if (require.main === module) {
  main();
}

/**
 * Returns true if status should be cleared before verification (immediately after send).
 * Exported for testing.
 */
function shouldClearBeforeVerification() {
  return true;
}

function isResumeInProgress() {
  return _isResumeInProgress;
}

function setResumeInProgress(val) {
  _isResumeInProgress = !!val;
}

/** Test hook: clear the poller's in-memory per-file offset map. */
function _resetPollState() {
  _pollFileSizes = {};
}

module.exports = {
  main, isResetTimeStale, shouldClearBeforeVerification, isResumeInProgress, setResumeInProgress,
  decideTranscriptPollWrite, writeStatusAtomic, decideHookWatchdogWarning,
  runTranscriptPollPass, collectRecentTranscripts, scanTranscriptOffsetAware,
  isAlreadyHandled, readLastHandledReset, writeLastHandledReset, recordHandledResetFromStatus,
  clearStatus, resetStatus, _resetPollState,
};
