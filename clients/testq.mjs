/**
 * testq client for Node projects. Ask before you launch an engine.
 *
 * The canonical copy of this file lives in the testq repository
 * (`clients/testq.mjs`). Projects VENDOR it rather than importing
 * it across an absolute path, so a checkout stays self-contained and still
 * builds on a machine that has never heard of testq — where every call here
 * turns into a warning and the work goes ahead unqueued. Copy it in; if you
 * change it, change it here first.
 *
 * Client version 3 (2026-12-27): `solo`, `slot.solo()` and `soloBridge()`, for a
 * measurement that loads on a shared place and has the card to itself only
 * while it measures. Version 2 (2026-10-21): `slot.progress()` and
 * `stallSeconds`. A project on an older one queues exactly as before.
 *
 * Usage:
 *
 *   import { acquire } from './lib/testq.mjs';
 *   const slot = await acquire({
 *     script: 'capture.mjs', arg: 'warehouse', gpu: 1,
 *     size: seconds,              // how much work, so the estimate can scale
 *     maxSeconds: seconds + 240,  // past this, something has hung: stop
 *   });
 *   try { ...launch the engine... } finally { slot.release(process.exitCode ?? 0); }
 *
 * A job that can count its work says how far it has got, as often as is
 * convenient -- `slot.progress(done, total, 'scenarios')` -- and the page shows
 * the count, and the daemon judges it hung by the count standing still rather
 * than by its cpu. Once a job reports, it should keep reporting.
 *
 * A job that needs the card to itself, but not while it loads, says `solo` next
 * to booking all of it, and asks again when it is ready to measure:
 *
 *   const slot = await acquire({ script: 'perf.mjs', gpu: 99, solo: true, ... });
 *   const card = soloBridge(slot);
 *   spawn(GODOT, args, { env: { ...process.env, ...card.env } });
 *
 * and the engine signals through the files in TESTQ_SOLO_DIR (see soloBridge).
 * It must stop drawing before it asks and until it is answered.
 *
 * Give every job a `maxSeconds`. The bash harnesses wrap each engine in
 * `timeout`; nothing does that for a Node one, and an engine that finishes its
 * work and never exits then holds the GPU until somebody notices -- one did,
 * for two hours. With `maxSeconds` this file ends the run itself: it gives the
 * slot back, kills everything it started, and exits 124.
 *
 * A run whose starter is gone gives up. While queued, and again while it holds
 * a slot, this watches the process that started the harness (`process.ppid`).
 * When that is gone the ticket is cancelled -- a running job by the same path as
 * the page's button -- and the process exits 130: nobody is left to read the
 * result, and it holds a place in line that someone else needs. A harness that
 * was already orphaned when it began, or run with TESTQ_DETACHED=1, is left
 * alone.
 *
 * A job identical to one this worktree already has queued (same script, arg and
 * command line) is not queued twice: acquire() warns, naming the ticket that holds the
 * place, and exits 6.
 *
 * Environment: TESTQ=on|off|require, TESTQ_PORT, TESTQ_AUTOSTART=0|1, TESTQ_HOME,
 * TESTQ_DETACHED=1.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const PROTO = 1;
const CLIENT = 3;
// The most often a progress report goes over the wire. A caller may report on
// every unit of work; the rest are dropped here, except the last one.
const PROGRESS_EVERY_MS = 10000;
const PORT = Number(process.env.TESTQ_PORT || 43117);
const BASE = `http://127.0.0.1:${PORT}`;
const MODE = process.env.TESTQ || 'on';
const AUTOSTART = process.env.TESTQ_AUTOSTART !== '0';

/** A no-op slot, so callers never have to branch on whether queueing happened. */
const UNQUEUED = {
  queued: false,
  boxEngines: 0,
  slots: 0,
  release() {},
  progress() {},
  async solo() {
    return false;
  },
  async soloDone() {},
};

// How many times a job asks again after the daemon loses it before it stops
// asking and runs. See the wait loop in acquire.
const REQUEUE_LIMIT = 3;
// How often a harness that holds a slot looks to see whether its starter is
// still there.
const STARTER_CHECK_MS = 5000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const warn = (msg) => process.stderr.write(`!!! ${msg}\n`);
const say = (msg) => process.stderr.write(`[testq] ${msg}\n`);

function span(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return s < 90 ? `${s}s` : `${Math.round(s / 60)}m`;
}

/** "starts in ~12m", or "" when the daemon is too old to say. */
function startsIn(body) {
  if (body?.start_in_s == null) return '';
  return `starts in ${body.start_in_floor ? 'at least ' : '~'}${span(body.start_in_s)}`;
}

/**
 * Stop everything this process started, then this process. `taskkill /T` walks
 * the real parent links, which for a Node harness are intact: node, its
 * driver, the engine. The filter leaves this process out of it so that it can
 * exit with a code of its own choosing rather than taskkill's.
 */
function killOwnTree(code) {
  if (process.platform === 'win32') {
    spawnSync(
      'taskkill',
      ['/F', '/T', '/PID', String(process.pid), '/FI', `PID ne ${process.pid}`],
      { stdio: 'ignore', windowsHide: true },
    );
  }
  process.exit(code);
}

/**
 * Whether the process that started this harness is gone. Windows does not
 * re-parent an orphan, so `process.ppid` keeps naming the dead one and signal 0
 * asks the only question there is: does that pid still exist (EPERM says it
 * does). A parent that was not there to begin with was a deliberate detach, and
 * so is TESTQ_DETACHED=1: neither is ever reported gone.
 */
const STARTER = process.env.TESTQ_DETACHED === '1' ? 0 : process.ppid;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};
const startedAlive = STARTER > 1 && alive(STARTER);
export const starterGone = () => startedAlive && !alive(STARTER);

/**
 * While the job holds a slot: cancel it through the daemon if its starter goes
 * away, then end this process whether or not the daemon answered.
 */
function watchStarter(slot, ticket, job) {
  if (!startedAlive) return slot;
  const release = slot.release.bind(slot);
  const timer = setInterval(async () => {
    if (!starterGone()) return;
    warn(`the process that started ${job.script} is gone — cancelling it and giving the slot back`);
    slot.released = true;
    await post('cancel', { job: ticket, why: 'orphan' }, 60000);
    killOwnTree(130);
  }, STARTER_CHECK_MS);
  timer.unref();
  return Object.assign(slot, {
    async release(exitCode) {
      clearInterval(timer);
      return release(exitCode);
    },
  });
}

/**
 * The deadline. Runs whether or not there is a daemon, because a hung engine
 * is a hung engine either way -- so it is armed on the unqueued slot too.
 */
function withDeadline(slot, job) {
  const limit = Number(job.maxSeconds) || 0;
  if (limit <= 0) return slot;
  const release = slot.release.bind(slot);
  let left = limit * 1000;
  let since = 0;
  let timer = null;
  const arm = () => {
    since = Date.now();
    timer = setTimeout(async () => {
      warn(
        `${job.script} ${job.arg || ''} is still running after ${span(limit)}, ` +
          'its maxSeconds — killing it and giving the slot back (exit 124)',
      );
      await release(124);
      killOwnTree(124);
    }, left);
    // Not a reason to stay alive: a harness that has finished should exit.
    timer.unref();
  };
  arm();
  return Object.assign(slot, {
    /** Waiting for the card is queueing, and time spent queued is free. */
    stopClock() {
      clearTimeout(timer);
      left = Math.max(0, left - (Date.now() - since));
    },
    startClock: arm,
    async release(exitCode) {
      clearTimeout(timer);
      return release(exitCode);
    },
  });
}

/**
 * The same key the Python side computes, and it has to stay the same: `reap`
 * decides what scratch is stale by comparing these against the worktrees that
 * still exist, and a client that spells its own id differently looks deleted.
 *
 * Windows path, forward slashes, drive letter capitalised — the spelling the
 * engine itself reports, not the one Git-Bash prints.
 */
export function treeId(dir) {
  let native = resolve(dir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (native[1] === ':') native = native[0].toUpperCase() + native.slice(1);
  const digest = createHash('md5').update(native, 'utf8').digest('hex').slice(0, 6);
  return { id: `${basename(native)}-${digest}`, path: native };
}

async function post(path, body, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } catch {
    return { status: 0, body: {} };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Let an engine this job starts ask for the card itself. Spawn it with `env`
 * added to its environment, and it signals through files in TESTQ_SOLO_DIR,
 * numbered from 1 for each time it measures:
 *
 *   want-1   the engine: loaded, and drawing nothing until it is answered
 *   go-1     the answer: `1` the card is yours, `0` nobody could give it to you
 *   done-1   the engine: measured, others may draw again
 *
 * Files and not a line on stdout, because Godot's stdout reaches a pipe in
 * blocks: a line can sit in the engine for minutes. `alive` is touched every
 * few seconds, so an engine whose harness was killed can stop waiting.
 *
 * `asked()` is how often it asked. A measurement that never did was made
 * beside other windows, and its harness should fail it.
 */
export function soloBridge(slot) {
  const dir = mkdtempSync(join(tmpdir(), 'testq-solo-'));
  const put = (name, text) => {
    writeFileSync(join(dir, `${name}.tmp`), text);
    renameSync(join(dir, `${name}.tmp`), join(dir, name));
  };
  let turn = 1;
  let asked = 0;
  let busy = false;
  let beat = 0;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (Date.now() - beat > 5000) {
        beat = Date.now();
        put('alive', String(beat));
      }
      if (asked < turn && existsSync(join(dir, `want-${turn}`))) {
        asked = turn;
        const keepalive = setInterval(() => put('alive', String(Date.now())), 5000);
        const alone = await slot.solo().finally(() => clearInterval(keepalive));
        put(`go-${turn}`, alone ? '1' : '0');
      }
      if (asked === turn && existsSync(join(dir, `done-${turn}`))) {
        await slot.soloDone();
        turn += 1;
      }
    } catch (error) {
      if (existsSync(dir)) warn(`the solo bridge: ${error.message}`);
    } finally {
      busy = false;
    }
  }, 100);
  const stop = () => {
    clearInterval(timer);
    rmSync(dir, { recursive: true, force: true });
  };
  const release = slot.release.bind(slot);
  slot.release = async (exitCode) => {
    stop();
    return release(exitCode);
  };
  return { env: { TESTQ_SOLO_DIR: dir }, asked: () => asked, stop };
}

async function up() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    return (await fetch(`${BASE}/healthz`, { signal: controller.signal })).ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Where testq.py is, if it is anywhere. Only needed to START a daemon — a
 * daemon someone else already started is reached over HTTP and this never runs.
 */
function findDaemon() {
  const candidates = [
    process.env.TESTQ_PY,
    process.env.TESTQ_HOME && join(process.env.TESTQ_HOME, 'testq.py'),
    // The conventional home next to the shared Godot binary. Projects sit at
    // <projects>/<name>, worktrees at <projects>/<name>/.claude/worktrees/<x>,
    // so walk up from here until a sibling _tools/testq turns up.
    ...(function* () {
      let dir = process.cwd();
      for (let i = 0; i < 6; i += 1) {
        yield join(dir, '_tools', 'testq', 'testq.py');
        const parent = resolve(dir, '..');
        if (parent === dir) return;
        dir = parent;
      }
    })(),
  ];
  return candidates.find((p) => p && existsSync(p)) || null;
}

async function startDaemon() {
  const py = findDaemon();
  if (!py) return false;
  await new Promise((done) => {
    const child = spawn('python', [py, 'start', '--port', String(PORT)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => done());
    child.on('close', () => done());
  });
  return up();
}

/**
 * Book capacity for one script invocation and return a handle to give it back.
 *
 * The unit is the invocation, never the engine process: a job that needs two
 * engines alive at once would deadlock against a per-process semaphore.
 *
 * @param {object} job
 * @param {string} job.script    what to call this in the UI, e.g. 'capture-warehouse.mjs'
 * @param {string} [job.arg]     the interesting argument, e.g. a scene name
 * @param {string} [job.project] registry key, for estimates and reap
 * @param {string} [job.treePath] the checkout this runs in (default: cwd)
 * @param {number} [job.slots]   CPU slots, of eight on this box
 * @param {number} [job.slotsMin] the narrowest this can run on, for a job
 *   whose engine count FOLLOWS the width it is granted and for no other: the
 *   daemon may grant anything from here up to `slots` when starting narrow
 *   answers sooner. Read the width back from `slot.slots` and launch that
 *   many engines. It is 0 when nobody said (unqueued): use what you asked for.
 * @param {number} [job.gpu]     1 if it opens a window
 *   (three fit at once); the `capacity.gpu` in /state, or anything above it, for
 *   the card to itself — a frame time you mean to quote
 * @param {boolean} [job.solo]   with the whole card booked in `gpu`: this job
 *   will ask for the card with `slot.solo()` once it has loaded, and may load
 *   beside other windows until then. A daemon too old to know books it whole.
 * @param {number} [job.engines] engines alive at once
 * @param {boolean} [job.exclusive] wants a quiet box (timing measurements)
 * @param {string[]} [job.mutexes]  named exclusions, e.g. ['ports:27015']
 * @param {number} [job.etaSeconds] override the estimate
 * @param {number} [job.size]       how much work this is, in whatever the job
 *   counts in — seconds to record, scenarios to shoot. The estimate is fitted
 *   to it, so a ten-minute capture stops being scheduled as a 48-second one.
 * @param {number} [job.maxSeconds] the longest this may run once it starts.
 *   Enforced here (see withDeadline) and, with a job waiting, by the daemon.
 * @param {boolean} [job.idleOk]    a window that is meant to sit there; the
 *   daemon will not take it for a hang. maxSeconds still applies.
 * @param {number} [job.stallSeconds] for a job that reports progress: how
 *   long its count may stand still before it is taken for hung (default 900).
 */
export async function acquire(job, requeues = 0) {
  if (MODE === 'off') return withDeadline({ ...UNQUEUED }, job);

  if (!(await up()) && !(AUTOSTART && (await startDaemon()))) {
    if (MODE === 'require') {
      warn('testq is not running and TESTQ=require — refusing to run unqueued');
      process.exit(3);
    }
    // Deliberate: infrastructure that can stop you testing is worse than the
    // contention it was built to prevent.
    warn('testq unavailable — running UNQUEUED; wall-clock assertions may flake');
    return withDeadline({ ...UNQUEUED }, job);
  }

  const tree = treeId(job.treePath || process.cwd());
  const request = await post(
    'acquire',
    {
      proto: PROTO,
      project: job.project || '',
      tree_id: tree.id,
      tree_path: tree.path,
      script: job.script,
      arg: job.arg || '',
      cmdline: process.argv.slice(2).join(' '),
      slots: job.slots ?? 1,
      slots_min: job.slotsMin ?? 0,
      gpu: job.gpu ?? 0,
      solo: job.solo ? 1 : 0,
      engines: job.engines ?? 1,
      exclusive: Boolean(job.exclusive),
      mutexes: job.mutexes || [],
      eta_s: job.etaSeconds ?? null,
      size: job.size ?? null,
      max_s: job.maxSeconds ?? null,
      idle_ok: Boolean(job.idleOk),
      dedupe: 1,
      stall_s: job.stallSeconds ?? null,
      client: CLIENT,
      winpid: process.pid,
    },
    10000,
  );

  if (request.status === 409 && request.body?.error === 'proto') {
    warn('the testq daemon is older than this client — running UNQUEUED.');
    warn(`    Upgrade it with: ${request.body.hint || 'testq start --restart'}`);
    return withDeadline({ ...UNQUEUED }, job);
  }
  if (request.body?.duplicate) {
    // Asked for a job this worktree already has queued. Not queued twice: two
    // copies of one job is what a caller that lost track of its first does,
    // and the second only makes the first wait longer.
    const held = request.body.existing;
    warn(
      `this exact job (${job.script} ${job.arg || ''}) is already queued from this worktree ` +
        `as ${held}, position ${request.body.position || '?'} — not queueing a second.`,
    );
    warn(
      `    If ${held} is not yours to wait on (another agent's, or a dead one's): ` +
        `python testq.py cancel ${held}   and run this again.`,
    );
    process.stdout.write(`=== RESULT: FAIL (exit 6) -- duplicate of ${held} queued from this tree ===
`);
    process.exit(6);
  }
  const ticket = request.body?.ticket;
  if (!ticket) {
    warn('testq gave no ticket — running UNQUEUED');
    return withDeadline({ ...UNQUEUED }, job);
  }
  // Left for this worktree by the daemon: today, that its last run was killed
  // there and why. The run it is about could not be told; it was dead.
  if (request.body.note) warn(request.body.note);

  // boxEngines: how many engines this box is committed to carrying while we
  // run, ours included, as the daemon saw it at the grant. 0 means unknown --
  // unqueued, or a daemon too old to send it. A caller timing anything against
  // the wall clock should assert only at 1, and treat 0 as "assert anyway":
  // infrastructure that silently drops assertions is worse than the flake.
  // The deadline is armed here, at the grant: time spent queued is free.
  const lease = (body) =>
    watchStarter(withDeadline(
      {
        queued: true,
        released: false,
        boxEngines: Number(body?.box_engines ?? body?.lease?.box_engines ?? 0),
        slots: Number(body?.slots ?? body?.lease?.slots ?? 0),
        async release(exitCode) {
          if (this.released) return;
          this.released = true;
          await post('release', { lease: ticket, exit_code: exitCode ?? 0 }, 5000);
        },
        /**
         * Wait for the card to itself. The caller has loaded, has STOPPED
         * drawing, and draws nothing until this returns: that is what lets
         * two jobs wait here without waiting for each other. True once it is
         * alone, false when nobody could arrange it.
         */
        async solo() {
          this.stopClock?.();
          try {
            const asked = Date.now();
            let misses = 0;
            for (let polls = 0; !this.released; polls += 1) {
              const poll = await post('solo', { lease: ticket }, 40000);
              if (poll.status === 200) {
                misses = 0;
                if (poll.body.solo) {
                  if (polls) say(`the card is ours after ${span((Date.now() - asked) / 1000)}`);
                  return true;
                }
                if (!polls) say('loaded — waiting for the card to itself');
                continue;
              }
              if (poll.status === 404) {
                // Older than this step: it read the booking as the whole card.
                if (poll.body.error === 'no such path') return true;
                warn('testq no longer knows this job — measuring WITHOUT the card to itself');
                return false;
              }
              misses += 1;
              if (misses >= 5) {
                warn('testq stopped answering — measuring WITHOUT the card to itself');
                return false;
              }
              await sleep(2000);
            }
            return false;
          } finally {
            this.startClock?.();
          }
        },
        /** Measured: others may draw again. */
        async soloDone() {
          if (!this.released) await post('solo', { lease: ticket, done: 1 }, 5000);
        },
        progressAt: 0,
        /**
         * How far through its work this job is: `done` of `total` (0 when
         * nobody knows the total), counted in `unit`. Never waits and never
         * throws; at most one request in PROGRESS_EVERY_MS goes out.
         */
        progress(done, total = 0, unit = '') {
          if (this.released) return;
          const at = Date.now();
          if (done !== total && at - this.progressAt < PROGRESS_EVERY_MS) return;
          this.progressAt = at;
          post('progress', { lease: ticket, done, total, unit }, 3000);
        },
      },
      job,
    ), ticket, job);

  if (request.body.granted) return lease(request.body);

  say(
    `the box is busy — queued at position ${request.body.position || '?'} ` +
      `(${request.body.blocked_on || 'waiting'}).`,
  );
  say(`nothing has launched yet; watch ${BASE.replace('127.0.0.1', 'localhost')}/`);
  if (request.body.resumed_s) {
    say(`picked up the place of the same job queued ${span(request.body.resumed_s)} ago`);
  }
  if (startsIn(request.body)) {
    say(`${startsIn(request.body)}.`);
    if (request.body.start_in_s > 240) {
      // Said once, to whoever started this with a clock running on it. Being
      // killed in the queue is survivable now, but only by asking again.
      say(
        'if your command will time out before then, run it in the background; ' +
          'a job killed while queued keeps its place for 15 minutes if it asks again.',
      );
    }
  }

  // A daemon that has lost this ticket has been restarted, and a restart is
  // exactly when everything queued is told so in the same second. Running
  // unqueued on that news put the whole queue on the box at once, which is
  // the one thing the queue is for preventing — so ask again, the way the
  // bash client does. The new ticket picks up this one's waiting time if the
  // daemon is the same one, and acquire() itself falls back to running
  // unqueued if there is no daemon left to ask.
  const requeue = (why) => {
    if (requeues >= REQUEUE_LIMIT) {
      warn(`${why} ${requeues + 1} times — running UNQUEUED`);
      return withDeadline({ ...UNQUEUED }, job);
    }
    say(`${why} — re-queueing`);
    return acquire(job, requeues + 1);
  };

  const startedWaiting = Date.now();
  let misses = 0;
  for (;;) {
    if (starterGone()) {
      // Whatever started this is gone, so nobody will read the result and the
      // place in line is someone else's to have.
      await post('cancel', { job: ticket, why: 'orphan' }, 10000);
      warn('the process that started this is gone — left the testq queue');
      process.exit(130);
    }
    const poll = await post('wait', { ticket }, 40000);
    if (poll.status !== 200) {
      misses += 1;
      if (misses >= 3) return requeue('the daemon stopped answering');
      await sleep(2000);
      continue;
    }
    misses = 0;
    const waited = Math.round((Date.now() - startedWaiting) / 1000);
    if (poll.body.granted) {
      say(`got the box after ${waited}s — starting`);
      return lease(poll.body);
    }
    if (poll.body.cancelled) {
      warn('cancelled from the testq page before it started');
      process.exit(130);
    }
    if (poll.body.unknown) return requeue('the daemon forgot this ticket');
    const starts = startsIn(poll.body);
    say(
      `still queued at position ${poll.body.position || '?'} after ${waited}s — ` +
        `${poll.body.blocked_on || 'waiting'}${starts ? `, ${starts}` : ''}`,
    );
  }
}
