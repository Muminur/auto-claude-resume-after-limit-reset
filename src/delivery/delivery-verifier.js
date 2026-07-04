/**
 * Delivery verifier — proof-of-arrival for resume injection.
 *
 * After the daemon injects a resume message into one or more running Claude Code
 * sessions, this module PROVES the message actually landed by watching the
 * sessions' JSONL transcripts for a new user turn that contains the resume text.
 *
 * Claude Code writes each session to:
 *   ~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl
 * where every line is a JSON object. A user turn looks like:
 *   {"type":"user","message":{"role":"user","content":"continue"},"timestamp":"..."}
 * `content` may instead be an array of blocks: [{"type":"text","text":"continue"}].
 * Many lines are non-message events (type "summary", "ai-title", "mode", ...) with
 * no `message` field at all.
 *
 * The verifier works by diffing against a baseline snapshot of file sizes: it only
 * reads the bytes appended AFTER injection, so pre-existing "continue" turns from
 * earlier in the conversation can never produce a false positive.
 *
 * Everything here is defensive: locked/unreadable/rotated/deleted files are skipped,
 * never thrown. Delivery verification must never crash the daemon.
 */

const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * List every *.jsonl transcript under projectsDir, scanning projectsDir itself and
 * one level of session-dir nesting (projects/<encoded-cwd>/<uuid>.jsonl). Returns an
 * array of joined paths. Never throws — a missing dir yields an empty array.
 *
 * Both snapshotTranscripts() and waitForLandedResumes() route through this single
 * function so the path keys they produce are byte-identical (snapshot.get(path) only
 * works if the strings match exactly).
 */
function listTranscriptFiles(projectsDir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(projectsDir, ent.name);
    try {
      if (ent.isDirectory()) {
        let sub;
        try {
          sub = fs.readdirSync(full, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const s of sub) {
          if (s.isFile() && s.name.endsWith('.jsonl')) {
            out.push(path.join(full, s.name));
          }
        }
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        out.push(full);
      }
    } catch {
      /* skip any entry we cannot classify */
    }
  }
  return out;
}

/**
 * Snapshot the current byte size of every recent transcript.
 *
 * @param {string} projectsDir  ~/.claude/projects
 * @param {number} [maxAgeDays] only include files whose mtime is within this window
 * @returns {Map<string, number>} absolute .jsonl path -> size in bytes
 *
 * Returns an empty Map if projectsDir does not exist. Never throws.
 */
function snapshotTranscripts(projectsDir, maxAgeDays = 14) {
  const map = new Map();
  const cutoff = Date.now() - maxAgeDays * DAY_MS;
  const files = listTranscriptFiles(projectsDir);
  for (const p of files) {
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs >= cutoff) {
        map.set(p, st.size);
      }
    } catch {
      /* file vanished or is locked between listing and stat — skip */
    }
  }
  return map;
}

/**
 * Read only the bytes appended to a file since `baseline`.
 * Returns the appended text, '' if nothing was appended, or null if the file could
 * not be read (locked, deleted, permission denied). A file smaller than the baseline
 * was rotated/truncated, so we read it whole.
 */
function readAppendedBytes(filePath, baseline) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    let start = baseline > 0 ? baseline : 0;
    if (start > size) start = 0; // file was rotated/truncated below the baseline
    const len = size - start;
    if (len <= 0) return '';
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8');
  } catch {
    return null; // unreadable/locked/deleted — caller skips
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Extract the text of a user turn, or null if the object is not a user turn.
 * Handles content as a plain string OR an array of blocks (joins every block's
 * `.text`). Non-user lines (assistant, summary, ai-title, ...) return null.
 */
function extractUserText(obj) {
  if (!obj || obj.type !== 'user' || !obj.message) return null;
  const content = obj.message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let text = '';
    for (const block of content) {
      if (block && typeof block.text === 'string') text += block.text;
    }
    return text;
  }
  return '';
}

/**
 * Does this parsed line represent our landed resume?
 * A user turn whose text contains resumeText (case-sensitive substring). The
 * timestamp is a soft guard: when present AND parseable it must be >= sentAt - 2000ms;
 * a missing or unparseable timestamp does NOT disqualify a text match.
 */
function lineIsLandedResume(obj, resumeText, sentAt) {
  const text = extractUserText(obj);
  if (text == null || !text.includes(resumeText)) return false;
  const ts = obj.timestamp;
  if (ts != null) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed) && parsed < sentAt - 2000) return false;
  }
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Scan every current transcript once, counting files whose newly appended bytes
 * contain a landed resume. Mutates `landedPaths` (a Set) and returns it.
 */
function scanForLanded({ projectsDir, snapshot, resumeText, sentAt, landedPaths }) {
  const files = listTranscriptFiles(projectsDir);
  for (const p of files) {
    if (landedPaths.has(p)) continue;
    const baseline = snapshot.get(p) || 0;
    const chunk = readAppendedBytes(p, baseline);
    if (!chunk) continue; // null (unreadable) or '' (no new bytes)
    const lines = chunk.split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue; // partial/corrupt line — skip
      }
      if (lineIsLandedResume(obj, resumeText, sentAt)) {
        landedPaths.add(p);
        break;
      }
    }
  }
  return landedPaths;
}

/**
 * Poll transcripts until at least `expected` sessions show a landed resume, or the
 * timeout elapses.
 *
 * @param {object}            opts
 * @param {string}            opts.projectsDir  ~/.claude/projects
 * @param {Map<string,number>} opts.snapshot    baseline sizes from snapshotTranscripts()
 * @param {string}            opts.resumeText   the nonce/text we injected
 * @param {number}            opts.sentAt       epoch ms when we injected
 * @param {number}            opts.expected     number of sessions we injected into
 * @param {number}            [opts.timeoutMs]  give up after this long
 * @param {number}            [opts.pollMs]     delay between scans
 * @returns {Promise<{landed:number, paths:string[]}>}
 *
 * Never throws. Resolves early the moment landed >= expected.
 */
async function waitForLandedResumes({
  projectsDir,
  snapshot,
  resumeText,
  sentAt,
  expected,
  timeoutMs = 25000,
  pollMs = 1500,
}) {
  const baseline = snapshot instanceof Map ? snapshot : new Map();
  const landedPaths = new Set();
  const deadline = Date.now() + timeoutMs;

  // Scan once immediately so an already-landed resume resolves without waiting.
  scanForLanded({ projectsDir, snapshot: baseline, resumeText, sentAt, landedPaths });

  while (landedPaths.size < expected && Date.now() < deadline) {
    await sleep(pollMs);
    scanForLanded({ projectsDir, snapshot: baseline, resumeText, sentAt, landedPaths });
  }

  return { landed: landedPaths.size, paths: [...landedPaths] };
}

module.exports = {
  snapshotTranscripts,
  waitForLandedResumes,
};
