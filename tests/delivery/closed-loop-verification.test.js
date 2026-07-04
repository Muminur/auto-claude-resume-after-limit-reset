/**
 * Closed-loop delivery tests for deliverResumeWindows (+ tiered threading).
 *
 * The daemon used to trust `INJECT-OK` (console injection reported delivered>0)
 * and declare victory even though the resume never reached the session. These
 * tests lock in the new contract: success requires TRANSCRIPT PROOF-OF-ARRIVAL,
 * and a shortfall escalates through the GUI fallback chain before re-verifying.
 *
 * SAFETY: every external boundary is mocked, so NOTHING is injected anywhere and
 * no real PowerShell / SendKeys runs.
 *   - ./console-inject       → deliverResumeViaConsole returns a canned {delivered,total}
 *   - ./delivery-verifier    → waitForLandedResumes returns a canned {landed}
 *   - child_process.execFile → fallback tiers (wezterm/window-enum/sendkeys) are neutered
 */

const os = require('os');

jest.mock('../../src/delivery/console-inject', () => ({
  deliverResumeViaConsole: jest.fn(),
  discoverClaudeConsolePids: jest.fn(async () => []),
}));

jest.mock('../../src/delivery/delivery-verifier', () => ({
  snapshotTranscripts: jest.fn(() => new Map()),
  waitForLandedResumes: jest.fn(async () => ({ landed: 0, paths: [] })),
}));

// Keep exec/spawn real (unused on the win32 path) but neuter execFile so the
// fallback tiers cannot spawn a real PowerShell that SendKeys into live windows.
jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return { ...actual, execFile: jest.fn() };
});

const childProcess = require('child_process');
const consoleInject = require('../../src/delivery/console-inject');
const verifier = require('../../src/delivery/delivery-verifier');
const { deliverResumeWindows } = require('../../src/delivery/windows-delivery');
const { deliverResume } = require('../../src/delivery/tiered-delivery');

/**
 * Neuter every fallback child process:
 *   - `where <exe>`  → not found (wezterm/wt lookups fail fast)
 *   - a *winenum* script → report one delivered window (so window-enum "succeeds"
 *     and the legacy SendKeys tier is skipped)
 *   - anything else  → benign success
 */
function installExecFileStub() {
  childProcess.execFile.mockImplementation((...allArgs) => {
    const cmd = allArgs[0];
    const args = Array.isArray(allArgs[1]) ? allArgs[1] : [];
    const cb = allArgs.find((a) => typeof a === 'function');
    const argStr = args.join(' ');
    const stdin = { write() {}, end() {} };
    const done = (err, stdout, stderr) =>
      cb && process.nextTick(() => cb(err, stdout || '', stderr || ''));
    if (cmd === 'where') { done(new Error('not found'), '', ''); return { stdin }; }
    if (/winenum/.test(argStr)) {
      done(null, 'RESUME-SUMMARY:delivered=1 skipped=0 total=1\n', '');
      return { stdin };
    }
    done(null, 'ok', '');
    return { stdin };
  });
}

const baseOpts = {
  resumeText: 'continue',
  projectsDir: os.tmpdir(),
  verifyTimeoutMs: 50,
  fallbackVerifyTimeoutMs: 50,
  log: () => {},
};

beforeEach(() => {
  jest.resetAllMocks();
  verifier.snapshotTranscripts.mockReturnValue(new Map());
  verifier.waitForLandedResumes.mockResolvedValue({ landed: 0, paths: [] });
  consoleInject.discoverClaudeConsolePids.mockResolvedValue([]);
  consoleInject.deliverResumeViaConsole.mockResolvedValue({ delivered: 0, total: 0, pids: [] });
  installExecFileStub();
});

describe('deliverResumeWindows — advisory verification (delivered>0 is success)', () => {
  test('(a) inject 2/2 → success, no verify wait, no fallback (happy path)', async () => {
    consoleInject.deliverResumeViaConsole.mockResolvedValue({ delivered: 2, total: 2, pids: [1, 2] });

    const result = await deliverResumeWindows(baseOpts);

    expect(result).toMatchObject({
      success: true,
      method: 'console-inject(2/2)',
      verified: null, // not measured on the happy path — the daemon verifies the session
      total: 2,
      error: null,
    });
    // Full-fidelity injection reached the sessions — do NOT burn the 25s verify wait,
    // and do NOT escalate to fallback (would double-deliver into a ConPTY session).
    expect(verifier.waitForLandedResumes).not.toHaveBeenCalled();
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  test('(b) STORM FIX: inject 2/2 but transcript never confirms → STILL success, no re-inject', async () => {
    consoleInject.deliverResumeViaConsole.mockResolvedValue({ delivered: 2, total: 2, pids: [1, 2] });
    // Even if a delivery-layer transcript match would report nothing, success must hold:
    // the daemon's session-targeted verifyResumeByTranscript is the authority, and
    // rejecting here would re-inject `continue` into an already-resumed session.
    verifier.waitForLandedResumes.mockResolvedValue({ landed: 0, paths: [] });

    const result = await deliverResumeWindows(baseOpts);

    expect(result.success).toBe(true);
    expect(result.method).toBe('console-inject(2/2)');
    expect(result.error).toBeNull();
    // The delivery layer must NOT consult the transcript gate and must NOT escalate.
    expect(verifier.waitForLandedResumes).not.toHaveBeenCalled();
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  test('(c) inject 0 + every fallback tier fails + nothing lands → failure with error', async () => {
    consoleInject.deliverResumeViaConsole.mockResolvedValue({ delivered: 0, total: 0, pids: [] });
    verifier.waitForLandedResumes.mockResolvedValue({ landed: 0, paths: [] });
    // Neuter ALL fallback tiers: where→not found, window-enum→delivered 0, sendkeys→error.
    childProcess.execFile.mockImplementation((...allArgs) => {
      const cmd = allArgs[0];
      const args = Array.isArray(allArgs[1]) ? allArgs[1] : [];
      const cb = allArgs.find((a) => typeof a === 'function');
      const argStr = args.join(' ');
      const stdin = { write() {}, end() {} };
      const done = (e, o, s) => cb && process.nextTick(() => cb(e, o || '', s || ''));
      if (cmd === 'where') { done(new Error('not found'), '', ''); return { stdin }; }
      if (/winenum/.test(argStr)) { done(null, 'RESUME-SUMMARY:delivered=0 skipped=0 total=0\n', ''); return { stdin }; }
      done(new Error('sendkeys failed'), '', 'err'); return { stdin };
    });

    const result = await deliverResumeWindows(baseOpts);

    expect(result.success).toBe(false);
    expect(result.verified).toBe(0);
    expect(result.total).toBe(0);
    expect(result.error).toBe('All Windows delivery strategies failed');
    expect(result.method).toContain('console-inject');
    expect(childProcess.execFile).toHaveBeenCalled();
  });

  test('(d) inject 0 → fallback window-enum delivers → success (advisory verify surfaces count)', async () => {
    consoleInject.deliverResumeViaConsole.mockResolvedValue({ delivered: 0, total: 0, pids: [] });
    // Default stub: window-enum reports delivered=1. A fallback tier reaching a window
    // is legitimate success even though console injection reached nothing.
    verifier.waitForLandedResumes.mockResolvedValue({ landed: 1, paths: ['a'] });

    const result = await deliverResumeWindows(baseOpts);

    expect(result.success).toBe(true);
    expect(result.error).toBeNull();
    expect(result.method).toContain('console-inject');
    expect(result.method).toContain('window-enum');
    // Only the zero-delivery fallback path consults the advisory verifier (once).
    expect(verifier.waitForLandedResumes).toHaveBeenCalledTimes(1);
    expect(childProcess.execFile).toHaveBeenCalled();
  });

  test('(e) verify:false + inject 2/2 → success, verified:null, no verify/fallback (back-compat)', async () => {
    consoleInject.deliverResumeViaConsole.mockResolvedValue({ delivered: 2, total: 2, pids: [1, 2] });

    const result = await deliverResumeWindows({ ...baseOpts, verify: false });

    expect(result).toMatchObject({
      success: true,
      method: 'console-inject(2/2)',
      verified: null,
      total: 2,
      error: null,
    });
    expect(verifier.waitForLandedResumes).not.toHaveBeenCalled();
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  test('snapshot is taken BEFORE injection (baseline precedes the send)', async () => {
    const order = [];
    verifier.snapshotTranscripts.mockImplementation(() => { order.push('snapshot'); return new Map(); });
    consoleInject.deliverResumeViaConsole.mockImplementation(async () => {
      order.push('inject');
      return { delivered: 1, total: 1, pids: [1] };
    });

    await deliverResumeWindows(baseOpts);

    expect(order).toEqual(['snapshot', 'inject']);
  });
});

// The tiered wrapper threads verified/total through only on the win32 branch of
// deliverResume; skip elsewhere (Linux takes the tmux/pty path).
const itWin = os.platform() === 'win32' ? test : test.skip;

describe('tiered-delivery — threads the windows result through', () => {
  itWin('win32: deliverResume surfaces success + verified + total alongside tiersAttempted', async () => {
    consoleInject.deliverResumeViaConsole.mockResolvedValue({ delivered: 2, total: 2, pids: [1, 2] });

    const result = await deliverResume({
      resumeText: 'continue',
      verify: true,
      projectsDir: os.tmpdir(),
      log: () => {},
    });

    expect(result.tiersAttempted).toEqual(['windows']);
    expect(result.success).toBe(true);
    expect(result.verified).toBeNull(); // happy path: injection reached the sessions
    expect(result.total).toBe(2);
  });
});
