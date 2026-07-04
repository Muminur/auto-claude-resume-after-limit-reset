/**
 * Tests for Windows console-input resume delivery (AttachConsole + WriteConsoleInput).
 *
 * This is the primary Windows path: it injects the resume sequence straight into
 * each Claude session's console buffer, which works from the detached daemon
 * (no focus needed), is lock-independent, reaches Windows Terminal ConPTY
 * sessions, and is AMSI-clean — unlike GUI SendKeys, which a background process
 * cannot deliver because Windows denies it foreground.
 *
 * SAFETY: these tests NEVER call discoverClaudeConsolePids() + deliver against
 * live sessions. The one delivery test uses an explicit non-existent PID so
 * AttachConsole fails harmlessly and nothing is injected anywhere.
 */

const {
  buildConsoleInjectScript,
  deliverResumeViaConsole,
  discoverClaudeConsolePids,
} = require('../../src/delivery/console-inject');

describe('buildConsoleInjectScript — console-API injection (no GUI)', () => {
  test('uses the console input API, not GUI focus/SendKeys', () => {
    const s = buildConsoleInjectScript('continue');
    expect(s).toContain('AttachConsole');
    expect(s).toContain('WriteConsoleInputW');
    expect(s).toContain('CreateFileW');
    expect(s).toContain('CONIN$');
    expect(s).toContain('FreeConsole');
    // It must NOT rely on the focus-based GUI path (which fails from the daemon)
    expect(s).not.toMatch(/SendKeys/);
    expect(s).not.toMatch(/SetForegroundWindow/);
    expect(s).not.toMatch(/AttachThreadInput/);
  });

  test('frees the console before each attach (one console per process)', () => {
    const s = buildConsoleInjectScript('continue');
    // FreeConsole appears both before attaching and after writing
    expect((s.match(/FreeConsole/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(s).toContain('param([string]$TargetPids)');
  });

  test('adds VkKeyScanW and MapVirtualKeyW P/Invoke for full-fidelity keys', () => {
    const s = buildConsoleInjectScript('continue');
    expect(s).toContain('VkKeyScanW');
    expect(s).toContain('MapVirtualKeyW');
    expect(s).toContain('user32.dll');
  });

  test('emits full key-DOWN and key-UP records (both bKeyDown states present)', () => {
    const s = buildConsoleInjectScript('continue');
    expect(s).toContain('bKeyDown = 1');  // key-down
    expect(s).toContain('bKeyDown = 0');  // key-up
  });

  test('emits the state-safe resume sequence as console key events', () => {
    const s = buildConsoleInjectScript('continue');
    expect(s).toContain('[char]27');  // ESC UnicodeChar
    expect(s).toContain('[char]21');  // Ctrl+U UnicodeChar
    expect(s).toContain('[char]13');  // Enter UnicodeChar
    expect(s).toContain("$text = 'continue'");
  });

  test('uses a SINGLE ESC by default (no double-ESC rewind-panel hazard)', () => {
    const s = buildConsoleInjectScript('continue');
    const escCalls = (s.match(/Send-Esc -Handle \$h/g) || []).length;
    expect(escCalls).toBe(1);
    // and never two ESC sends back-to-back
    expect(s).not.toMatch(/Send-Esc -Handle \$h;[\s\S]{0,60}Send-Esc -Handle \$h/);
  });

  test('does NOT reference the menu selection char / $menu variable by default', () => {
    const s = buildConsoleInjectScript('continue', '1');
    expect(s).not.toContain('$menu');
  });

  test('Ctrl+U uses LEFT_CTRL_PRESSED (0x0008) and virtual key 0x55', () => {
    const s = buildConsoleInjectScript('continue');
    expect(s).toContain('0x0008');  // LEFT_CTRL_PRESSED
    expect(s).toContain('0x55');    // VK 'U'
  });

  test('emits Enter as a VK 0x0D pair after the text', () => {
    const s = buildConsoleInjectScript('continue');
    expect(s).toContain('0x0D');  // VK_RETURN
    const textIdx = s.indexOf('Send-Text -Handle $h -Str $text');
    const enterIdx = s.indexOf('Send-Enter -Handle $h', textIdx < 0 ? 0 : textIdx);
    expect(textIdx).toBeGreaterThan(-1);
    expect(enterIdx).toBeGreaterThan(textIdx);
  });

  test('honors a custom resume text', () => {
    const s = buildConsoleInjectScript('go now', '2');
    expect(s).toContain("$text = 'go now'");
  });

  test('escapes single quotes in resume text for PowerShell', () => {
    const s = buildConsoleInjectScript("don't stop");
    expect(s).toContain("$text = 'don''t stop'");
  });

  test('casts the CONIN$ access flag to uint32 (0xC0000000 is a negative Int32 literal)', () => {
    const s = buildConsoleInjectScript('continue');
    expect(s).toContain('[uint32]3221225472');
  });

  test('produces the INJECT status markers', () => {
    const s = buildConsoleInjectScript('continue');
    expect(s).toContain('INJECT-OK');
    expect(s).toContain('INJECT-SKIP');
    expect(s).toContain('INJECT-SUMMARY');
  });
});

describe('buildConsoleInjectScript — legacyMenuKey (old-CLI rate-limit menu flow)', () => {
  test('emits the $menu variable and submits the digit when legacyMenuKey is true', () => {
    const s = buildConsoleInjectScript('continue', '1', { legacyMenuKey: true });
    expect(s).toContain("$menu = '1'");
    expect(s).toContain('Send-Text -Handle $h -Str $menu');
  });

  test('honors a custom menu selection in legacy mode', () => {
    const s = buildConsoleInjectScript('continue', '2', { legacyMenuKey: true });
    expect(s).toContain("$menu = '2'");
  });

  test('legacy flow adds a second ESC after the menu submit', () => {
    const s = buildConsoleInjectScript('continue', '1', { legacyMenuKey: true });
    const escCalls = (s.match(/Send-Esc -Handle \$h/g) || []).length;
    expect(escCalls).toBe(2);
  });

  test('escapes single quotes in the menu selection', () => {
    const s = buildConsoleInjectScript('continue', "x'y", { legacyMenuKey: true });
    expect(s).toContain("$menu = 'x''y'");
  });
});

describe('deliverResumeViaConsole — explicit PID (no live sessions touched)', () => {
  test('returns delivered=0 for a non-existent PID (attach fails, nothing injected)', async () => {
    const logs = [];
    const res = await deliverResumeViaConsole({
      pids: [999999],
      resumeText: 'continue',
      log: (l, m) => logs.push(`${l}:${m}`),
    });
    expect(res.delivered).toBe(0);
    expect(res.success).toBe(false);
    expect(res.total).toBe(1);
  }, 30000);

  test('returns delivered=0 with empty PID list without spawning PowerShell', async () => {
    const res = await deliverResumeViaConsole({ pids: [], resumeText: 'continue' });
    expect(res).toEqual({ success: false, delivered: 0, total: 0, pids: [], deliveredPids: [], missedPids: [] });
  });
});

describe('deliverResumeViaConsole — busy-session retry (attach-failed-5 recovery)', () => {
  const ok = (pid) => `INJECT-OK\t${pid}`;
  const skip = (pid, reason = 'attach-failed-5') => `INJECT-SKIP\t${pid}\t${reason}`;

  test('a busy PID that attach-fails once is retried and delivered on the next pass', async () => {
    const calls = [];
    // Pass 1: busy (attach-failed-5). Pass 2: idle now → INJECT-OK.
    const _run = jest.fn(async (pids) => {
      calls.push(pids.slice());
      const attempt = calls.length;
      return { stdout: attempt === 1 ? skip(15024) : ok(15024) };
    });

    const res = await deliverResumeViaConsole({
      pids: [15024], resumeText: 'continue', maxAttempts: 4, retryDelayMs: 0, _run,
    });

    expect(res.delivered).toBe(1);
    expect(res.success).toBe(true);
    expect(res.missedPids).toEqual([]);
    expect(res.deliveredPids).toEqual([15024]);
    expect(_run).toHaveBeenCalledTimes(2); // retried once
  });

  test('only STILL-missed PIDs are re-targeted — a delivered PID is never re-injected', async () => {
    const calls = [];
    // Pass 1: 111 delivers, 222 busy. Pass 2 must target ONLY 222; it delivers.
    const _run = jest.fn(async (pids) => {
      calls.push(pids.slice());
      if (calls.length === 1) return { stdout: [ok(111), skip(222)].join('\n') };
      return { stdout: ok(222) };
    });

    const res = await deliverResumeViaConsole({
      pids: [111, 222], resumeText: 'continue', maxAttempts: 5, retryDelayMs: 0, _run,
    });

    expect(res.delivered).toBe(2);
    expect(res.deliveredPids.sort()).toEqual([111, 222]);
    expect(res.missedPids).toEqual([]);
    // First pass targets both; the retry targets ONLY the busy 222 (no double-delivery to 111).
    expect(calls[0].sort()).toEqual([111, 222]);
    expect(calls[1]).toEqual([222]);
  });

  test('a persistently busy PID is reported as missed after maxAttempts (no infinite loop)', async () => {
    const _run = jest.fn(async () => ({ stdout: skip(333) }));

    const res = await deliverResumeViaConsole({
      pids: [333], resumeText: 'continue', maxAttempts: 3, retryDelayMs: 0, _run,
    });

    expect(res.delivered).toBe(0);
    expect(res.success).toBe(false);
    expect(res.missedPids).toEqual([333]);
    expect(_run).toHaveBeenCalledTimes(3); // bounded by maxAttempts
  });

  test('all idle: delivers every PID on the first pass with no retry delay', async () => {
    const _run = jest.fn(async (pids) => ({ stdout: pids.map(ok).join('\n') }));

    const res = await deliverResumeViaConsole({
      pids: [1, 2, 3], resumeText: 'continue', maxAttempts: 6, retryDelayMs: 999999, _run,
    });

    expect(res.delivered).toBe(3);
    expect(res.missedPids).toEqual([]);
    expect(_run).toHaveBeenCalledTimes(1); // no retry needed → retryDelayMs never incurred
  });
});

describe('module exports', () => {
  test('exposes the public API', () => {
    expect(typeof discoverClaudeConsolePids).toBe('function');
    expect(typeof buildConsoleInjectScript).toBe('function');
    expect(typeof deliverResumeViaConsole).toBe('function');
  });
});
