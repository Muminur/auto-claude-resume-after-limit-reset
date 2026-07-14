/**
 * Tests for the process watcher module.
 * Run: npx jest tests/process-watcher.test.js
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// Redirect the home dir to a temp dir BEFORE requiring the module so
// writeStatus never touches the live ~/.claude/auto-resume state.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-test-home-'));
os.homedir = jest.fn().mockReturnValue(TEST_HOME);

const {
  scanFileTail,
  classifyEntry,
  isRealRateLimit,
  parseResetTime,
  writeStatus,
  ProcessWatcher,
  isUserOriginatedEntry,
  shouldReplaceActiveDetection,
} = require('../src/watcher/process-watcher');
const hookModule = require('../hooks/rate-limit-hook');

const STATUS_FILE = path.join(TEST_HOME, '.claude', 'auto-resume', 'status.json');

// --- Real-data fixtures (binding, 2026-07-13 shapes) ---

// Genuine limit event as written by the CLI.
const GENUINE_METADATA_ENTRY = {
  type: 'assistant',
  error: 'rate_limit',
  isApiErrorMessage: true,
  apiErrorStatus: 429,
  timestamp: '2026-07-13T17:08:46.000Z',
  sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  uuid: 'ffffffff-1111-2222-3333-444444444444',
  cwd: 'L:\\SomeProject',
  message: {
    role: 'assistant',
    model: 'synthetic',
    content: [{ type: 'text', text: "You've hit your session limit · resets 1am (Asia/Dhaka)" }],
  },
};

// Incident false positive: a tool_result dumping a test file whose fixture
// text contains rate-limit prose. Must never be detected.
const INCIDENT_TOOL_RESULT_ENTRY = {
  type: 'user',
  message: {
    role: 'user',
    content: [{
      type: 'tool_result',
      tool_use_id: 'x',
      content: "...file dump containing: You've hit your session limit · resets 4:20pm (Asia/Dhaka) ...",
    }],
  },
};

// Server-side 429 — not a usage limit, nothing to resume from.
const SERVER_SIDE_429_TEXT = 'API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited';

function tmpFile(content) {
  const p = path.join(os.tmpdir(), `pw-test-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(p, content);
  return p;
}

function cleanup(filePath) {
  try { fs.unlinkSync(filePath); } catch {}
}

afterAll(() => {
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
});

describe('isRealRateLimit', () => {
  test('detects extra usage message', () => {
    expect(isRealRateLimit("You're out of extra usage · resets 11pm (Asia/Dhaka)")).toBe(true);
  });
  test('detects hit limit', () => {
    expect(isRealRateLimit("You've hit your limit")).toBe(true);
  });
  test('detects org monthly usage limit', () => {
    expect(isRealRateLimit("You've hit your org's monthly usage limit")).toBe(true);
  });
  test('detects org monthly limit with curly quotes', () => {
    expect(isRealRateLimit('You’ve hit your org’s monthly usage limit')).toBe(true);
  });
  test('detects rate limit exceeded', () => {
    expect(isRealRateLimit('Rate limit exceeded')).toBe(true);
  });
  test('detects try again', () => {
    expect(isRealRateLimit('try again in 30 minutes')).toBe(true);
  });
  test('detects too many requests', () => {
    expect(isRealRateLimit('too many requests')).toBe(true);
  });
  test('ignores normal text', () => {
    expect(isRealRateLimit('Hello world')).toBe(false);
  });
  test('ignores false positive about fixing', () => {
    expect(isRealRateLimit('fix auto resume plugin')).toBe(false);
  });
  test('ignores code references', () => {
    expect(isRealRateLimit('RATE_LIMIT_PATTERNS')).toBe(false);
  });
  test('handles empty string', () => {
    expect(isRealRateLimit('')).toBe(false);
  });
  test('handles null', () => {
    expect(isRealRateLimit(null)).toBe(false);
  });
});

describe('parseResetTime (shared with rate-limit-hook)', () => {
  test('is the hook\'s TZ-corrected implementation, not a local copy', () => {
    expect(parseResetTime).toBe(hookModule.parseResetTime);
  });

  test('extracts timezone from reset message', () => {
    const rt = parseResetTime('resets 11pm (Asia/Dhaka)');
    expect(rt.timezone).toBe('Asia/Dhaka');
    expect(rt.reset_time).toContain('T');
  });

  test('parses try-again-in format', () => {
    const rt = parseResetTime('try again in 30 minutes');
    expect(rt.reset_time).toContain('T');
  });

  test('defaults to 1 hour from now', () => {
    const rt = parseResetTime('some message without time');
    expect(rt.reset_time).toContain('T');
  });

  test('TZ-corrects 4:20pm (Asia/Dhaka) to 10:20 UTC regardless of local timezone', () => {
    const rt = parseResetTime('resets 4:20pm (Asia/Dhaka)');
    const d = new Date(rt.reset_time);
    // Asia/Dhaka is UTC+6 (no DST): 4:20pm Dhaka === 10:20 UTC.
    expect(d.getUTCHours()).toBe(10);
    expect(d.getUTCMinutes()).toBe(20);
    expect(rt.timezone).toBe('Asia/Dhaka');
  });
});

describe('classifyEntry', () => {
  test('metadata gate: genuine 2026-07-13 event is detected via metadata', () => {
    const result = classifyEntry(GENUINE_METADATA_ENTRY);
    expect(result).not.toBeNull();
    expect(result.via).toBe('metadata');
    expect(result.message).toBe("You've hit your session limit · resets 1am (Asia/Dhaka)");
  });

  test('metadata gate: server-side 429 (not your usage limit) returns null', () => {
    const entry = {
      ...GENUINE_METADATA_ENTRY,
      message: { role: 'assistant', content: [{ type: 'text', text: SERVER_SIDE_429_TEXT }] },
    };
    expect(classifyEntry(entry)).toBeNull();
  });

  test('metadata gate: FALSE_POSITIVE_PATTERNS blocklist does not apply', () => {
    // Text mentioning the rate limit hook trips the prose blocklist, but
    // metadata cannot be faked by prose — the event must still be detected.
    const entry = {
      ...GENUINE_METADATA_ENTRY,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'rate limit hook mention · resets 2am (Asia/Dhaka)' }],
      },
    };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('metadata');
  });

  test('metadata gate: missing message content yields empty message, still metadata', () => {
    const entry = { type: 'assistant', error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429 };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('metadata');
    expect(result.message).toBe('');
  });

  test('incomplete metadata (wrong status) does not pass the gate', () => {
    const entry = { ...GENUINE_METADATA_ENTRY, apiErrorStatus: 500, error: 'server_error' };
    // Falls through to the prose path; assistant text still matches prose patterns.
    const result = classifyEntry(entry);
    expect(result === null || result.via === 'prose').toBe(true);
  });

  test('incident regression: tool_result file dump with fixture prose returns null', () => {
    expect(classifyEntry(INCIDENT_TOOL_RESULT_ENTRY)).toBeNull();
  });

  test('tool_result carrying real rate_limit_error JSON is detected', () => {
    const entry = {
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'x',
          content: '{"type":"rate_limit_error","message":"too many requests"}',
        }],
      },
    };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('non-candidate field (cwd path) matching prose patterns returns null', () => {
    // Pins the removal of whole-entry JSON.stringify matching.
    const entry = {
      type: 'assistant',
      cwd: '/home/user/projects/usage limit resets 4pm (Asia/Dhaka) demo',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] },
    };
    expect(classifyEntry(entry)).toBeNull();
  });

  test('system-typed entry with rate-limit text is detected via prose', () => {
    const entry = { type: 'system', message: "You're out of extra usage · resets 11pm (Asia/Dhaka)" };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('system-role message content parts are candidates', () => {
    const entry = {
      type: 'system',
      message: { role: 'system', content: [{ type: 'text', text: "You're out of extra usage · resets 3am (Asia/Dhaka)" }] },
    };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('assistant-role message text parts are candidates', () => {
    const entry = {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your limit · resets 9pm (Asia/Dhaka)" }] },
    };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('handles null and non-object entries', () => {
    expect(classifyEntry(null)).toBeNull();
    expect(classifyEntry('string')).toBeNull();
  });

  test('role-less assistant limit entry (hook-test attested shape) is detected via prose', () => {
    // Shape attested in tests/rate-limit-hook.test.js:167-177 — no error,
    // no apiErrorStatus, no message.role. The watcher is the documented
    // safety net for limit events the Stop hook misses.
    const entry = {
      type: 'assistant',
      isApiErrorMessage: true,
      message: {
        content: [{ type: 'text', text: "You've hit your usage limit · resets 9pm (Europe/London)" }],
      },
    };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
    expect(result.message).toBe("You've hit your usage limit · resets 9pm (Europe/London)");
  });

  test('assistant plain-string message.content is a prose candidate', () => {
    const entry = {
      type: 'assistant',
      message: { content: "You've hit your limit · resets 9pm (Europe/London)" },
    };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('non-user entry with top-level string message is detected', () => {
    const entry = { type: 'progress', message: "You're out of extra usage · resets 11pm (Asia/Dhaka)" };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('non-user entry data field is a prose candidate (string or object)', () => {
    const asString = classifyEntry({ type: 'progress', data: 'Rate limit exceeded — try again in 30 minutes' });
    expect(asString).not.toBeNull();
    expect(asString.via).toBe('prose');
    const asObject = classifyEntry({ type: 'progress', data: { error: 'Rate limit exceeded' } });
    expect(asObject).not.toBeNull();
    expect(asObject.via).toBe('prose');
  });

  test('user-typed entries never contribute top-level message/data prose', () => {
    expect(classifyEntry({ type: 'user', message: "You've hit your limit · resets 9pm (UTC)" })).toBeNull();
    expect(classifyEntry({ type: 'user', data: 'Rate limit exceeded' })).toBeNull();
  });

  // --- F4: prose alternation extended to session / weekly limits ---

  test('prose: session-limit variant on a system entry is detected', () => {
    const text = "You've hit your session " + 'limit · resets 5:30pm (Asia/Dhaka)';
    const result = classifyEntry({ type: 'system', message: text });
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('prose: weekly-limit variant on a system entry is detected', () => {
    const text = "You've hit your weekly " + 'limit · resets 10am (Asia/Dhaka)';
    const result = classifyEntry({ type: 'system', message: text });
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('prose: curly-apostrophe session-limit variant is detected', () => {
    const text = 'You’ve hit your session ' + 'limit · resets 5:30pm (Asia/Dhaka)';
    const result = classifyEntry({ type: 'system', message: text });
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  // Bare forms (no "resets …" suffix) — these match ONLY via the extended
  // alternation, so they red without F4 and pin the pattern change itself.
  test('prose: bare "hit your session limit" (no resets suffix) is detected', () => {
    const text = "You've hit your session " + 'limit';
    const result = classifyEntry({ type: 'system', message: text });
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('prose: bare "hit your weekly limit" (no resets suffix) is detected', () => {
    const text = "You've hit your weekly " + 'limit';
    const result = classifyEntry({ type: 'system', message: text });
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });

  test('tool_result carrying NEW-variant prose (session/weekly) is NOT detected', () => {
    const sessionText = 'file dump: ' + "You've hit your session " + 'limit · resets 5:30pm (Asia/Dhaka) ...';
    const sessionEntry = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: sessionText }] },
    };
    expect(classifyEntry(sessionEntry)).toBeNull();

    const weeklyText = 'file dump: ' + "You've hit your weekly " + 'limit · resets 10am (Asia/Dhaka) ...';
    const weeklyEntry = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: weeklyText }] },
    };
    expect(classifyEntry(weeklyEntry)).toBeNull();
  });

  // --- F3: numbered file-dump guard on the tool_result error-shape path ---

  test('numbered file-dump tool_result quoting the error shape is NOT detected', () => {
    const shape = '"type": "rate_limit_' + 'error"';
    const dump = '   1\tconst PATTERNS = [\n   2\t  { ' + shape + ' },\n   3\t];\n';
    const entry = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: dump }] },
    };
    expect(classifyEntry(entry)).toBeNull();
  });

  test('plain error-shape payload tool_result (not a numbered dump) is STILL detected', () => {
    const payload = '{' + '"type": "rate_limit_' + 'error","message":"too many requests"}';
    const entry = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: payload }] },
    };
    const result = classifyEntry(entry);
    expect(result).not.toBeNull();
    expect(result.via).toBe('prose');
  });
});

describe('scanFileTail', () => {
  test('detects rate limit in JSONL', () => {
    const f = tmpFile('{"type":"user","message":"hello"}\n{"type":"system","message":"You\'re out of extra usage · resets 11pm (Asia/Dhaka)"}\n');
    const r = scanFileTail(f);
    expect(r).not.toBeNull();
    expect(r.timezone).toBe('Asia/Dhaka');
    cleanup(f);
  });

  test('returns null for normal JSONL', () => {
    const f = tmpFile('{"type":"user","message":"hello"}\n{"type":"assistant","message":"Hi there!"}\n');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('detects nested rate limit in system-role content', () => {
    const f = tmpFile('{"type":"system","message":{"role":"system","content":[{"type":"text","text":"You\'re out of extra usage · resets 3am (Asia/Dhaka)"}]}}\n');
    expect(scanFileTail(f)).not.toBeNull();
    cleanup(f);
  });

  test('handles empty file', () => {
    const f = tmpFile('');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('handles non-existent file', () => {
    expect(scanFileTail('/nonexistent/file.jsonl')).toBeNull();
  });

  test('detects rate limit at end of large file', () => {
    let bigContent = '';
    for (let i = 0; i < 1000; i++) {
      bigContent += `{"type":"assistant","message":"Response ${i}"}\n`;
    }
    bigContent += '{"type":"system","message":"You\'re out of extra usage · resets 5am (Asia/Dhaka)"}\n';
    const f = tmpFile(bigContent);
    expect(scanFileTail(f)).not.toBeNull();
    cleanup(f);
  });

  test('ignores false positive conversation', () => {
    const f = tmpFile('{"type":"assistant","message":"I will fix the rate limit hook detection issue"}\n');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('ignores user-typed last-prompt that quotes rate-limit text', () => {
    const f = tmpFile('{"type":"last-prompt","lastPrompt":"auto resume did not work. ⎿  You\'ve hit your limit · resets 10:29am (UTC)","sessionId":"abc"}\n');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('ignores user message with plain text mentioning rate limit', () => {
    const f = tmpFile('{"type":"user","message":{"role":"user","content":[{"type":"text","text":"You\'ve hit your limit, can you fix?"}]}}\n');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('ignores hook_system_message attachment from auto-resume', () => {
    const f = tmpFile('{"type":"attachment","attachment":{"type":"hook_system_message","hookName":"Stop","content":"⚠️  Rate limit detected! Auto-resume will retry at 1:59 PM (UTC)"}}\n');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('still detects rate_limit_error inside tool_result content', () => {
    const f = tmpFile('{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"x","content":"{\\"type\\":\\"rate_limit_error\\",\\"message\\":\\"too many requests\\"}"}]}}\n');
    expect(scanFileTail(f)).not.toBeNull();
    cleanup(f);
  });

  test('incident regression: tool_result file dump with fixture prose is NOT detected', () => {
    const f = tmpFile(JSON.stringify(INCIDENT_TOOL_RESULT_ENTRY) + '\n');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('genuine metadata event is detected with detected_via and TZ-correct reset', () => {
    const f = tmpFile(JSON.stringify(GENUINE_METADATA_ENTRY) + '\n');
    const r = scanFileTail(f);
    expect(r).not.toBeNull();
    expect(r.detected_via).toBe('metadata');
    expect(r.timezone).toBe('Asia/Dhaka');
    // 1am Asia/Dhaka (UTC+6) === 19:00 UTC.
    const d = new Date(r.reset_time);
    expect(d.getUTCHours()).toBe(19);
    expect(d.getUTCMinutes()).toBe(0);
    cleanup(f);
  });

  test('server-side 429 metadata event is NOT detected', () => {
    const entry = {
      ...GENUINE_METADATA_ENTRY,
      message: { role: 'assistant', content: [{ type: 'text', text: SERVER_SIDE_429_TEXT }] },
    };
    const f = tmpFile(JSON.stringify(entry) + '\n');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('prose match in a non-candidate field (cwd) is NOT detected', () => {
    const f = tmpFile('{"type":"assistant","cwd":"/home/user/usage limit resets 4pm (Asia/Dhaka) demo","message":{"role":"assistant","content":[{"type":"text","text":"Working on it."}]}}\n');
    expect(scanFileTail(f)).toBeNull();
    cleanup(f);
  });

  test('prose detection reports detected_via prose', () => {
    const f = tmpFile('{"type":"system","message":"You\'re out of extra usage · resets 11pm (Asia/Dhaka)"}\n');
    const r = scanFileTail(f);
    expect(r).not.toBeNull();
    expect(r.detected_via).toBe('prose');
    cleanup(f);
  });

  test('role-less assistant limit entry is detected in a file scan via prose', () => {
    const f = tmpFile('{"type":"assistant","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"You\'ve hit your usage limit · resets 9pm (Europe/London)"}]}}\n');
    const r = scanFileTail(f);
    expect(r).not.toBeNull();
    expect(r.detected_via).toBe('prose');
    expect(r.timezone).toBe('Europe/London');
    cleanup(f);
  });

  test('startOffset skips already-seen historical rate-limit text', () => {
    const oldContent = '{"type":"system","message":"You\'re out of extra usage · resets 11pm (Asia/Dhaka)"}\n';
    const newContent = '{"type":"assistant","message":"hi"}\n';
    const f = tmpFile(oldContent + newContent);
    expect(scanFileTail(f, 16384, oldContent.length)).toBeNull();
    expect(scanFileTail(f)).not.toBeNull();
    cleanup(f);
  });

  test('genuine metadata event with 5:30pm resets detects with minutes = 30', () => {
    const entry = {
      ...GENUINE_METADATA_ENTRY,
      message: {
        role: 'assistant',
        model: 'synthetic',
        content: [{ type: 'text', text: "You've hit your session " + 'limit · resets 5:30pm (Asia/Dhaka)' }],
      },
    };
    const f = tmpFile(JSON.stringify(entry) + '\n');
    const r = scanFileTail(f);
    expect(r).not.toBeNull();
    expect(r.detected_via).toBe('metadata');
    expect(r.timezone).toBe('Asia/Dhaka');
    // 5:30pm Asia/Dhaka (UTC+6) === 11:30 UTC — minutes must survive parsing.
    expect(new Date(r.reset_time).getUTCMinutes()).toBe(30);
    cleanup(f);
  });

  // --- refDate anchoring on the entry timestamp (2026-07-14 catch-up incident) ---

  test('reset anchors on the entry timestamp: a passed 5:30pm stays SAME-DAY, not tomorrow', () => {
    // Genuine metadata event stamped 11:27:40Z (17:27:40 Dhaka). The reset
    // "5:30pm (Asia/Dhaka)" === 11:30 UTC is 30 min AFTER the event, so it must
    // resolve to the same day (07-14T11:30Z) — not roll forward a full day just
    // because the daemon scanned it later.
    const entry = {
      type: 'assistant', error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429,
      timestamp: '2026-07-14T11:27:40.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your session " + 'limit · resets 5:30pm (Asia/Dhaka)' }] },
    };
    const f = tmpFile(JSON.stringify(entry) + '\n');
    const r = scanFileTail(f);
    expect(r).not.toBeNull();
    expect(r.reset_time).toBe('2026-07-14T11:30:00.000Z');
    cleanup(f);
  });

  test('an entry WITHOUT a timestamp anchors the reset on now (within the next 24h)', () => {
    const entry = {
      type: 'assistant', error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429,
      message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your session " + 'limit · resets 5:30pm (Asia/Dhaka)' }] },
    };
    const f = tmpFile(JSON.stringify(entry) + '\n');
    const r = scanFileTail(f);
    expect(r).not.toBeNull();
    const resetMs = new Date(r.reset_time).getTime();
    // Anchored on now: always a future (or same-instant) reset, at most 24h out.
    expect(resetMs).toBeGreaterThan(Date.now() - 60 * 1000);
    expect(resetMs).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000 + 60 * 1000);
    cleanup(f);
  });
});

describe('isUserOriginatedEntry', () => {
  test('last-prompt is user-originated', () => {
    expect(isUserOriginatedEntry({ type: 'last-prompt', lastPrompt: 'x' })).toBe(true);
  });
  test('hook_system_message is user-originated', () => {
    expect(isUserOriginatedEntry({ type: 'attachment', attachment: { type: 'hook_system_message', content: 'x' } })).toBe(true);
  });
  test('user with string content is user-originated', () => {
    expect(isUserOriginatedEntry({ type: 'user', message: { role: 'user', content: 'hello' } })).toBe(true);
  });
  test('user with text content is user-originated', () => {
    expect(isUserOriginatedEntry({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } })).toBe(true);
  });
  test('user with only tool_result is NOT user-originated', () => {
    expect(isUserOriginatedEntry({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } })).toBe(false);
  });
  test('assistant entry is not user-originated', () => {
    expect(isUserOriginatedEntry({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })).toBe(false);
  });
  test('null is not user-originated', () => {
    expect(isUserOriginatedEntry(null)).toBe(false);
  });
});

describe('shouldReplaceActiveDetection', () => {
  test('replaces when new reset is more than 60s later', () => {
    expect(shouldReplaceActiveDetection('2026-01-01T00:00:00Z', '2026-01-01T00:01:01Z')).toBe(true);
  });
  test('replaces when new reset is more than 60s earlier', () => {
    expect(shouldReplaceActiveDetection('2026-01-01T00:05:00Z', '2026-01-01T00:03:59Z')).toBe(true);
  });
  test('skips when new reset is within 60s (later)', () => {
    expect(shouldReplaceActiveDetection('2026-01-01T00:00:00Z', '2026-01-01T00:00:59Z')).toBe(false);
  });
  test('skips when new reset is within 60s (earlier)', () => {
    expect(shouldReplaceActiveDetection('2026-01-01T00:01:00Z', '2026-01-01T00:00:01Z')).toBe(false);
  });
  test('skips when new reset is identical', () => {
    expect(shouldReplaceActiveDetection('2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')).toBe(false);
  });
  test('replaces when existing reset is missing', () => {
    expect(shouldReplaceActiveDetection(undefined, '2026-01-01T00:00:00Z')).toBe(true);
    expect(shouldReplaceActiveDetection(null, '2026-01-01T00:00:00Z')).toBe(true);
  });
  test('replaces when existing reset is invalid', () => {
    expect(shouldReplaceActiveDetection('not-a-date', '2026-01-01T00:00:00Z')).toBe(true);
  });
  test('keeps existing when the new reset is invalid (defensive)', () => {
    expect(shouldReplaceActiveDetection('2026-01-01T00:00:00Z', 'not-a-date')).toBe(false);
  });
});

describe('writeStatus', () => {
  beforeEach(() => {
    cleanup(STATUS_FILE);
    cleanup(STATUS_FILE + '.tmp');
  });

  test('writes status.json with detected_by and detected_via', () => {
    const ok = writeStatus({
      message: 'test',
      reset_time: '2026-01-01T00:00:00Z',
      timezone: 'UTC',
      detected_via: 'metadata',
    }, null);
    expect(ok).toBe(true);
    expect(fs.existsSync(STATUS_FILE)).toBe(true);
    const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    expect(status.detected).toBe(true);
    expect(status.detected_by).toBe('process_watcher');
    expect(status.detected_via).toBe('metadata');
    // Atomic write leaves no .tmp behind.
    expect(fs.existsSync(STATUS_FILE + '.tmp')).toBe(false);
  });

  test('does not overwrite active detection when new reset is within 60s', () => {
    writeStatus({ message: 'test', reset_time: '2026-01-01T00:00:00Z', timezone: 'UTC' }, null);
    const ok = writeStatus({ message: 'test2', reset_time: '2026-01-01T00:00:30Z', timezone: 'UTC' }, null);
    expect(ok).toBe(false);
    // Original entry is untouched.
    const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    expect(status.reset_time).toBe('2026-01-01T00:00:00Z');
    expect(status.message).toBe('test');
  });

  test('logs the existing skip line byte-for-byte when skipping', () => {
    writeStatus({ message: 'test', reset_time: '2026-01-01T00:00:00Z', timezone: 'UTC' }, null);
    const logs = [];
    const ok = writeStatus(
      { message: 'test2', reset_time: '2026-01-01T00:00:30Z', timezone: 'UTC' },
      (level, msg) => logs.push([level, msg]),
    );
    expect(ok).toBe(false);
    expect(logs).toContainEqual(['debug', 'Process watcher: status.json already exists with active detection — skipping']);
  });

  test('overwrites active detection when new reset is more than 60s later', () => {
    writeStatus({ message: 'old', reset_time: '2026-01-01T00:00:00Z', timezone: 'UTC' }, null);
    const logs = [];
    const ok = writeStatus(
      { message: 'new', reset_time: '2026-01-01T02:00:00Z', timezone: 'UTC', detected_via: 'metadata' },
      (level, msg) => logs.push(msg),
    );
    expect(ok).toBe(true);
    const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    expect(status.reset_time).toBe('2026-01-01T02:00:00Z');
    expect(logs.some(m => m.includes('updating active detection: reset 2026-01-01T00:00:00Z → 2026-01-01T02:00:00Z'))).toBe(true);
  });

  test('overwrites active detection when new reset is more than 60s earlier', () => {
    writeStatus({ message: 'old', reset_time: '2026-01-01T05:00:00Z', timezone: 'UTC' }, null);
    const ok = writeStatus({ message: 'new', reset_time: '2026-01-01T01:00:00Z', timezone: 'UTC' }, null);
    expect(ok).toBe(true);
    const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    expect(status.reset_time).toBe('2026-01-01T01:00:00Z');
  });

  test('replaces an active detection whose existing reset is missing/invalid', () => {
    // Manually seed a poisoned active detection with no valid reset_time.
    fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
    fs.writeFileSync(STATUS_FILE, JSON.stringify({ detected: true, reset_time: 'not-a-date' }), 'utf8');
    const ok = writeStatus({ message: 'new', reset_time: '2026-01-01T01:00:00Z', timezone: 'UTC' }, null);
    expect(ok).toBe(true);
    const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    expect(status.reset_time).toBe('2026-01-01T01:00:00Z');
  });

  test('overwritten status carries fresh last_detected, message, detected_by and detected_via', () => {
    writeStatus({ message: 'old message', reset_time: '2026-01-01T00:00:00Z', timezone: 'UTC', detected_via: 'prose' }, null);
    const before = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    const ok = writeStatus(
      { message: 'fresh message', reset_time: '2026-01-01T03:00:00Z', timezone: 'Asia/Dhaka', detected_via: 'metadata' },
      null,
    );
    expect(ok).toBe(true);
    const after = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    expect(after.message).toBe('fresh message');
    expect(after.detected_by).toBe('process_watcher');
    expect(after.detected_via).toBe('metadata');
    expect(after.timezone).toBe('Asia/Dhaka');
    expect(new Date(after.last_detected).getTime()).toBeGreaterThanOrEqual(new Date(before.last_detected).getTime());
    // Atomic write leaves no .tmp behind.
    expect(fs.existsSync(STATUS_FILE + '.tmp')).toBe(false);
  });

  test('incident regression: a genuine metadata event REPLACES an active false detection hours away', () => {
    // Poisoned state from the 2026-07-13 incident: a false detection whose
    // reset is the next-day 4:20pm (Asia/Dhaka) that latched status.json.
    const poisonedReset = parseResetTime('resets 4:20pm (Asia/Dhaka)').reset_time;
    fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
    fs.writeFileSync(STATUS_FILE, JSON.stringify({
      detected: true,
      reset_time: poisonedReset,
      timezone: 'Asia/Dhaka',
      message: "...file dump containing: You've hit your session limit · resets 4:20pm (Asia/Dhaka) ...",
      detected_by: 'process_watcher',
      last_detected: '2026-07-13T16:00:00.000Z',
    }, null, 2), 'utf8');

    // The genuine 11:08pm limit event, detected from the real fixture shape.
    const f = tmpFile(JSON.stringify(GENUINE_METADATA_ENTRY) + '\n');
    const genuine = scanFileTail(f);
    cleanup(f);
    expect(genuine).not.toBeNull();
    expect(genuine.detected_via).toBe('metadata');

    const ok = writeStatus(genuine, null);
    expect(ok).toBe(true);
    const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    // Now reflects the genuine 1am (Asia/Dhaka) = 19:00 UTC reset, not 4:20pm.
    expect(status.reset_time).toBe(genuine.reset_time);
    expect(new Date(status.reset_time).getUTCHours()).toBe(19);
    expect(status.detected_via).toBe('metadata');
    expect(status.message).toBe("You've hit your session limit · resets 1am (Asia/Dhaka)");
  });
});

describe('ProcessWatcher class', () => {
  test('exposes start/stop and starts idle', () => {
    const watcher = new ProcessWatcher({ debounceMs: 100 });
    expect(typeof watcher.start).toBe('function');
    expect(typeof watcher.stop).toBe('function');
    expect(watcher._running).toBe(false);
    // Don't actually start the watcher in tests (would need real project dirs).
  });
});

describe('ProcessWatcher trailing-edge debounce', () => {
  let watcher;

  beforeEach(() => {
    cleanup(STATUS_FILE);
    cleanup(STATUS_FILE + '.tmp');
  });

  afterEach(() => {
    // stop() sets _running=false and clears all timers — prevents a re-armed
    // trailing timer from firing into a later test's STATUS_FILE assertions.
    if (watcher) { watcher.stop(); watcher = null; }
  });

  test('a rate-limit line appended DURING the debounce window is not swallowed', async () => {
    const debounceMs = 60;
    watcher = new ProcessWatcher({ debounceMs });
    watcher._running = true;

    // Baseline file, already tracked (as start() pre-populates sizes).
    const f = tmpFile('{"type":"assistant","message":"hi"}\n');
    watcher._fileSizes[f] = fs.statSync(f).size;

    // Benign append -> leading-edge scan, timer armed, nothing detected.
    fs.appendFileSync(f, '{"type":"assistant","message":"still working"}\n');
    watcher._handleChange(f);
    expect(fs.existsSync(STATUS_FILE)).toBe(false);

    // Genuine metadata event appended INSIDE the window. The old code dropped
    // this (return without rescheduling); the trailing edge must rescan it.
    fs.appendFileSync(f, JSON.stringify(GENUINE_METADATA_ENTRY) + '\n');
    watcher._handleChange(f);

    // Status must be written by the trailing rescan within <= 2x debounceMs.
    const deadline = Date.now() + debounceMs * 2 + 250;
    while (!fs.existsSync(STATUS_FILE) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    expect(fs.existsSync(STATUS_FILE)).toBe(true);
    const status = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    expect(status.detected).toBe(true);
    expect(status.detected_via).toBe('metadata');
    cleanup(f);
  });

  test('a burst of rapid changes is scan-rate capped, not scanned once per event', async () => {
    const debounceMs = 40;
    watcher = new ProcessWatcher({ debounceMs });
    watcher._running = true;

    const f = tmpFile('{"type":"assistant","message":"hi"}\n');
    watcher._fileSizes[f] = fs.statSync(f).size;

    const scanSpy = jest.spyOn(watcher, '_scanChanged').mockImplementation(() => {});

    const durationMs = 200;
    const start = Date.now();
    let events = 0;
    await new Promise(resolve => {
      const iv = setInterval(() => {
        watcher._handleChange(f);
        events++;
        if (Date.now() - start >= durationMs) {
          clearInterval(iv);
          resolve();
        }
      }, 10);
    });
    // Allow the final trailing rescan to fire.
    await new Promise(r => setTimeout(r, debounceMs + 60));

    // Uncapped would scan once per event (~20). The debounce caps scans near
    // duration/debounceMs + a couple (leading + trailing edges).
    const upperBound = Math.ceil(durationMs / debounceMs) + 3;
    expect(scanSpy.mock.calls.length).toBeLessThanOrEqual(upperBound);
    // More than the single leading scan proves trailing rescans do fire.
    expect(scanSpy.mock.calls.length).toBeGreaterThan(1);
    cleanup(f);
  });
});
