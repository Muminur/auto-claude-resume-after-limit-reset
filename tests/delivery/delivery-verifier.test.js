/**
 * Tests for the delivery verifier — proof-of-arrival for resume injection.
 *
 * These build REAL temp project dirs + JSONL transcripts under os.tmpdir(), mutate
 * them the way Claude Code would (appending user/assistant turns), and assert that
 * snapshotTranscripts() and waitForLandedResumes() detect a landed resume without
 * false positives. Each test gets its own mkdtemp dir and its own fresh snapshot so
 * no state leaks between cases.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  snapshotTranscripts,
  waitForLandedResumes,
} = require('../../src/delivery/delivery-verifier');

// --- fixture helpers --------------------------------------------------------

const tmpDirs = [];

/** A fresh projects dir with one encoded-cwd session dir, unique per call. */
function makeProjectsDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-proj-'));
  tmpDirs.push(root);
  const sessionDir = path.join(root, 'L--some-encoded-cwd');
  fs.mkdirSync(sessionDir, { recursive: true });
  return { root, sessionDir };
}

function userLine(text, timestamp) {
  const obj = { type: 'user', message: { role: 'user', content: text } };
  if (timestamp !== undefined) obj.timestamp = timestamp;
  return JSON.stringify(obj) + '\n';
}

function userLineBlocks(blocks, timestamp) {
  const obj = { type: 'user', message: { role: 'user', content: blocks } };
  if (timestamp !== undefined) obj.timestamp = timestamp;
  return JSON.stringify(obj) + '\n';
}

function assistantLine(text, timestamp) {
  const obj = {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
  if (timestamp !== undefined) obj.timestamp = timestamp;
  return JSON.stringify(obj) + '\n';
}

/** A non-message event line (no `message`), like Claude Code writes. */
function eventLine(type) {
  return JSON.stringify({ type, leafUuid: 'x' }) + '\n';
}

function writeFile(p, content) {
  fs.writeFileSync(p, content);
}

function appendFile(p, content) {
  fs.appendFileSync(p, content);
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

// --- snapshotTranscripts ----------------------------------------------------

describe('snapshotTranscripts', () => {
  test('returns a Map of jsonl path -> byte size (one level of session nesting)', () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess-1.jsonl');
    const content = eventLine('summary') + userLine('hello there');
    writeFile(file, content);

    const snap = snapshotTranscripts(root);

    expect(snap).toBeInstanceOf(Map);
    expect(snap.has(file)).toBe(true);
    expect(snap.get(file)).toBe(Buffer.byteLength(content, 'utf8'));
  });

  test('excludes files whose mtime is older than maxAgeDays', () => {
    const { root, sessionDir } = makeProjectsDir();
    const fresh = path.join(sessionDir, 'fresh.jsonl');
    const stale = path.join(sessionDir, 'stale.jsonl');
    writeFile(fresh, userLine('recent'));
    writeFile(stale, userLine('ancient'));

    // Age the stale file to 30 days ago (after writing, so the write does not
    // reset the mtime we just set).
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, thirtyDaysAgo, thirtyDaysAgo);

    const snap = snapshotTranscripts(root, 14);

    expect(snap.has(fresh)).toBe(true);
    expect(snap.has(stale)).toBe(false);
  });

  test('returns an empty Map (never throws) when projectsDir does not exist', () => {
    const missing = path.join(os.tmpdir(), 'dv-does-not-exist-' + Date.now());
    let snap;
    expect(() => {
      snap = snapshotTranscripts(missing);
    }).not.toThrow();
    expect(snap).toBeInstanceOf(Map);
    expect(snap.size).toBe(0);
  });
});

// --- waitForLandedResumes ---------------------------------------------------

describe('waitForLandedResumes', () => {
  const NONCE = 'resume-nonce-7f3a';

  test('(a) no file changes -> landed 0', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('old content') + eventLine('mode'));
    const snapshot = snapshotTranscripts(root);
    const sentAt = Date.now();

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 300,
      pollMs: 50,
    });

    expect(res.landed).toBe(0);
    expect(res.paths).toEqual([]);
  });

  test('(b) a matching user line appended -> landed 1, with correct path', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('earlier turn') + '');
    const snapshot = snapshotTranscripts(root);
    // Path-key identity: the snapshot must key on exactly the path we built.
    expect(snapshot.has(file)).toBe(true);

    const sentAt = Date.now();
    appendFile(file, userLine(NONCE, new Date(sentAt).toISOString()));

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 1000,
      pollMs: 50,
    });

    expect(res.landed).toBe(1);
    expect(res.paths).toEqual([file]);
  });

  test('(c) only an assistant line appended -> landed 0', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('earlier turn'));
    const snapshot = snapshotTranscripts(root);

    const sentAt = Date.now();
    // Assistant line even CONTAINS the nonce — must still not count (wrong type).
    appendFile(file, assistantLine(NONCE, new Date(sentAt).toISOString()));

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 300,
      pollMs: 50,
    });

    expect(res.landed).toBe(0);
  });

  test('(d) a brand-new file (not in snapshot) with a matching user line -> landed 1', async () => {
    const { root, sessionDir } = makeProjectsDir();
    // Snapshot taken BEFORE the file exists.
    const snapshot = snapshotTranscripts(root);
    const sentAt = Date.now();

    const newFile = path.join(sessionDir, 'brand-new.jsonl');
    writeFile(newFile, userLine(NONCE, new Date(sentAt).toISOString()));

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 1000,
      pollMs: 50,
    });

    expect(res.landed).toBe(1);
    expect(res.paths).toEqual([newFile]);
  });

  test('(e) user line with content as array-of-blocks containing the nonce -> landed 1', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('earlier'));
    const snapshot = snapshotTranscripts(root);

    const sentAt = Date.now();
    appendFile(
      file,
      userLineBlocks(
        [
          { type: 'text', text: 'prefix ' },
          { type: 'text', text: NONCE },
        ],
        new Date(sentAt).toISOString()
      )
    );

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 1000,
      pollMs: 50,
    });

    expect(res.landed).toBe(1);
  });

  test('(f) resolves early once landed >= expected, well before the timeout', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('earlier'));
    const snapshot = snapshotTranscripts(root);

    const sentAt = Date.now();
    // Already landed before we call — initial scan should resolve immediately.
    appendFile(file, userLine(NONCE, new Date(sentAt).toISOString()));

    const start = Date.now();
    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 10000,
      pollMs: 2000,
    });
    const elapsed = Date.now() - start;

    expect(res.landed).toBe(1);
    // If it waited even one poll interval this would be >= 2000ms.
    expect(elapsed).toBeLessThan(1000);
  });

  test('(g) a matching user line whose timestamp is far BEFORE sentAt is NOT counted', async () => {
    const { root, sessionDir } = makeProjectsDir();
    // New file so the append-offset guard does not hide it — the timestamp guard
    // is what must reject this line.
    const snapshot = snapshotTranscripts(root);
    const sentAt = Date.now();

    const file = path.join(sessionDir, 'old-ts.jsonl');
    const oldTs = new Date(sentAt - 60 * 60 * 1000).toISOString(); // 1 hour before
    writeFile(file, userLine(NONCE, oldTs));

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 300,
      pollMs: 50,
    });

    expect(res.landed).toBe(0);
  });

  test('detects a landing that arrives mid-wait (exercises the poll loop, not just the initial scan)', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('earlier'));
    const snapshot = snapshotTranscripts(root);
    const sentAt = Date.now();

    // Append AFTER the wait has started so only a post-sleep scan can find it.
    const timer = setTimeout(() => {
      appendFile(file, userLine(NONCE, new Date().toISOString()));
    }, 120);

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 3000,
      pollMs: 50,
    });
    clearTimeout(timer);

    expect(res.landed).toBe(1);
    expect(res.paths).toEqual([file]);
  });

  test('a user line with a missing timestamp but matching appended text still counts', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('earlier'));
    const snapshot = snapshotTranscripts(root);
    const sentAt = Date.now();

    appendFile(file, userLine(NONCE)); // no timestamp field at all

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 1000,
      pollMs: 50,
    });

    expect(res.landed).toBe(1);
  });

  test('counts a file only once even when several appended user lines match (dedupe by path)', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('earlier'));
    const snapshot = snapshotTranscripts(root);
    const sentAt = Date.now();
    const ts = new Date(sentAt).toISOString();

    appendFile(file, userLine(NONCE, ts) + userLine(NONCE, ts) + userLine(NONCE, ts));

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 5, // never reachable — proves it does not double-count
      timeoutMs: 300,
      pollMs: 50,
    });

    expect(res.landed).toBe(1);
    expect(res.paths).toEqual([file]);
  });

  test('skips corrupt/partial JSON lines and still detects a valid landed resume', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const file = path.join(sessionDir, 'sess.jsonl');
    writeFile(file, userLine('earlier'));
    const snapshot = snapshotTranscripts(root);
    const sentAt = Date.now();

    appendFile(
      file,
      '{not valid json at all\n' +
        eventLine('ai-title') +
        userLine(NONCE, new Date(sentAt).toISOString())
    );

    const res = await waitForLandedResumes({
      projectsDir: root,
      snapshot,
      resumeText: NONCE,
      sentAt,
      expected: 1,
      timeoutMs: 1000,
      pollMs: 50,
    });

    expect(res.landed).toBe(1);
  });

  test('never throws when a snapshotted file has since been deleted (unreadable -> skipped)', async () => {
    const { root, sessionDir } = makeProjectsDir();
    const gone = path.join(sessionDir, 'gone.jsonl');
    const kept = path.join(sessionDir, 'kept.jsonl');
    writeFile(gone, userLine('will be deleted'));
    writeFile(kept, userLine('earlier'));
    const snapshot = snapshotTranscripts(root);
    const sentAt = Date.now();

    // Delete one snapshotted file, land the resume in the other.
    fs.rmSync(gone, { force: true });
    appendFile(kept, userLine(NONCE, new Date(sentAt).toISOString()));

    let res;
    await expect(
      (async () => {
        res = await waitForLandedResumes({
          projectsDir: root,
          snapshot,
          resumeText: NONCE,
          sentAt,
          expected: 1,
          timeoutMs: 1000,
          pollMs: 50,
        });
      })()
    ).resolves.not.toThrow();

    expect(res.landed).toBe(1);
    expect(res.paths).toEqual([kept]);
  });

  test('handles a missing snapshot / missing projectsDir gracefully (landed 0, no throw)', async () => {
    const missing = path.join(os.tmpdir(), 'dv-missing-' + Date.now());
    let res;
    await expect(
      (async () => {
        res = await waitForLandedResumes({
          projectsDir: missing,
          snapshot: undefined,
          resumeText: NONCE,
          sentAt: Date.now(),
          expected: 1,
          timeoutMs: 150,
          pollMs: 50,
        });
      })()
    ).resolves.not.toThrow();
    expect(res.landed).toBe(0);
    expect(res.paths).toEqual([]);
  });
});
