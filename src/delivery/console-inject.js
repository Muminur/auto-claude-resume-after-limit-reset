const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * Windows console-input resume delivery.
 *
 * Delivers the resume keystroke sequence straight into each Claude session's
 * console input buffer via the Win32 console API (AttachConsole + CONIN$ +
 * WriteConsoleInput) instead of GUI focus + SendKeys. This is the only delivery
 * path that actually works from the detached daemon, because:
 *
 *   - No window focus / foreground is needed. A background process cannot steal
 *     foreground (Windows foreground-lock), so SendKeys-based delivery is denied
 *     whether the workstation is locked OR unlocked. Console input bypasses the
 *     GUI entirely.
 *   - It is lock-independent BY CONSTRUCTION: the console API never touches the
 *     secure desktop, so injection works while the workstation is locked.
 *   - It reaches Windows Terminal ConPTY sessions: each tab/window has its own
 *     pseudoconsole, so looping over Claude PIDs naturally covers every session.
 *   - It is AMSI-clean (unlike SetForegroundWindow + AttachThreadInput + SendKeys,
 *     which Windows Defender blocks as an injector).
 *
 * The Claude Code TUI reads raw-mode stdin (libuv → ReadConsoleInput), so the
 * injected key events are received exactly as if typed.
 */

/**
 * Discover the PIDs of running Claude Code sessions whose console should receive
 * the resume sequence. Targets `claude.exe` (native install) and `node`-hosted
 * Claude CLIs, while excluding this daemon and unrelated Node processes.
 *
 * Each result is a process that shares its session's console; injecting into one
 * PID per session delivers to that session. Returns `[{ pid, name, hosted }]`.
 *
 * @param {Function} log
 * @returns {Promise<Array<{pid:number,name:string,cmd:string}>>}
 */
function discoverClaudeConsolePids(log = () => {}) {
  // PowerShell enumerates candidate processes and emits TSV the JS side parses.
  // Targets ONLY Claude session roots (the TUI process reading console input):
  //   - claude.exe                               → native-install session root
  //   - node.exe running the Claude Code CLI main → node-install session root
  // and EXCLUDES:
  //   - the auto-resume daemon itself
  //   - plugin / MCP node children (.claude/plugins/cache/...) — they share the
  //     session's console, so injecting into them would double-deliver and spam
  //     non-TUI processes. Any process with a claude.exe ANCESTOR is dropped.
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$all = Get-CimInstance Win32_Process
$byId = @{}
foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }

$claudeExeIds = @{}
foreach ($p in $all) { if ($p.Name -eq 'claude.exe') { $claudeExeIds[[int]$p.ProcessId] = $true } }

function Has-ClaudeAncestor {
    param([int]$Id)
    $cur = $Id
    for ($d = 0; $d -lt 12; $d++) {
        $proc = $byId[$cur]
        if (-not $proc) { return $false }
        $par = [int]$proc.ParentProcessId
        if ($par -eq 0 -or -not $byId.ContainsKey($par)) { return $false }
        if ($claudeExeIds.ContainsKey($par)) { return $true }
        $cur = $par
    }
    return $false
}

foreach ($p in $all) {
    $name = $p.Name
    if ($name -ne 'claude.exe' -and $name -ne 'node.exe') { continue }
    $cmd = $p.CommandLine
    if (-not $cmd) { $cmd = '' }

    $isRoot = $false
    if ($name -eq 'claude.exe') {
        # native session root (its node/plugin children are excluded below)
        $isRoot = $true
    } elseif ($name -eq 'node.exe') {
        # node-based Claude Code TUI: the CLI main, NOT a plugin/MCP child
        $looksClaudeCli = $cmd -match '(?i)(@anthropic-ai[\\\\/]claude-code|[\\\\/]\.claude[\\\\/]local[\\\\/]|claude-code[\\\\/]cli\.js|[\\\\/]\.claude[\\\\/]cli\.js)'
        $isPlugin = $cmd -match '(?i)([\\\\/]plugins[\\\\/]|[\\\\/]mcp[\\\\/]|modelcontextprotocol)'
        $isDaemon = $cmd -match '(?i)(auto-resume|auto-claude-resume|console-inject|windows-delivery)'
        if ($looksClaudeCli -and -not $isPlugin -and -not $isDaemon -and -not (Has-ClaudeAncestor -Id ([int]$p.ProcessId))) {
            $isRoot = $true
        }
    }

    # Never target a process that descends from a claude.exe (plugin/MCP/tool child)
    if ($isRoot -and $name -eq 'node.exe' -and (Has-ClaudeAncestor -Id ([int]$p.ProcessId))) { $isRoot = $false }

    if ($isRoot) {
        $short = if ($cmd.Length -gt 100) { $cmd.Substring(0,100) } else { $cmd }
        Write-Output ("CLAUDE-PID\`t" + $p.ProcessId + "\`t" + $name + "\`t" + ($short -replace "\`t",' '))
    }
}
`;
  return runPowerShell(script, 15000).then(({ stdout }) => {
    const out = [];
    for (const line of (stdout || '').split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith('CLAUDE-PID\t')) continue;
      const [, pid, name, cmd] = t.split('\t');
      const n = parseInt(pid, 10);
      if (Number.isInteger(n)) out.push({ pid: n, name, cmd: cmd || '' });
    }
    log('debug', `Discovered ${out.length} Claude console PID(s): ${out.map((p) => p.pid).join(', ') || 'none'}`);
    return out;
  }).catch((err) => {
    log('debug', `Claude PID discovery failed: ${err.message}`);
    return [];
  });
}

/**
 * Build the PowerShell script that attaches to each target console and injects a
 * state-safe resume sequence as full-fidelity console key events.
 *
 * Each character is delivered as a key-DOWN + key-UP INPUT_RECORD pair carrying
 * wVirtualKeyCode (VkKeyScanW low byte), wVirtualScanCode (MapVirtualKeyW) and
 * SHIFT_PRESSED when the char requires shift — the current native claude.exe TUI
 * ignores UnicodeChar-only key-down records, so full fidelity is required to
 * submit text. Chars VkKeyScanW cannot map fall back to a UnicodeChar-only pair.
 *
 * Default sequence (per target PID):
 *   ESC → 300ms → Ctrl+U → 200ms → <text> → 150ms → Enter
 * A SINGLE ESC is used deliberately: double-ESC opens the rewind panel in current
 * Claude Code, where the trailing Enter can rewind a conversation.
 *
 * `opts.legacyMenuKey` reinstates an approximation of the old rate-limit-menu flow
 * for legacy CLIs: after the first ESC it types <menu>+Enter, settles, then ESC.
 *
 * @param {string} resumeText
 * @param {string} menuSelection
 * @param {{legacyMenuKey?: boolean}} [opts]
 * @returns {string} PowerShell script (reads -TargetPids "a,b,c")
 */
function buildConsoleInjectScript(resumeText, menuSelection = '1', opts = {}) {
  // PowerShell-escape for a single-quoted string literal.
  const esc = (s) => String(s).replace(/'/g, "''");
  const textEsc = esc(resumeText);
  const menuEsc = esc(menuSelection);
  const legacyMenuKey = !!(opts && opts.legacyMenuKey === true);

  // $menu is defined AND referenced only in the legacy flow — by default the
  // resume sequence never touches a menu digit (that rate-limit menu is gone).
  const menuVar = legacyMenuKey ? `$menu = '${menuEsc}'\n` : '';
  const legacyBlock = legacyMenuKey
    ? `
    # Legacy rate-limit menu flow (old CLIs only): pick digit, submit, settle, ESC.
    Send-Text -Handle $h -Str $menu; Send-Enter -Handle $h; Start-Sleep -Milliseconds 1000
    Send-Esc -Handle $h; Start-Sleep -Milliseconds 300`
    : '';

  return `
param([string]$TargetPids)
$ErrorActionPreference = 'Continue'
$sig = @"
using System;
using System.Runtime.InteropServices;
public class ARConsoleInject {
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint dwProcessId);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern short VkKeyScanW(char ch);
  [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);
  [StructLayout(LayoutKind.Explicit)] public struct INPUT_RECORD {
    [FieldOffset(0)] public ushort EventType;
    [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct KEY_EVENT_RECORD {
    public int bKeyDown; public ushort wRepeatCount; public ushort wVirtualKeyCode; public ushort wVirtualScanCode; public char UnicodeChar; public uint dwControlKeyState;
  }
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool WriteConsoleInputW(IntPtr hConsoleInput, INPUT_RECORD[] lpBuffer, uint nLength, out uint lpNumberOfEventsWritten);
}
"@
Add-Type -TypeDefinition $sig

$GENERIC_RW    = [uint32]3221225472   # GENERIC_READ | GENERIC_WRITE (0xC0000000)
$FILE_SHARE_RW = [uint32]3
$OPEN_EXISTING = [uint32]3
$SHIFT_PRESSED     = [uint32]0x0010   # dwControlKeyState: SHIFT is down
$LEFT_CTRL_PRESSED = [uint32]0x0008   # dwControlKeyState: left CTRL is down

# Append a key-DOWN and key-UP INPUT_RECORD pair for one key to $List.
function Add-KeyPair {
    param($List, [uint16]$Vk, [uint16]$Scan, [char]$Ch, [uint32]$CtrlState)
    $down = New-Object ARConsoleInject+INPUT_RECORD
    $down.EventType = 1
    $kd = New-Object ARConsoleInject+KEY_EVENT_RECORD
    $kd.bKeyDown = 1
    $kd.wRepeatCount = 1
    $kd.wVirtualKeyCode = $Vk
    $kd.wVirtualScanCode = $Scan
    $kd.UnicodeChar = $Ch
    $kd.dwControlKeyState = $CtrlState
    $down.KeyEvent = $kd
    $List.Add($down)

    $up = New-Object ARConsoleInject+INPUT_RECORD
    $up.EventType = 1
    $ku = New-Object ARConsoleInject+KEY_EVENT_RECORD
    $ku.bKeyDown = 0
    $ku.wRepeatCount = 1
    $ku.wVirtualKeyCode = $Vk
    $ku.wVirtualScanCode = $Scan
    $ku.UnicodeChar = $Ch
    $ku.dwControlKeyState = $CtrlState
    $up.KeyEvent = $ku
    $List.Add($up)
}

# Append a full-fidelity down/up pair for a text char, deriving VK/scan/shift from
# the active keyboard layout. Chars with no mapping fall back to UnicodeChar-only.
function Add-CharPair {
    param($List, [char]$Ch)
    $vkRaw = [ARConsoleInject]::VkKeyScanW($Ch)
    if ($vkRaw -eq -1) {
        Add-KeyPair -List $List -Vk ([uint16]0) -Scan ([uint16]0) -Ch $Ch -CtrlState ([uint32]0)
        return
    }
    $vk = [uint16]($vkRaw -band 0xFF)
    $shiftState = ($vkRaw -shr 8) -band 0xFF
    $ctrl = [uint32]0
    if (($shiftState -band 1) -ne 0) { $ctrl = $SHIFT_PRESSED }
    $scan = [uint16][ARConsoleInject]::MapVirtualKeyW([uint32]$vk, [uint32]0)
    Add-KeyPair -List $List -Vk $vk -Scan $scan -Ch $Ch -CtrlState $ctrl
}

# Flush a record list to the console input buffer in one WriteConsoleInput call.
function Send-Records {
    param([IntPtr]$Handle, $List)
    if ($List.Count -eq 0) { return }
    $arr = $List.ToArray()
    $written = 0
    [void][ARConsoleInject]::WriteConsoleInputW($Handle, $arr, [uint32]$arr.Length, [ref]$written)
}

function Send-Esc {
    param([IntPtr]$Handle)
    $scan = [uint16][ARConsoleInject]::MapVirtualKeyW([uint32]0x1B, [uint32]0)
    $list = New-Object 'System.Collections.Generic.List[ARConsoleInject+INPUT_RECORD]'
    Add-KeyPair -List $list -Vk ([uint16]0x1B) -Scan $scan -Ch ([char]27) -CtrlState ([uint32]0)
    Send-Records -Handle $Handle -List $list
}

function Send-Enter {
    param([IntPtr]$Handle)
    $scan = [uint16][ARConsoleInject]::MapVirtualKeyW([uint32]0x0D, [uint32]0)
    $list = New-Object 'System.Collections.Generic.List[ARConsoleInject+INPUT_RECORD]'
    Add-KeyPair -List $list -Vk ([uint16]0x0D) -Scan $scan -Ch ([char]13) -CtrlState ([uint32]0)
    Send-Records -Handle $Handle -List $list
}

function Send-CtrlU {
    param([IntPtr]$Handle)
    $scan = [uint16][ARConsoleInject]::MapVirtualKeyW([uint32]0x55, [uint32]0)
    $list = New-Object 'System.Collections.Generic.List[ARConsoleInject+INPUT_RECORD]'
    Add-KeyPair -List $list -Vk ([uint16]0x55) -Scan $scan -Ch ([char]21) -CtrlState $LEFT_CTRL_PRESSED
    Send-Records -Handle $Handle -List $list
}

function Send-Text {
    param([IntPtr]$Handle, [string]$Str)
    $list = New-Object 'System.Collections.Generic.List[ARConsoleInject+INPUT_RECORD]'
    foreach ($c in $Str.ToCharArray()) { Add-CharPair -List $list -Ch $c }
    Send-Records -Handle $Handle -List $list
}

${menuVar}$text = '${textEsc}'

$pids = @()
foreach ($x in ($TargetPids -split ',')) { $t = $x.Trim(); if ($t -ne '') { $pids += [uint32]$t } }

$delivered = 0
foreach ($targetPid in $pids) {
    [void][ARConsoleInject]::FreeConsole()
    if (-not [ARConsoleInject]::AttachConsole($targetPid)) {
        Write-Output ("INJECT-SKIP\`t" + $targetPid + "\`tattach-failed-" + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
        continue
    }
    $h = [ARConsoleInject]::CreateFileW("CONIN$", $GENERIC_RW, $FILE_SHARE_RW, [IntPtr]::Zero, $OPEN_EXISTING, 0, [IntPtr]::Zero)
    if ($h.ToInt64() -eq -1 -or $h -eq [IntPtr]::Zero) {
        Write-Output ("INJECT-SKIP\`t" + $targetPid + "\`tconin-failed-" + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
        [void][ARConsoleInject]::FreeConsole()
        continue
    }
    # State-safe resume sequence. A SINGLE ESC — never double: double-ESC opens the
    # rewind panel in current Claude Code and the trailing Enter can rewind the
    # conversation. Ctrl+U clears the line, then the prompt is typed and submitted.
    Send-Esc -Handle $h; Start-Sleep -Milliseconds 300${legacyBlock}
    Send-CtrlU -Handle $h; Start-Sleep -Milliseconds 200
    Send-Text -Handle $h -Str $text; Start-Sleep -Milliseconds 150
    Send-Enter -Handle $h
    [void][ARConsoleInject]::CloseHandle($h)
    [void][ARConsoleInject]::FreeConsole()
    $delivered++
    Write-Output ("INJECT-OK\`t" + $targetPid)
    Start-Sleep -Milliseconds 150
}
Write-Output ("INJECT-SUMMARY\`tdelivered=" + $delivered + "\`ttotal=" + $pids.Length)
`.trim();
}

/**
 * Run a PowerShell script string via a temp file. Returns { error, stdout, stderr }.
 * @param {string} script
 * @param {number} timeout
 * @param {string[]} [extraArgs] - appended after -File <tmp>
 */
function runPowerShell(script, timeout = 60000, extraArgs = []) {
  const tmp = path.join(os.tmpdir(), `ar-console-inject-${process.pid}-${Date.now()}.ps1`);
  fs.writeFileSync(tmp, script, 'utf8');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp, ...extraArgs],
      { timeout },
      (error, stdout, stderr) => {
        try { fs.unlinkSync(tmp); } catch (_) { /* best-effort cleanup */ }
        if (error && !stdout) return reject(error);
        resolve({ error, stdout, stderr });
      }
    );
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deliver the resume sequence to every running Claude session via console
 * injection. Works from the background daemon, locked or unlocked.
 *
 * Resilient to BUSY sessions: a Claude session that is actively generating (not
 * idle at the prompt) rejects `AttachConsole` with ERROR_ACCESS_DENIED (5), so a
 * single pass would silently miss it — the cause of "delivered to the first tabs
 * but not the busy one". We therefore re-target ONLY the still-missed PIDs across a
 * few attempts with backoff: idle sessions land on attempt 1, and a transiently
 * busy tab lands on a later attempt once it returns to the prompt. A PID that
 * already reported `INJECT-OK` is never re-injected, so no session is double-delivered.
 *
 * @param {Object} opts
 * @param {string} [opts.resumeText='continue']
 * @param {string} [opts.menuSelection='1']
 * @param {Function} [opts.log]
 * @param {number[]} [opts.pids] - explicit target PIDs (skips discovery; for tests)
 * @param {boolean} [opts.legacyMenuKey=false] - reinstate the old rate-limit-menu flow
 * @param {number} [opts.maxAttempts=6] - passes over the still-missed PIDs (busy → retry)
 * @param {number} [opts.retryDelayMs=2500] - backoff between passes (a busy tab needs time to idle)
 * @param {Function} [opts._run] - injectable PS runner (pids)=>Promise<{stdout}>; for tests
 * @returns {Promise<{success:boolean, delivered:number, total:number, pids:number[], deliveredPids:number[], missedPids:number[]}>}
 */
async function deliverResumeViaConsole(opts = {}) {
  const resumeText = opts.resumeText || 'continue';
  const menuSelection = opts.menuSelection || '1';
  const legacyMenuKey = opts.legacyMenuKey === true;
  const log = opts.log || (() => {});
  const maxAttempts = opts.maxAttempts != null ? opts.maxAttempts : 6;
  const retryDelayMs = opts.retryDelayMs != null ? opts.retryDelayMs : 2500;

  let targets = opts.pids;
  if (!targets) {
    targets = (await discoverClaudeConsolePids(log)).map((p) => p.pid);
  }
  if (!targets.length) {
    log('debug', 'No Claude console PIDs found for injection');
    return { success: false, delivered: 0, total: 0, pids: [], deliveredPids: [], missedPids: [] };
  }

  // Injectable runner so tests can drive the retry logic without spawning PowerShell.
  const run = opts._run || ((pids) => runPowerShell(
    buildConsoleInjectScript(resumeText, menuSelection, { legacyMenuKey }),
    60000,
    ['-TargetPids', pids.join(',')]
  ));

  const total = targets.length;
  const deliveredPids = new Set();
  const lastReason = new Map();
  let remaining = targets.slice();

  for (let attempt = 1; attempt <= maxAttempts && remaining.length; attempt++) {
    if (attempt > 1) {
      log('debug', `Console injection retry ${attempt}/${maxAttempts} for ${remaining.length} still-busy PID(s): ${remaining.join(', ')}`);
      await sleep(retryDelayMs);
    }
    let stdout = '';
    try {
      ({ stdout } = await run(remaining));
    } catch (err) {
      log('warning', `Console injection attempt ${attempt} failed: ${err.message}`);
      continue; // keep the same `remaining` and retry
    }
    for (const line of (stdout || '').split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('INJECT-OK\t')) {
        const pid = parseInt(t.split('\t')[1], 10);
        if (Number.isInteger(pid) && !deliveredPids.has(pid)) {
          deliveredPids.add(pid);
          log('success', `Injected resume into console of PID ${pid}`);
        }
      } else if (t.startsWith('INJECT-SKIP\t')) {
        const [, pid, reason] = t.split('\t');
        const n = parseInt(pid, 10);
        if (Number.isInteger(n)) lastReason.set(n, reason);
      }
    }
    // Re-target only PIDs that have NOT yet been delivered (never re-inject a hit).
    remaining = targets.filter((p) => !deliveredPids.has(p));
  }

  const missedPids = remaining;
  for (const pid of missedPids) {
    log('warning', `Console injection could not reach PID ${pid} after ${maxAttempts} attempts: ${lastReason.get(pid) || 'unknown'} (session busy?)`);
  }
  const delivered = deliveredPids.size;
  log('info', `Console injection: delivered=${delivered}/${total}${missedPids.length ? ` (missed ${missedPids.join(', ')})` : ''}`);
  return {
    success: delivered > 0,
    delivered,
    total,
    pids: targets,
    deliveredPids: [...deliveredPids],
    missedPids,
  };
}

module.exports = {
  discoverClaudeConsolePids,
  buildConsoleInjectScript,
  deliverResumeViaConsole,
};
