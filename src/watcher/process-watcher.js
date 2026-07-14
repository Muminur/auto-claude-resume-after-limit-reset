/**
 * Process Watcher — monitors Claude Code transcript files for rate limit messages.
 *
 * Watches ~/.claude/projects/\*\/\*.jsonl files for changes and scans new entries
 * for rate limit / extra usage messages. When detected, writes status.json
 * so the daemon can start the countdown timer.
 *
 * This is a fallback for when the Stop hook doesn't fire (which happens
 * with "You're out of extra usage" messages).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME_DIR = os.homedir();
const CLAUDE_PROJECTS_DIR = path.join(HOME_DIR, '.claude', 'projects');
const STATUS_DIR = path.join(HOME_DIR, '.claude', 'auto-resume');
const STATUS_FILE = path.join(STATUS_DIR, 'status.json');

// Same patterns as the hook
const RATE_LIMIT_PATTERNS = [
  /You['‘’]ve hit your (?:usage |monthly spend |session |weekly )?limit/i,
  /You’re out of extra usage/i,
  /out of extra usage/i,
  /out of.*usage.*resets/i,
  /You['‘’]ve hit your org[‘’]s monthly usage limit/i,
  /monthly spend limit/i,
  /exceeded your current quota/i,
  /Rate limit exceeded/i,
  /"type"\s*:\s*"rate_limit_error"/,
  /try again in\s+(\d+)\s*(minutes?|hours?|seconds?)/i,
  /resets\s+(\d+)(?::(\d+))?(am|pm)\s*\(([^)]+)\)/i,
  /too many requests/i,
  /usage limit/i,
];

const FALSE_POSITIVE_PATTERNS = [
  /remove.*rate.*limit/i,
  /rate.*limit.*hook/i,
  /rate.*limit.*detection/i,
  /false.*alarm/i,
  /stale.*rate/i,
  /fix.*rate.*limit/i,
  /fix.*auto.*resume/i,
  /rate_limit_hook/i,
  /RATE_LIMIT_PATTERNS/,
  /isRealRateLimit/,
  /make sure.*plugin.*detect/i,
  /plugin.*missed/i,
  /process.watcher/i,
];

// Shared with the Stop hook: its parseResetTime applies the named IANA
// timezone offset so reset times are UTC-correct regardless of local TZ.
const { parseResetTime } = require('../../hooks/rate-limit-hook.js');

// Server-side 429s ("not your usage limit") are transient API throttles,
// not usage limits — there is no reset to wait for.
const SERVER_SIDE_LIMIT_PATTERN = /not your usage limit/i;

// API error shape that may appear inside tool_result content. The only
// pattern allowed to match tool_result strings — prose patterns never run
// on them, so file dumps containing rate-limit fixture text stay inert.
const RATE_LIMIT_ERROR_SHAPE = /"type"\s*:\s*"rate_limit_error"/;

function isRealRateLimit(text) {
  if (!text || typeof text !== 'string') return false;
  if (FALSE_POSITIVE_PATTERNS.some(p => p.test(text))) return false;
  return RATE_LIMIT_PATTERNS.some(p => p.test(text));
}

// An active detection is overwritten only when the new reset time drifts
// from the existing one by more than this — small clock/parse jitter is
// treated as the same event and skipped.
const ACTIVE_UPDATE_THRESHOLD_MS = 60000;

/**
 * Shared decision rule for both the watcher's writeStatus and the daemon's
 * transcript poller: given an already-active detection, should a freshly
 * detected rate-limit event overwrite it?
 *
 * Replace iff the reset times differ by more than 60s. A missing or invalid
 * existing reset is treated as replaceable (a poisoned/garbage entry must not
 * latch forever). A missing or invalid new reset is kept out defensively —
 * there is nothing better to write.
 *
 * @param {string} existingResetISO - reset_time from the active status
 * @param {string} newResetISO - reset_time from the fresh detection
 * @returns {boolean} true to overwrite, false to skip
 */
function shouldReplaceActiveDetection(existingResetISO, newResetISO) {
  const existing = existingResetISO ? new Date(existingResetISO).getTime() : NaN;
  if (Number.isNaN(existing)) return true; // no valid existing reset — replace
  const next = newResetISO ? new Date(newResetISO).getTime() : NaN;
  if (Number.isNaN(next)) return false;    // no valid new reset — keep existing
  return Math.abs(next - existing) > ACTIVE_UPDATE_THRESHOLD_MS;
}

/**
 * Classify a transcript entry as a rate-limit event.
 *
 * Metadata gate first (highest confidence): the CLI marks genuine limit
 * events with `type:"assistant"`, `error:"rate_limit"`, `isApiErrorMessage`
 * and `apiErrorStatus:429`. Prose cannot fake these fields, so the
 * FALSE_POSITIVE blocklist does not apply on this path.
 *
 * The prose path is field-scoped: only known message/error fields are
 * pattern-matched — never the stringified whole entry, so transcript bytes
 * like paths or tool_result file dumps can no longer trigger detection.
 *
 * @param {object} entry - Parsed JSONL transcript entry
 * @returns {{message: string, via: 'metadata'|'prose'} | null}
 */
function classifyEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;

  // 1. Metadata gate
  if (entry.type === 'assistant' && entry.error === 'rate_limit' &&
      entry.isApiErrorMessage && entry.apiErrorStatus === 429) {
    let text = '';
    const content = entry.message && entry.message.content;
    if (Array.isArray(content) && content[0] && typeof content[0].text === 'string') {
      text = content[0].text;
    }
    if (SERVER_SIDE_LIMIT_PATTERN.test(text)) return null;
    return { message: text.substring(0, 500), via: 'metadata' };
  }

  // 2. Kept pure-tool_result user entries (isUserOriginatedEntry skips the
  // rest): only the API error shape may match their tool_result content.
  if (entry.type === 'user' && entry.message && entry.message.role === 'user' &&
      Array.isArray(entry.message.content)) {
    for (const part of entry.message.content) {
      if (!part || part.type !== 'tool_result') continue;
      const texts = [];
      if (typeof part.content === 'string') texts.push(part.content);
      if (Array.isArray(part.content)) {
        for (const c of part.content) {
          if (typeof c === 'string') texts.push(c);
          else if (c && typeof c.text === 'string') texts.push(c.text);
        }
      }
      for (const t of texts) {
        if (RATE_LIMIT_ERROR_SHAPE.test(t)) {
          // A Read-tool file dump (cat -n format: "<n>\t…" lines) that merely
          // quotes the error shape from source is not a live event. Numbered
          // lines mark a dump; skip it and keep scanning — a genuine API error
          // payload has no numbered lines and still detects.
          if ((t.match(/^\s*\d+\t/gm) || []).length >= 2) continue;
          return { message: t.substring(0, 500), via: 'prose' };
        }
      }
    }
    return null;
  }

  // 3. Prose path: field-scoped candidates, same fields the Stop hook scans.
  const candidates = [
    entry.error,
    entry.errorMessage,
    typeof entry.error_data === 'object' && entry.error_data !== null
      ? JSON.stringify(entry.error_data) : null,
  ];
  // Top-level message/data on non-user entries: the watcher is the safety
  // net for limit shapes the Stop hook misses (e.g. "out of extra usage"
  // events without API error metadata). User-typed entries stay excluded.
  if (entry.type !== 'user') {
    if (typeof entry.message === 'string') candidates.push(entry.message);
    if (typeof entry.data === 'string') candidates.push(entry.data);
    else if (typeof entry.data === 'object' && entry.data !== null) {
      candidates.push(JSON.stringify(entry.data));
    }
  }
  if (entry.type === 'system' || entry.type === 'error') {
    candidates.push(entry.content, entry.text);
  }
  if (entry.message && typeof entry.message === 'object') {
    const { role, content } = entry.message;
    if (role === 'system') {
      if (typeof content === 'string') candidates.push(content);
      if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part === 'string') candidates.push(part);
          else if (part && typeof part.text === 'string') candidates.push(part.text);
        }
      }
    }
    // Keyed on entry.type, not only message.role — real limit entries can
    // omit the role (attested shape in tests/rate-limit-hook.test.js).
    if (entry.type === 'assistant' || role === 'assistant') {
      if (typeof content === 'string') candidates.push(content);
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part && typeof part.text === 'string') candidates.push(part.text);
        }
      }
    }
  }

  for (const c of candidates) {
    if (typeof c !== 'string') continue;
    if (isRealRateLimit(c)) return { message: c.substring(0, 500), via: 'prose' };
  }
  return null;
}

// Entry shapes that record user-typed text or our own hook output.
// Matching rate-limit patterns inside these is a false positive — the user
// pasted/typed the words, or the daemon already emitted them itself.
function isUserOriginatedEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;

  // Meta entry written by the CLI when the user submits a prompt.
  if (entry.type === 'last-prompt') return true;

  // Our own Stop-hook output, recorded back into the transcript.
  // Re-detecting it on the next file change would loop forever.
  if (entry.attachment && entry.attachment.type === 'hook_system_message') return true;

  // User-role messages: tool_result content can carry real API rate_limit_error
  // payloads, but plain text is what the user typed. Skip when there is any
  // non-tool_result content; keep when it's purely tool_results.
  if (entry.type === 'user' && entry.message && entry.message.role === 'user') {
    const content = entry.message.content;
    if (typeof content === 'string') return true;
    if (Array.isArray(content)) {
      return content.some(c => c && typeof c === 'object' && c.type !== 'tool_result');
    }
  }

  return false;
}

/**
 * Scan a JSONL file for rate limit messages.
 *
 * If `startOffset` is provided and less than the file size, reads only the bytes
 * appended since that offset (used by the watcher to scan only new content).
 * Otherwise reads the last `tailBytes` bytes (used on initial scan / by tests).
 *
 * @param {string} filePath - Path to the JSONL file
 * @param {number} tailBytes - Number of bytes to read from the end (default 16KB)
 * @param {number|null} startOffset - Byte offset to start reading from
 * @returns {{ message: string, detected_via: string, reset_time: string, timezone: string } | null}
 */
function scanFileTail(filePath, tailBytes = 16384, startOffset = null) {
  let content;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return null;

    let readStart;
    let readSize;
    if (typeof startOffset === 'number' && startOffset >= 0 && startOffset < stat.size) {
      readStart = startOffset;
      readSize = stat.size - startOffset;
    } else {
      readSize = Math.min(stat.size, tailBytes);
      readStart = stat.size - readSize;
    }

    const buffer = Buffer.alloc(readSize);
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buffer, 0, readSize, readStart);
    fs.closeSync(fd);
    content = buffer.toString('utf8');
  } catch {
    return null;
  }

  // Split into lines and parse each as JSON
  const lines = content.split('\n').filter(l => l.trim());

  // Check lines in reverse (newest first)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];

    // Quick string check before JSON parse (performance optimization)
    const lowerLine = line.toLowerCase();
    if (!lowerLine.includes('usage') && !lowerLine.includes('limit') &&
        !lowerLine.includes('resets') && !lowerLine.includes('quota') &&
        !lowerLine.includes('too many')) {
      continue;
    }

    // Parse as JSON FIRST so we can filter by entry type before pattern matching.
    // Skipping the raw-line shortcut prevents user-typed prompts and our own
    // hook_system_message attachments from being misread as live rate limits.
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (isUserOriginatedEntry(entry)) continue;

    // Metadata-first, field-scoped classification — never the whole entry.
    const classified = classifyEntry(entry);
    if (classified) {
      // Anchor the reset on the event's own timestamp (genuine metadata events
      // carry a top-level ISO `timestamp`) so a catch-up scan of an already-
      // passed reset stays same-day instead of rolling a day forward. No
      // timestamp => parseResetTime falls back to now (current behavior).
      return {
        message: classified.message,
        detected_via: classified.via,
        ...parseResetTime(classified.message, entry.timestamp),
      };
    }
  }

  return null;
}

/**
 * Write status.json for the daemon to pick up.
 */
function writeStatus(rateLimitInfo, logFn) {
  try {
    fs.mkdirSync(STATUS_DIR, { recursive: true });
  } catch {}

  // An active detection is no longer latched forever: a genuine event with a
  // materially different reset time (>60s) overwrites it, so a bogus reset can
  // self-heal. Reset times within 60s are treated as the same event and skipped.
  if (fs.existsSync(STATUS_FILE)) {
    try {
      const existing = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
      if (existing.detected) {
        if (!shouldReplaceActiveDetection(existing.reset_time, rateLimitInfo.reset_time)) {
          if (logFn) logFn('debug', 'Process watcher: status.json already exists with active detection — skipping');
          return false;
        }
        if (logFn) logFn('info', `Process watcher: updating active detection: reset ${existing.reset_time} → ${rateLimitInfo.reset_time}`);
      }
    } catch {}
  }

  const status = {
    detected: true,
    sessions: [],
    reset_time: rateLimitInfo.reset_time,
    timezone: rateLimitInfo.timezone,
    last_detected: new Date().toISOString(),
    message: rateLimitInfo.message,
    detected_by: 'process_watcher',
  };
  if (rateLimitInfo.detected_via) status.detected_via = rateLimitInfo.detected_via;

  // Atomic write: tmp file + rename
  const tmpFile = STATUS_FILE + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(status, null, 2), 'utf8');
  fs.renameSync(tmpFile, STATUS_FILE);
  if (logFn) logFn('success', `Process watcher: Rate limit detected! Reset: ${rateLimitInfo.reset_time}`);
  return true;
}

class ProcessWatcher {
  /**
   * @param {object} options
   * @param {Function} [options.logFn] - Logging function(level, message)
   * @param {number} [options.debounceMs=2000] - Debounce interval for file changes
   * @param {number} [options.tailBytes=16384] - Bytes to read from file tail
   */
  constructor(options = {}) {
    this._logFn = options.logFn || null;
    this._debounceMs = options.debounceMs || 2000;
    this._tailBytes = options.tailBytes || 16384;
    this._watchers = [];
    this._debounceTimers = {};
    this._pendingRescan = {};  // Files changed during an open debounce window
    this._fileSizes = {};  // Track file sizes to detect appends
    this._running = false;
    this._maxWatchers = 50;
    this._cleanupInterval = null;
  }

  _log(level, msg) {
    if (this._logFn) this._logFn(level, msg);
  }

  /**
   * Start watching all Claude Code project directories.
   */
  start() {
    if (this._running) return;
    this._running = true;

    if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) {
      this._log('warning', `Process watcher: projects dir not found: ${CLAUDE_PROJECTS_DIR}`);
      return;
    }

    // Watch each project subdirectory
    try {
      const projects = fs.readdirSync(CLAUDE_PROJECTS_DIR);
      for (const project of projects) {
        const projectDir = path.join(CLAUDE_PROJECTS_DIR, project);
        try {
          const stat = fs.statSync(projectDir);
          if (!stat.isDirectory()) continue;
        } catch {
          continue;
        }
        this._watchDir(projectDir);
      }
    } catch (err) {
      this._log('error', `Process watcher: failed to read projects dir: ${err.message}`);
    }

    // Also watch the projects dir itself for new project directories
    try {
      const rootWatcher = fs.watch(CLAUDE_PROJECTS_DIR, (eventType, filename) => {
        if (eventType === 'rename' && filename) {
          const newDir = path.join(CLAUDE_PROJECTS_DIR, filename);
          try {
            const realNewDir = fs.realpathSync(newDir);
            if (!realNewDir.startsWith(CLAUDE_PROJECTS_DIR + path.sep)) return;
            if (fs.statSync(newDir).isDirectory()) {
              this._watchDir(newDir);
            }
          } catch {}
        }
      });
      this._watchers.push(rootWatcher);
    } catch {}

    // Periodically prune stale entries from _debounceTimers and _fileSizes
    this._cleanupInterval = setInterval(() => {
      if (!this._running) return;
      for (const filePath of Object.keys(this._fileSizes)) {
        if (!fs.existsSync(filePath)) {
          delete this._fileSizes[filePath];
        }
      }
      for (const filePath of Object.keys(this._debounceTimers)) {
        if (!fs.existsSync(filePath)) {
          clearTimeout(this._debounceTimers[filePath]);
          delete this._debounceTimers[filePath];
        }
      }
      for (const filePath of Object.keys(this._pendingRescan)) {
        if (!fs.existsSync(filePath)) {
          delete this._pendingRescan[filePath];
        }
      }
    }, 60000);

    this._log('info', `Process watcher: monitoring ${this._watchers.length - 1} project directories`);
  }

  _watchDir(dirPath) {
    // Pre-populate sizes for existing .jsonl files so historical content is
    // not re-scanned on startup or first-change. Without this, the watcher
    // re-detects old rate-limit messages every time the daemon restarts.
    try {
      for (const entry of fs.readdirSync(dirPath)) {
        if (!entry.endsWith('.jsonl')) continue;
        const filePath = path.join(dirPath, entry);
        try {
          const realFilePath = fs.realpathSync(filePath);
          if (!realFilePath.startsWith(CLAUDE_PROJECTS_DIR + path.sep)) continue;
          this._fileSizes[filePath] = fs.statSync(filePath).size;
        } catch {}
      }
    } catch {}

    try {
      // Cap total watchers: if at the limit, evict the oldest per-dir watcher
      // (keep the root watcher, which is always last in the array)
      if (this._watchers.length >= this._maxWatchers) {
        const oldest = this._watchers.shift();
        try { oldest.close(); } catch {}
      }

      const watcher = fs.watch(dirPath, (eventType, filename) => {
        if (!filename || !filename.endsWith('.jsonl')) return;

        const filePath = path.join(dirPath, filename);
        try {
          const realFilePath = fs.realpathSync(filePath);
          if (!realFilePath.startsWith(CLAUDE_PROJECTS_DIR + path.sep)) return;
        } catch {
          return;
        }

        this._handleChange(filePath);
      });
      this._watchers.push(watcher);
    } catch (err) {
      this._log('debug', `Process watcher: cannot watch ${dirPath}: ${err.message}`);
    }
  }

  /**
   * Dispatch a validated .jsonl change through the trailing-edge debounce.
   * Leading edge scans immediately; a change arriving while the window is open
   * flags a rescan (instead of being dropped) so the LAST writes before a
   * stall — where rate-limit bursts land — are never left unscanned.
   */
  _handleChange(filePath) {
    if (this._debounceTimers[filePath]) {
      this._pendingRescan[filePath] = true;
      return;
    }
    this._armDebounce(filePath);
    this._scanChanged(filePath);
  }

  /**
   * Arm the per-file debounce timer. On expiry, if a change came in during the
   * window, re-arm and rescan the newly appended bytes. Scan rate stays capped
   * at one per debounceMs per file.
   */
  _armDebounce(filePath) {
    this._debounceTimers[filePath] = setTimeout(() => {
      delete this._debounceTimers[filePath];
      if (this._pendingRescan[filePath]) {
        delete this._pendingRescan[filePath];
        if (this._running) {
          this._armDebounce(filePath);
          this._scanChanged(filePath);
        }
      }
    }, this._debounceMs);
  }

  /**
   * Scan the bytes appended to a changed file since it was last seen, and
   * write status.json if a rate-limit event is found. First sight of a file
   * only records its size — historical content is not re-scanned.
   */
  _scanChanged(filePath) {
    // Only scan if file grew (new content appended), and only the new bytes.
    let lastSize;
    let currentSize;
    try {
      currentSize = fs.statSync(filePath).size;
      lastSize = this._fileSizes[filePath];
      if (typeof lastSize !== 'number') {
        // First time we see this file — record current size and skip
        // historical content. A real new rate-limit will arrive in a
        // later append and be picked up then.
        this._fileSizes[filePath] = currentSize;
        return;
      }
      if (currentSize <= lastSize) {
        this._fileSizes[filePath] = currentSize;
        return;
      }
      this._fileSizes[filePath] = currentSize;
    } catch {
      return;
    }

    // Scan only the bytes appended since the last check.
    const result = scanFileTail(filePath, this._tailBytes, lastSize);
    if (result) {
      this._log('warning', `Process watcher: rate limit found in ${path.basename(filePath)}`);
      writeStatus(result, this._logFn);
    }
  }

  /**
   * Stop all file watchers.
   */
  stop() {
    this._running = false;
    if (this._cleanupInterval) {
      clearInterval(this._cleanupInterval);
      this._cleanupInterval = null;
    }
    for (const watcher of this._watchers) {
      try { watcher.close(); } catch {}
    }
    this._watchers = [];
    for (const timer of Object.values(this._debounceTimers)) {
      clearTimeout(timer);
    }
    this._debounceTimers = {};
    this._pendingRescan = {};
    this._log('info', 'Process watcher: stopped');
  }
}

module.exports = { ProcessWatcher, scanFileTail, classifyEntry, isRealRateLimit, parseResetTime, writeStatus, isUserOriginatedEntry, shouldReplaceActiveDetection };
