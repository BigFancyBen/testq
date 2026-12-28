# testq

**Stop losing hours to test failures that nobody caused.**

Put a dozen AI agents to work on one computer and they all run their tests at
the same moment. The machine chokes, tests fail for reasons that are in
nobody's code, and people and agents alike burn time chasing bugs that were
never there. testq makes every run take its turn.

![The testq page: five jobs running across two projects, five queued with the reason each is waiting and roughly when it starts, and a recent run the queue killed because it had hung](docs/page.png)

<sub>The live view of the machine: what is running, what is waiting, and why.</sub>

### The problem

- **An overloaded machine fails tests that are fine.** And the failure looks
  identical to a real one. Nothing in the log says "the box was busy".
- **Those false alarms are expensive.** Someone has to investigate each one.
  Several of ours made it into pull requests before anybody realised the code
  had never been broken.
- **More agents make it worse, not better.** Each one believes it has the
  machine to itself, so every agent you add makes all the others less reliable.
- **No single project can fix it.** The crowding comes from all of them at
  once, and none of them can see the others.

### What testq gives you

- **Results you can believe.** A test runs on the machine it was written for,
  so a failure means the code is wrong and a pass means it is right.
- **Work that finishes sooner.** Taking turns beat piling on: the same test
  suite ran 1.6× faster once nothing else was allowed to crowd it.
- **No waiting in the dark.** Anything queued is told its place in line, what
  it is waiting for and roughly when it will start.
- **One stuck job cannot hold everyone up.** A run that has frozen while
  others wait behind it is cleared out, and its owner is told what happened.
- **Upgrades that interrupt nobody.** A new version takes over from the old
  one mid-flight. Running jobs carry on and the line keeps its order.
- **Nothing to set up.** One file, no installation. It starts itself the first
  time it is needed, and if it is ever unavailable the work goes ahead anyway.

### In one sentence, for engineers

A small daemon holds the machine's slots, and every script that launches a
Godot engine — test suites, screenshot and clip harnesses, captures — asks it
for one first. It belongs to no project, because the contention does not
either.

```mermaid
flowchart LR
  subgraph game["game repo"]
    A["main checkout<br/>run_test_par.sh"]
    B["worktree: hats<br/>run_test.sh physics"]
    C["worktree: netcode<br/>run_mp.sh"]
  end
  subgraph app["another project"]
    D["worktree: mk64<br/>capture.mjs"]
  end
  A & B & C & D -- "acquire" --> Q{{"testq daemon<br/>8 slots · 3 GPU windows"}}
  Q -- "granted: launch now" --> R["Godot engines<br/>on the box"]
  Q -. "queued: position, reason, start time" .-> W["waits before<br/>launching anything"]
  Q --- P["page · tray icon · testq.db history"]
```

## What it needs

- **Windows only.** Processes are read through Win32 and the tray icon is
  PowerShell.
- **Godot 4**, spotted by image name (`TESTQ_GODOT_MATCH`).
- **Python 3, standard library only.** The Node client needs Node 18 or later.
- **Built for one machine and published as it is.** The default capacity
  (`CAPACITY` near the top of `testq.py`: eight slots, three windows on the GPU)
  is sized for a 16-core box with one card. Say your own in `config.json`
  (below).

The examples throughout name `mfrs`, a Godot game, and `prognosticator`, a DJ
visuals app. They are the two private projects this was built for, and their
run scripts (`run_test.sh`, `run_lib.sh`, `capture-warehouse.mjs` and the rest)
are not in this repository. Read them as worked examples of what a client looks
like, not as things to go and find.

## Why

There is one box, one GPU that takes three windows at a time, and eight slots'
worth of admission — a slot being
"a job's fair share of the machine", not a measured engine ceiling. (It was
four, on mfrs's finding that six and eight shards ran 1.5–1.7× slower than
four; retaken under the queue on a quiet box, that measurement did not
survive — eight shards run the same suite 1.6× faster than four, and the old
slowdown was neighbouring worktrees, which is this tool's whole thesis. The
box is 16 cores and 24 threads. mfrs's `run_test_par.sh` books a slot a shard up to
the capacity it reads from `/state`, so its default eight shards are the whole
box; a booking wider than the box is clamped to it.) Against the eight slots there are
several projects and a couple of dozen worktrees, each of which thinks it is
alone on the machine.

Two sessions starting `run_test_par.sh 4` in the same minute put eight engines
on a box neither of them measured, and everything that asserts against the wall clock starts
flipping: the generation budget, `Sfx.warm()`, and above all `run_mp.sh`, whose
whole verdict is a clock-skew measurement between two live processes. Those
failures read exactly like real ones. Several of them have reached pull
requests.

The scripts were already safe against *collision* — OS-assigned ports, output
directories keyed on the checkout, scratch keyed on the invocation. None of
that helps with *contention*. This is the missing half: a daemon holds the
slots and the run scripts ask before they launch.

**It sits outside every project because the contention does.** A warehouse
capture in the DJ app and a physics suite in the game are two engines on one
box, and neither repo can see the other's. A queue living inside one of them can
only manage half the load — and the half it cannot see is exactly where the
damage came from: prognosticator's capture script used to clear the box with
`taskkill /IM Godot....exe`, which killed every engine in every mfrs worktree
too, and at that end it read as a crashed test run with no error in it.

## Install

Clone it; there is nothing else to install, and the daemon autostarts the first
time a client asks for it.

    git clone https://github.com/BigFancyBen/testq.git

A client only has to find `testq.py` when it is the one starting the daemon.
The Node client looks at `TESTQ_PY`, then for a `_tools/testq/testq.py` beside
any directory above the one it was run from — so cloning into
`<projects>/_tools/testq` works with no configuration, and anywhere else works
with `TESTQ_PY` set.

    python testq.py start             # usually unnecessary
    python testq.py start --restart   # after editing testq.py; interrupts nothing
    python testq.py status
    python testq.py stats --days 7
    python testq.py cancel JOB... | --tree NAME
    python testq.py stop [--force]
    python testq.py tray              # pin the icon up (it appears by itself)
    python testq.py reap              # delete scratch of deleted worktrees
    python -m unittest discover tests # the queue's own tests; starts nothing

State, the history database and the daemon's own snapshot live in
`%LOCALAPPDATA%\testq\`. `TESTQ_HOME` overrides. (A machine that ran the tool
under its first name has them in `%LOCALAPPDATA%\mfrs-testq\`; the next `start`
moves that directory across, history and all. See "History" at the end.)

The daemon listens on 127.0.0.1 only, and refuses any request that does not
come from this machine's own clients or its own page: a `Host` that is not
loopback, or an `Origin` that is not the daemon's. That second half is for the
browser — without it any website open on the machine could POST to `/cancel`.
There is no authentication beyond that, so every local user and process can
queue and cancel.

## Using it from a project

The client is the whole integration: ask before launching an engine, give the
slot back afterwards.

**Node** — vendor `clients/testq.mjs` into the project (the note at the top of
that file says why it is copied rather than imported across an absolute path):

```js
import { acquire } from './lib/testq.mjs';

const slot = await acquire({
  project: 'prognosticator',        // key into projects.json, optional
  script: 'capture-warehouse.mjs',  // what to call this on the page
  arg: 'warehouse',
  treePath: ROOT,                   // the checkout, for the worktree column
  gpu: 1,                           // it opens a window
  engines: 1,
  size: seconds,                    // how much work, so the estimate scales
  maxSeconds: seconds + 240,        // past this it has hung: stop
});
// ...launch the engine...
await slot.release(exitCode);
```

**Give every Node job a `maxSeconds`.** The bash harnesses wrap each engine in
`timeout`; nothing does that for a Node one, and an engine that finishes its
work and never exits then holds the GPU until somebody notices. With
`maxSeconds` the client ends the run itself, daemon or no daemon: it gives the
slot back, kills everything it started, and exits 124. The daemon enforces the
same number as a backstop (see "A run that hangs is killed" below).

Six optional fields say things only the job knows:

| Field (Node / wire) | Meaning |
|---|---|
| `size` / `size` | How much work this is, in whatever the job counts in — seconds to record, scenarios to shoot. The estimate is fitted to it. |
| `maxSeconds` / `max_s` | The longest this may run once it starts. |
| `idleOk` / `idle_ok` | A window that is meant to sit there. It will not be taken for a hang; `maxSeconds` still applies. |
| `solo` / `solo` | With the whole card booked in `gpu`: it loads on a shared place and asks for the card to itself when it is ready to measure. See "A measurement that loads first". |
| `slotsMin` / `slots_min` | The narrowest a job can run on, for one whose engine count follows the width it is granted. See "Flexible width". |
| `stallSeconds` / `stall_s` | For a job that reports progress: how long its count may stand still before it is taken for hung. Default 900. |

**A job that can count its work should say how far it has got**, as often as
is convenient:

```js
slot.progress(done, total, 'scenarios');   // never waits, never throws
```

The page then shows "212 / 3,104 rows" with the bar driven by it and a time
left off the job's own pace, and the daemon judges the job by that count
instead of by its cpu: a count that has not moved for `stallSeconds` with
somebody waiting is a hang, and a count that moves is never killed as one
(see "A run that hangs is killed" below). So once a job reports, it should
keep reporting. The client sends at most one report in ten seconds and
always the last one, so it is fine to call on every unit of work. `total` is
`0` when nobody knows it.

### A measurement that loads first

A run that quotes a frame time needs the card to itself, and booking the whole
card for it holds everybody else out while the engine loads its scene: 5 to
20 s of a 35 to 80 s run, on the CPU, with the card at about 18%. So it can
book the card whole, say `solo`, load beside other windows, and ask for the
card when it is ready:

```js
const slot = await acquire({ script: 'perf.mjs', gpu: 99, solo: true, maxSeconds: 300 });
const card = soloBridge(slot);
const engine = spawn(GODOT, args, { env: { ...process.env, ...card.env } });
// ...when it has exited:
if (!card.asked()) fail('it measured beside other windows');
await slot.release(code);
```

The engine signals through files in `TESTQ_SOLO_DIR`, numbered from 1 for each
time it measures: it writes `want-1` once it has loaded, waits for `go-1`
(`1`: the card is yours; `0`: nobody could arrange it), and writes `done-1`
when it has measured. Then `want-2`, for another. `alive` is touched every few
seconds, so an engine whose harness was killed can stop waiting. Files, because
a line on Godot's stdout can sit in its buffer for minutes. A harness that
draws nothing through an engine calls `slot.solo()` and `slot.soloDone()`
itself. In bash: `--gpu "$(testq_box_gpus)" --solo`, then
`testq_solo_bridge`, or `testq_solo` and `testq_solo_done`.

**The engine must draw nothing from `want` to `go`.** Blocking its main thread
does that. It is the whole of why two loaded jobs, each on a shared place and
each wanting the card, cannot lock each other out: one that is waiting is in
nobody's way, so the daemon waits only for the windows that are drawing, and
then gives the card to the waiting ones in the order they asked. No new window
starts meanwhile. The wait is charged as queueing: not to `maxSeconds`, not to
the estimate, and a stopped engine is not taken for a hung one.

A daemon from before this reads the booking as the whole card, and the client
takes its 404 for a yes. So a job may send `solo` whatever daemon is running.

**Bash** — vendor `clients/testq.sh` the same way and source it:

```bash
. "$(dirname "${BASH_SOURCE[0]}")/testq.sh"
trap 'testq_release $?' EXIT
testq_acquire --arg "$WHICH" --cpu 1 --engines 1      # --gpu 1 if it opens a window
timeout 1500 "$GODOT" --headless --path "$PROJ" -- --test="$WHICH"
```

The flags are the same fields (`--cpu`, `--min-cpu`, `--gpu`, `--engines`,
`--exclusive`, `--mutex`, `--size`, `--max`, `--idle-ok`, `--stall`,
`--project`); the file's header lists them. The grant comes back in
`$TESTQ_SLOTS` and `$TESTQ_BOX_ENGINES`. Put the `timeout` round each engine
and never round the script, so that time spent queued is charged to nothing.
Progress is `testq_progress DONE [TOTAL] [UNIT]`, rate-limited the same way
and sent in the background. **Do not count lines in the engine's log for
it**: Godot's stdout reaches a pipe in blocks, so a count read off `tee`'s
file stands still for minutes and then jumps. Have the engine write
`done total` to a small file the script names in the environment, and
forward that from a background loop — Oathkeep's `run_test.sh` and
`tests/selftest.gd` (`OATH_PROGRESS_FILE`) are a worked example.

Anything else speaks the protocol directly, all JSON, and the two clients
are the reference for what to send:

| Request | Body | Reply |
|---|---|---|
| `POST /acquire` | the job (above) | a ticket, and `granted` or where it is queued |
| `POST /wait` | `ticket` | long-polls up to 25 s: granted, or still queued |
| `POST /progress` | `lease`, `done`, `total`, `unit` | `{"progress": 1}`; 404 for a lease it does not have |
| `POST /solo` | `lease`, or `lease` and `done` | long-polls up to 25 s: `{"solo": 1}` once the job has the card to itself, else `0`; `done` gives it back |
| `POST /release` | `lease`, `exit_code` | `{"released": …}` |
| `GET /state` | — | everything the page shows |

`/progress` is newer than `PROTO` 1 and is not a bump: a daemon older than it
answers 404, and both clients send it and forget it. Read the reply's `granted` **field**. A client that looks
for the word `true` anywhere after the word `granted` — which is what the
first bash client did, in thirty checkouts — takes a queued reply for a grant
the day that reply grows a second yes-or-no, and runs on top of whatever it
was queued behind. It did, three hundred times a day, and those runs were
most of the "engines outside the queue" the daemon was docking slots for. So
the daemon now keeps `true` out of every reply that is not a grant (its
yes-or-no fields are `1` and `0` there), and there is a test that holds it to
that.

The one rule in either language: acquire BEFORE any engine starts, including an
import pass, and give the slot back when the last engine exits. A run that has
to wait says so:

    [testq] the box is busy -- queued at position 2 (waiting for the GPU).
    [testq] nothing has launched yet; watch http://localhost:43117/
    [testq] starts in ~12m.
    [testq] if your command will time out before then, run it in the background; ...
    [testq] got the box after 704s -- starting

**The start time is rough, and it is there so you can decide.** It is one line
of arithmetic over the estimates already on the tickets ahead. Anything ahead
with no estimate turns it into "at least", and a job waiting on a mutex or on
engines the queue did not start gets no figure at all, because nobody has one.

**A ticket outlives its client, briefly.** A command with a ten-minute timeout
in a twenty-minute queue used to lose its place and start again at the back —
or give up and run outside the queue, which is worse for everybody. Now the
same job (worktree, script, arg) asking again within fifteen minutes gets its
waiting time back, which is what orders the queue and what ages a ticket to the
front. Two live copies of one job are still two jobs.

**A restart of the daemon loses nobody's place, because it is not a restart.**
`start --restart` starts the new daemon beside the old one and the old one
hands it everything: the running jobs, the queue with every ticket under the
id its client is polling for, and the listening socket itself, duplicated into
the new process. The port is never closed. A long poll in flight comes back
"still queued", the client asks again as it always does, and the daemon that
answers is the new one; a run that asks for a slot in the middle waits a few
hundred milliseconds in the socket's backlog and is answered. No process the
queue started is touched, and no client needs to know — the wire is what it
was. If any step fails the old daemon carries on and `start` says so.

It used to stop one daemon and start another. Running jobs came through that,
but the queue was forgotten and every client asked again, and for the second
or two with nothing on the port a run that asked either started a daemon of
its own from whatever copy of `testq.py` it could find or ran unqueued. With
a dozen agents relying on the queue, changing this file meant picking a moment.
That path is still there for the two cases that need it: a daemon that has
died (the places are saved with the leases and handed back the same way a dead
client's is), and the one restart that replaces a daemon from before this,
which cannot hand over and wants `--force` if it has live jobs.

### What the grant tells you back

A granted slot carries the number of engines this box is committed to carrying
while you run, yours included: `slot.boxEngines` in Node, `$TESTQ_BOX_ENGINES`
in bash, which `run_lib.sh` exports into the environment so the engine itself
can read it with `OS.get_environment()`. It is `0` when nobody can say —
unqueued, `TESTQ=off`, or a daemon too old to send the field.

It exists for wall-clock assertions, and it answers a different question from
"did the queue overload the box". A `run_test_par.sh 4` is granted the whole
machine and is *still* four engines deep in its own shards — mfrs's sound-bank
load budget failed at 577 ms exactly that way, with the queue having granted
correctly and nothing else on the box. The queue was right and the measurement
was worthless. So a test that times anything should assert only at `1`, and
should treat `0` as assert-anyway: infrastructure that silently drops
assertions is worse than the flake it would be dodging.

The number is fixed at the grant, which makes it a floor rather than a promise
— a one-slot job can still be joined later by whatever the three free slots
allow. The cases that cannot be joined, a job booking every slot or an
exclusive one, are exact. A run that knows its own engine count should raise
the floor itself rather than trust the grant for it, the way `run_test_par.sh`
does, because that number holds even with no daemon running at all.

A slot that is never released is not leaked. The daemon tracks each client by
(pid, creation time) and reclaims a dead one's slots within about five seconds,
so a script killed outright — or one whose failure path calls `exit` — costs the
queue nothing. Release explicitly anyway when you can: it is immediate, and it
records the exit code.

## Practices for clients

The box is shared by every worktree of every project, so what one client does
costs everyone's queue time. These are the habits that keep it moving, most
of them learned the hard way:

- **Keep the per-change run small.** The queue's biggest wait is not
  scheduling, it is a rigid hour-long full suite booked by every worktree for
  every push. Tier the tests: a change-scoped selection while working and
  before a PR, the full suite on the main branch now and then (oathkeep:
  `run_test.sh changed` gates a PR, `all` does not).
- **Go wide flexibly, not rigidly.** Work that divides (suites, shards,
  scenarios) should send `slots_min` and launch as many engines as it is
  granted. Starting narrow when the box is busy beats waiting for four free
  slots at once, and the daemon does that arithmetic for you.
- **The cheapest job is the one never queued.** Cache verdicts in the client,
  keyed by a hash of what the run loads, and share the cache across worktrees:
  a suite that passed on the same files in another tree has passed here.
  (oathkeep: `tests/test_cache.py`.)
- **Report progress.** `testq_progress done total` (or a progress file the
  wrapper forwards) is how the page tells a slow run from a hung one, and a
  long job that says nothing looks hung to every agent reading the page.
- **Time nothing on a shared box.** A wall-clock assertion means something
  only at `TESTQ_BOX_ENGINES` = 1. A limit that must hold elsewhere scales
  with that number, and a sharded run counts its own sibling shards.
- **Stop the engine, not just the wrapper.** Killing a wrapper script (an
  agent's "stop task", a closed terminal) can leave its Godot running: the
  daemon reclaims the slot when the client dies, but the orphaned engine keeps
  its CPU and shows up as unmanaged load. Find it by its `--path` and end it.
  A wrapper that starts engines in the background should kill them in its
  exit trap.
- **Never put your own `timeout` around a queued script.** It counts the queue
  wait too, and kills the client before it releases (see "What to tell the
  agents").
- **One kind of work per arg.** Estimates are the history of (script, arg);
  an arg that means different amounts of work on different days (a diff-driven
  selection) estimates badly. Declare `size` when you know it.

## Adding a project

The queue only knows about the engines that ask it. One harness that launches
Godot without asking is load every other project's tests are measured against
and cannot see, so the whole of the integration is making sure nothing does:

1. **Vendor a client** — `clients/testq.mjs` or `clients/testq.sh` — into the
   project. Copy it; do not import it across an absolute path.
2. **Every script that starts an engine acquires first**, before an import
   pass too, and releases when its last engine exits. One invocation is one
   job, however many engines it runs: say how many in `engines`.
3. **Book what it uses.** One slot a headless engine. `gpu: 1` if it opens a
   window. `exclusive` only for a measurement between live processes. A
   mutex for anything two runs must not do at once — a fixed port, a shared
   output directory.
4. **Give it a deadline**: `maxSeconds` in Node, a `timeout` round each engine
   in bash.
5. **No bare engine commands in the docs.** If a README or a tool's header
   says `godot --headless --script …`, that is what gets pasted, and it runs
   outside the queue for as long as it likes. Give one-off runs a wrapper that
   acquires, and document the wrapper.
6. **Do not teach `TESTQ=off`.** It is for debugging the queue itself. A
   headless suite does not need it to "stay off the GPU queue": a job that
   books no `gpu` is never in the GPU line.
7. **Report progress** if the run can count its work — test rows, scenarios,
   frames. It is what lets the page say a slow run is still working, and the
   daemon tell it from a hung one.
8. Optionally register the project in `projects.json` (below), for estimates
   on a new worktree's first run and for `reap`.

### Client versions

The clients carry a version, sent as `client` with every acquire. A project
on an older one keeps queueing exactly as it did; re-vendor to get what came
after it.

| Version | What it added |
|---|---|
| 1 | everything up to October 2026 (no version field: the daemon reads it as 0) |
| 2 | progress (`testq_progress`, `slot.progress()`) and `--stall` / `stallSeconds`; 2026-10-21 |
| 3 | `solo`: `soloBridge()` / `testq_solo_bridge`, `slot.solo()` / `testq_solo`; 2026-12-27 |

Check it with `python testq.py status` while the project's suite runs: the job
should be a `RUN` line, and there should be no `OUT` line for its worktree.
`OUT` is an engine the queue did not start, by worktree — which is the list of
what is still to be brought in.

### What to tell the agents

Most runs on this box are started by an agent reading the project's
`CLAUDE.md`, so that file is where the rules have to be. Something like:

```markdown
## Running Godot

Every engine run on this machine goes through testq (`../_tools/testq`, page
at http://localhost:43117/). The run scripts ask it for a slot themselves.

- Start engines only through the project's run scripts. Never launch `godot`
  directly and never set `TESTQ=off`: an engine outside the queue slows every
  other worktree's tests and makes their timing failures look real.
- A run may print `[testq] queued at position N … starts in ~12m`. That is
  normal. Nothing has launched yet; do not cancel it and try another way.
- If the wait is longer than your command's timeout, run it in the
  background. A job killed while queued keeps its place for 15 minutes if the
  same command is run again.
- Do not kill Godot by image name (`taskkill /IM`). Other worktrees' runs are
  the same image.
- `python ../_tools/testq/testq.py status` shows what is running and queued.
```

## The page

**<http://localhost:43117/>** is the point of the thing: what is running, in
which project and worktree, for how long against its estimate; what is queued,
what it is waiting for and roughly when it starts; the engines running outside
the queue, **by worktree**; and the last fifty jobs with their exit codes — a
job the queue killed itself shows there in red, as `killed: stalled` or
`killed: overran`. Each row has a cancel button that really does
stop the work (see below). `python testq.py status` is the same thing in the
terminal.

**A running job says whether it is working.** That was the one question the
page could not answer: on 21 October a suite with a 41-minute estimate sat at
53 minutes and the only way to tell it was fine was to read its Godot's cpu
time out of WMI twice, a minute apart. Now the State column says it:

- `working`, for a job whose reported count moved in the last two minutes,
  and `no progress 6m of 15m00s` once it has stood still — amber, then red
  past half its stall window.
- For a job that reports nothing, the cores its shell and its worktree's
  engines burned over the last ten seconds, off the process table the daemon
  reads anyway: `busy 1.0 cpu` from half a core, `quiet 0.0 cpu` under a
  tenth, and `light 0.2 cpu` between — a test awaiting frames idles there, and
  so does a hung window, so a job that stays there is one to watch. Once a
  late job is being watched for a hang it says `idle 4m` instead, as before.

The Progress column is driven by the job's count when it reports one —
`2,310 / 3,104 rows · ~9m left`, the time left off its own pace so far — and
by its estimate when it does not. **The estimate is the one for the box as it
is now**: a job running beside five engines whose history was measured beside
one says `~55m, busy box`, and hovering on it gives both numbers. `status`
prints the same on each `RUN` line:

    RUN   accountability-idler-towntop   run_test.sh all   53m10s / 57m24s   J9671  busy box, was ~40m57s, 2,310 / 3,104 rows, working

## The history database

Every finished job is written to `testq.db` in the runtime directory, a SQLite
file with one `runs` table: which worktree, which script and argument, how long
it ran, how long it waited, how it exited, and the most engines the box was
carrying while it ran (`observed_max_procs`) and on average (`load_avg`, from
October 2026; it is what busy-box estimates compare against). It survives daemon restarts, worktree deletions and
reboots, so it accumulates across sessions.

    python testq.py stats --days 7 [--tree NAME]

gives engine hours, time lost to queueing and **what the queueing was for**,
per-job medians and worst cases, per-worktree totals, and — the useful one — a list of jobs that *sometimes*
pass and sometimes do not, which is the expensive kind of problem here and
easy to miss one run at a time.

The by-job rows end with **when the job last passed**, over the whole history
rather than the window: `run_test.sh all` was 11 runs and none passed, and the
row said only "6 failed, 5 cancelled/lost". The ends that are not the job's own
verdict are now told apart -- `cancelled` (stopped from the page or `testq
cancel`), `orphaned` (cancelled by its own client because its starter had gone),
`left the queue` (never started), `lost mid-run` (the client vanished; the
daemon cannot tell a kill from a crash) and `killed by the daemon` (stalled or
overran) -- with a line under the table saying what each means.

Each row's `waited_on` is its queued seconds by reason, as JSON: `gpu` behind
another window, `slots` with every slot taken, `outside` for engines the queue
did not start, `ahead` for a free slot being held for a job in front, `quiet`
for an exclusive job waiting on the box to empty, `mutex`, and `away` for the
gap in a ticket whose client died and came back. It is there because a week of
history once said jobs had queued for 120 hours and could not say that most of
it was not behind another job at all. `daemon.log` gets a line naming the
worktrees whenever outside engines start holding a job up.

It is a plain SQLite file, so anything can read it:

```sql
-- is the suite getting slower on this branch?
SELECT date(finished,'unixepoch','localtime') d, COUNT(*) n, AVG(dur_s)
FROM runs WHERE script='run_test_par.sh' AND verdict='released'
GROUP BY d ORDER BY d;
```

The medians here are also what the queue schedules with: shortest-job-first
needs an estimate, and for anything with no `weights-*.json` entry — `run_mp`,
clips, screenshots, captures, or any worktree that has not yet run the full
suite — the estimate is the median of that job's last three runs in this
worktree, one being enough, or else of the last three anywhere. It is made
again for every waiting job of the same name when one of them finishes. Both
rules came from a day of one-off tools: seven of `probe.gd` were asked for in a
minute, waited an hour, and were scheduled as eleven seconds each on the word
of another worktree's `probe.gd` while the first of them took ninety. More than
a quarter of that day's GPU jobs had an estimate over three times too short,
and with these rules an eighth. A job that sends its own `eta_s` keeps it.

That key — script and arg — is wrong for any job whose arg is not what decides
how long it takes. `capture-warehouse.mjs warehouse` is 48 s recording thirty
seconds and ten minutes recording five hundred. So a job with a **size** is
estimated from a straight line through that script's recent runs of the same
kind: a fixed cost plus so much a unit. The size is whatever the client sends
in `size`, or the leading number of an arg written like `148 scenarios`. Two
or more runs at exactly this size win over the line. And a job nothing else can
estimate gets the median of its script with any argument, which is rough and
still better than sorting behind everything: more than a quarter of all jobs
used to arrive with no estimate at all.

An older JSONL history file is imported once on first start and renamed to
`history.jsonl.imported`; nothing measured is thrown away.

## projects.json

Optional, in the runtime directory. Everything in it is a convenience: a project
that registers nothing still queues correctly, and still gets estimates once it
has run the same job twice.

```json
{
  "mfrs": {
    "root": "C:/Users/dev/Documents/projects/mfrs",
    "userdata": "%APPDATA%/Godot/app_userdata/Middle Fork River Slop",
    "scratch": "%TEMP%/mfrs",
    "scratch_subdirs": ["clips", "shots"],
    "weights": "test"
  },
  "prognosticator": { "root": "C:/Users/dev/Documents/projects/prognosticator" }
}
```

`userdata` + `weights` point at a directory of `weights-<TREE_ID>.json` files —
the tag → milliseconds map a suite publishes — which is what lets a brand new
worktree get a real estimate before it has any history of its own. `root`,
`scratch` and `scratch_subdirs` are what `reap` walks, and it only ever looks at
directories a project has named: a reaper that guesses where scratch lives is a
reaper that deletes somebody's work.

## config.json

Optional, in the runtime directory. It is how a machine that is not the one
this was sized for says how big it is:

```json
{ "capacity": { "cpu": 6, "gpu": 2 } }   // a smaller card says so
```

`cpu` is the number of slots and `gpu` the number of windows the card takes at
once; either may be left out, and `gpu` may be `0`. `gpu_max` is how many
windows free video memory may raise that to and `gpu_window_mb` what one window
costs (5 and 1600 when nothing is said; a file that says `gpu` and not
`gpu_max` means that number and no more). It is read when a daemon
starts, so apply a change with `python testq.py start --restart`, which
interrupts nothing. Clients need no change: they read the capacity from
`/state`. A number that makes no sense is ignored, with a line in
`daemon.log`, and the default stands.

It is a file and not an environment variable because the daemon is started by
whichever client asks first, in that client's environment, and the size of the
box should not depend on which worktree got there.

## The tray icon

![The five states of the tray icon: grey idle, blue running, amber waiting, purple unmanaged, red failed](docs/tray-icons.png)

**There is nothing to start.** The icon appears in the notification area
whenever the box is busy — any project, any worktree, whether the run was
started by you or by an agent — and takes itself away again a minute and a half
after the queue goes quiet. Any project's first `acquire` starts the daemon, and
the daemon raises the icon.

Hover for a one-line summary, left-click to open the page, right-click for the
running and queued jobs in full. The icon itself is the status: grey idle, blue
running, amber something waiting, purple engines on the box that the queue did
not start, red if the last job to finish did not pass. The linger after the
queue empties is what leaves that red dot on screen long enough to be read.

**A balloon is for a run that never got to give a verdict**: one the queue
killed, or one whose engine crashed (an NTSTATUS exit such as `0xC0000005`, or
a `SIGSEGV` through bash). A test that fails does not raise one. It did, and
with agents iterating in a dozen worktrees that was 482 balloons in a day,
nearly all of them a test correctly saying no to a change still being worked
on — its owner already had the output, and the handful that were an engine
dying were lost among them. The page names the same runs `crashed: access violation`
where it used to say `exit 3221225477`.

Windows 11 files new icons under the overflow chevron by default. Drag it onto
the taskbar to see it without opening the chevron — Windows remembers that
per-icon, so it holds for the ones raised on later runs too.

Unmanaged engines deliberately do not keep the icon up. An editor left open all
afternoon is an engine the queue did not start, and pinning a permanent icon on
that would make it furniture again — it still turns the icon purple while
something else is running.

    python testq.py tray          # pin it up permanently
    python testq.py tray --stop   # and take it down again

is there for when you want it up regardless: an icon asked for by hand stays
until it is dismissed, which is also true of "Hide this icon" on its menu —
dismiss it mid-run and it stays gone until the queue has gone quiet and come
back. There is no need for a `shell:startup` shortcut.

It is a PowerShell script (`tray.ps1`) using the tray API Windows already has,
not an Electron app. Everything the tray needs to do — sit in the overflow
area, stay out of the way, open on click, summarise on hover — is native
behaviour, and Electron would have added a couple of hundred megabytes of Node
and a second long-running process to a tool whose selling point is that it
installs nothing. It opens the same page either way.

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `TESTQ` | `on` | `off` bypasses the queue entirely; `require` fails rather than run unqueued |
| `TESTQ_PORT` | `43117` | outside 27015–27022, which mfrs's `run_shots.sh ui` photographs |
| `TESTQ_AUTOSTART` | `1` | `0` to never spawn a daemon |
| `TESTQ_HOME` | — | runtime directory override |
| `TESTQ_PY` | — | path to `testq.py`, if a Node client's autostart cannot find it |
| `TESTQ_GODOT_MATCH` | `godot_v4` | image-name fragment used to spot engines |
| `TESTQ_DETACHED` | — | `1`: this run may outlive whatever started it (see above) |

Use `TESTQ=require` when a number has to be trustworthy — a performance
measurement you intend to quote. Use `TESTQ=off` when the queue itself is what
you are debugging.

## What each job books

The unit is the **script invocation**, never the engine process: `run_mp` needs
two engines alive at once and `run_test_par` wants N, so a per-process
semaphore of size one would deadlock both on the first call.

| Job | CPU | GPU | Engines | Notes |
|---|---|---|---|---|
| mfrs `run_test.sh` | 1 | – | 1 | |
| mfrs `run_test_par.sh N` | 2–min(N,8), flexible | – | = granted width | see "Flexible width" below |
| mfrs `run_mp.sh` | **all** | **all** | 2 | exclusive: its verdict is only meaningful on a quiet box |
| mfrs `run_shots.sh` | 1 | 1 | 1 | windowed; `ui` also takes the `ports:27015` mutex |
| mfrs `run_clip.sh` | 1 | 1 | 1 | takes `clip:<tree>:<scenario>`, closing the same-scenario frame-dir race |
| mfrs `run_perf.sh` | 1 | **all** | 1 | frame times it means to quote: no second window on the card |
| mfrs `run_attach.sh` | – | – | – | no engine, never queued |
| prognosticator `capture-warehouse.mjs` | 1 | 1 | 1 | windowed; releases when the engine exits, not when ffmpeg does |
| prognosticator `godot-export-web.js` | 1 | – | 1 | two headless passes, one after the other |
| oathkeep `run_test.sh <one selector>` | 1 | – | 1 | |
| oathkeep `run_test.sh all` (or several selectors) | 1–4, flexible | – | = granted width | `SHARDS`, default 4; whole suites dealt out by last-run seconds |

Queue order is **shortest first**, estimated from the `weights-<tree>.json` a
suite writes, so a twenty-second tagged slice does not sit behind two
eleven-minute suites. Nothing starves: a job that has waited longer than
`max(600 s, 2× its own estimate)` ages to the front (600 s flat for a job with
no estimate yet), and while a large job is at the head its unmet slots are
reserved so a stream of small ones cannot keep it out. A job blocked only on
the GPU reserves no slot — whoever holds the GPU hands a slot back with it —
and neither does anything further back in the GPU line, so CPU-only work goes
past all of it.

**A free window is not left idle behind CPU-only work.** Shots and clips book
one slot *and* one window. Shortest-first puts them behind every short
CPU-only job, and each slot that frees goes to whichever of those sorts first:
with the slots all taken, a window can sit empty for as long as short CPU work
keeps arriving. So when a window is free and a windowed job behind would fit
but for the slot a CPU-only job is about to take, that job is held for one pass
and the slot falls to the windowed one (`gpu_hold`; the page says "waiting for
a slot kept for a windowed job"). It is a hold, not a reservation, so it
starves nobody: a job that has aged is never held, and neither is a wide job
that is accruing slots under a reservation -- that reservation already took
what was free, and the last slot it needs is not for a window to take. Only the
first windowed job behind is asked: if it cannot take the window (a measurement
waiting for all of them, a mutex), nothing behind it can, and the hold is off. With no
window free, or when both fit, nothing changes.

**A short job goes ahead of a head that is still collecting (backfill).** A
wide job at the head reserves the slots it needs, and everything behind it
used to wait even when it could never matter: on 2026-10-21 the box showed
`7/8 cpu  0/3 gpu`, a four-slot `run_test.sh` was collecting at the head, and
eight one-slot shots (about two minutes each, with estimates) sat 10-40
minutes behind it, with a slot and all three windows idle. The head could not
start before the seven running leases ended (about 1000 s), and a shot is gone
in 120. So a job behind a reserving head starts now if it fits in what is free
right now **and** cannot delay the head: either its estimate ends before the
moment the head can start (when enough running leases are estimated to end to
give it its slots: that is 1000 s here, the shot's 120 s fits), or it takes
only slots the head will not need even then (a lease of five slots ending
leaves the four-slot head three spare, so a one-slot job may sit in one
indefinitely). The head loses nothing: by the time its slots are free, the
backfilled job's slot is free too, or was never one of the head's.

It errs on the side of the head. A job with no estimate backfills only into
spare slots, never into one the head is waiting for (it could run for hours).
A running lease with no estimate counts as ending in 15 s, not in twenty-three
days, so it does not make the head's wait look long enough to slip a job under.
Nothing backfills into the drain for an exclusive job, an exclusive job never
backfills, a mutex that is held or reserved still blocks, and a job that has
aged is no different from before. A GPU the head is not booking is free to
windowed jobs; one it is booking is already held back. The same windows-first
rule as above applies: if a CPU-only job and a windowed one could both
backfill, the window is not left idle for the CPU job. A backfilled job's row on
the page says `backfilled`, and its reason reads "backfilled: started early in a
slot the job ahead is still collecting; it will be done before that job can
start".

### Flexible width

A multi-slot job used to be lumpy: four slots have to be free *at once*, so a
parallel suite behind two long one-slot jobs sat waiting while two slots
idled. A job may now send `slots_min` alongside `slots` — "this is what I
want, this is what I can run on" — and the daemon will grant anything between
when starting narrow answers sooner than waiting for the full width. The
comparison is closed-form, because a flexible job is promising its total work
is fixed and divides across whatever width it gets: work `W` at granted width
`G` finishes at `W/G`; waiting `T` for the full `N` finishes at `T + W/N`.
Two slots freeing in thirty seconds still beat starting narrow, and the
arithmetic is why no shrink fires in that case.

The contract: a flexible job's **engine count follows the granted width**.
The client reads the width back (`$TESTQ_SLOTS` in bash, `slot.slots` in
Node) and launches exactly that many engines — `run_test_par.sh` picks its
shard count off the grant. A job whose engine count is fixed must never send
`slots_min`.

A flexible job's history estimate is its **work**, not its wall time: the
median of seconds × slots granted over its recent runs, divided by the width
it asks for now. So a project that moves a suite from one engine to four is
estimated from its old runs at a quarter of their length, rather than four
times too long until the old runs age out, and `try_shrink` weighs the right
amount of work. A rigid job always gets its width, so for it this is the plain
median.

## Design notes worth knowing

**It never launches or pools a Godot process.** A warm engine would show up in
`run_mp`'s stray count and condemn every multiplayer run to INCONCLUSIVE
forever.

**The box is read straight from the kernel.** Counting engines used to be
`tasklist`, and reading their command lines PowerShell and WMI: a second
apiece, and on a loaded box WMI answers "Call cancelled" for minutes at a time.
For those minutes the daemon counted no engines on a box carrying eight —
the wrong direction to be wrong in, since it is what tells `run_mp` the box is
quiet. It is now a Toolhelp snapshot and two reads of each engine's own memory
(its command line and its working directory, which no Windows API reports), in
about 25 ms. A look that fails keeps the last count instead of reading as zero.
A parent pid is also checked against creation times, so a recycled number
cannot put a stranger under a job's shell.

**Engines it did not grant still count.** Worktrees without the client, and the
editor, are real load. The daemon counts what is actually on the box, subtracts
what it granted, and docks capacity by the difference (debounced over two
samples) — past the first four, and never below two slots. The eight slots
are a policy on a sixteen-core box, so the first few outside engines are paid
for out of the cores the policy leaves spare; docking one for one was the
queue's largest cost, three fifths of all queueing being jobs that waited with
slots free on paper, and twice it left the box empty for most of an hour
granting nothing. The floor is so that a crowd of them slows the queue and
cannot stop it, since a job that times out in a stopped queue gets run outside
it. `STRAY_FREE` and `STRAY_FLOOR`, beside `CAPACITY`. A run is still told
about every one of them in `boxEngines`, and an exclusive job still wants
none. That one rule also stops a restarted daemon from overgranting on top
of the previous one's orphans, and it is why the page can show "2 unmanaged
engines".

**An exclusive job gives them five minutes, and the box is not emptied for
it meanwhile.** `run_mp` wants no other engine at all, and an engine the queue
did not start is not the queue's to wait out — so it holds out for a quiet box
for `EXCLUSIVE_STRAY_PATIENCE` and then runs anyway, leaving the verdict to
`run_mp`'s own INCONCLUSIVE. That was the intent from the start and it did not
work: the fit was tested against capacity already docked by the stray, an
exclusive job needs all of it, so with one working engine outside the queue it
never fitted and the patience was never reached. It sat at the head reserving
every slot for as long as the stray lived; sixteen `run_mp` in nineteen gave
up in the queue. Now the test is "no running job and nothing held for a ticket
ahead", and while the five minutes run the job reserves nothing — it cannot
start before they are up, so other work goes past it, and the box drains for
it from the moment the strays leave or its patience does.

**Unless they are doing nothing.** An outside engine that has burned under a
tenth of a core for two minutes is listed as idle and docks no slot; it counts
again on the first reading that shows it working. Twenty-three headless probes
that finished their scripts and never exited once docked every slot on the box
and held their own session's queued jobs for sixteen minutes. The daemon does
not kill them — they are not its to kill — it only stops waiting for them.

**Three windows share the card, and a measurement books all of it.** GPU
capacity was one, and it was the worst line on the box: over a week GPU jobs
ran for 17 hours and queued for 44, 34 of those behind another window. It was
raised to two, and on 2026-10-21 (24 h: 629 runs, 35.2 h of box time, 11.1 h
queued -- 9.2 h for a CPU slot, 1.6 h behind another window) the card still
read under 10% busy while the CPU sat near 80%. It was a quarter busy with
three windowed engines up; what a window costs is about 1.6 GB of its 12, so
three is 4.8 GB, which fits beside a desktop that already holds several. A shot
or a fixed-fps clip does not care who else is drawing. A job that does —
`run_perf.sh`, anything quoting a frame time — sends `gpu` equal to the
capacity in `/state`, and an ask for more than there is is clamped to all of
it. Prognosticator's live captures (`capture-warehouse.mjs`, `runLiveEngine`)
record against a wall-clock beat feed and book one: a second window can cost
them recorder frame rate, which they report and assemble at, not correctness.

**The card takes turns.** A measurement needs the card empty, so taking
measurements and windows alternately empties it over and over. On 2026-12-27,
with sixty jobs waiting, one engine had the card to itself for 31 minutes of 45
and all three places were in use for 2.5. Everything in that queue had aged, and
aged means arrival order, which alternates. So the kind that has the card keeps
it until none of that kind waits, or for `WHOLE_TURN_SECONDS` (300) or
`SHARED_TURN_SECONDS` (120); after that the queue's own order decides again, so
a turn runs on at no cost while the oldest job waiting is of its kind. Nothing
starves by it: a job that has aged to the front has at most the rest of one turn
go ahead of it. While the card empties for a measurement, a window whose
estimate ends before that measurement could start is let into the place
standing empty (`backfilled` on the page), and a measurement that loads first
does its loading there.

**More windows when the memory is there.** `CAPACITY["gpu"]` is three and stays
three with a card that is full of other things. When there is video memory free
for more, up to `gpu_max` windows run, counting what the driver reports free now,
less a reserve and less a window for each one granted in the last 45 s, which
has not allocated its own yet. Over thirty days and 2,455 windowed runs, a window
took about as long with two beside it as alone, so what the card runs out of
first is memory. `/state` goes on reporting `capacity.gpu`, which is what a
measurement books against; `gpu_places` is what the card takes this minute.

**What those two did, on one night's jobs.** `tools/replay.py` puts recorded
jobs through a version of the scheduler on a fake clock, so two versions are
compared on the same work (what it cannot say is at the top of the file). The
614 jobs, 83 of them on the GPU, that joined the queue from 20:00 to 21:10 on
2026-12-27:

| | GPU jobs an hour | mean wait | worst wait | one engine alone |
|---|---|---|---|---|
| before | 76.8 | 13.7 min | 28.6 min | 36.7 min |
| turns | 83.0 | 9.4 min | 23.5 min | 36.7 min |
| turns, places by memory | 86.9 | 7.4 min | 22.6 min | 36.7 min |
| the same, measurements loading first (40% of each run) | 101.1 | 5.1 min | 15.7 min | 22.0 min |

The last row is what there is to gain by moving measurements to `solo`, not what
a new daemon does on its own.

**Leader election is the port bind**, with `SO_EXCLUSIVEADDRUSE` set before
bind. There is no lock file to go stale, and a second daemon exits quietly.

**The daemon never runs from a project.** `start` copies the file to
`<runtime dir>/testq-<sha>.py` and serves from there, recording where it came
from in `origin.txt`; `serve` refuses to run from anywhere else. Editing this
file, or deleting the checkout it lives in, cannot tear a running daemon out
from under itself. `origin.txt` is also how a client that gets a protocol
mismatch can be told which copy to restart, now that there can be more than one.

**Liveness is (winpid, creation time).** Bash's `$$` is an MSYS pid that no
Windows API has heard of, so the bash client sends `/proc/$$/winpid`; Node's
`process.pid` is already the Windows one. The creation time is there because
Windows reuses pids briskly and a killed run's slots must not be held open by
whatever inherited its number. A client killed outright is reclaimed within
about five seconds without its EXIT trap ever running.

**Cancelling takes several passes.** `taskkill /F /T` on the run's shell is not
enough — Git-Bash nests a second `timeout.exe` between shell and engine, the
console build of Godot launches the real one as its own child, and the chain
re-parents as its links die. A single sweep reliably left two engines running
after the page said the job was cancelled. So the kill re-scans and repeats
until the worktree is clear, matching the **image name** for Godot and the
**command line** for the worktree. Both halves matter: matching Godot in the
command line instead would also match shells that merely mention the engine,
and a blanket kill by image name is the failure this whole tool sits downstream
of.

**A run that hangs is killed, once it is in somebody's way.** Liveness only
watches the shell, so an engine that finished its work and never exited used to
hold its slots until someone noticed — a 48-second capture kept the GPU for two
hours, with three jobs polling behind it and five more giving up. Being late is
not enough to convict: the history has honest runs at fifty times their
estimate, because the estimate is keyed on script and arg and a capture's arg
does not say how long it was asked to record. So a lease past
`max(600 s, 3× its estimate)` — 1800 s flat with no estimate — only becomes a
suspect, and from then its processes are read once a minute. It is killed when
the same set of pids has burned under half a core between them for five
minutes **and** something is queued. A hung windowed engine idles at about a
fifth of a core; a working one does not get under one. The history row says
`stalled`, `daemon.log` says why, and `status` and the page show `idle 4m` on a
run that is being watched. A hung run with nothing behind it is left alone, and
so is one whose client sent `idle_ok`.

Idle is not the only way to hang. A run spinning in a loop looks exactly like
work, so there is also a **ceiling**: `max_s` if the client declared one,
otherwise `max(3600 s, 4× its estimate)` — far past anything honest, the
longest real run in three thousand being twenty minutes. Past it, with
something queued, the run is killed whatever it is doing and the row says
`overran`.

**A run that reports progress is judged by its count, not its cpu.** Cpu
cannot tell a slow run from a run spinning in one test for an hour, and a busy
box makes every honest run late; a count that stops moving is the one thing a
hung run cannot fake. So from its first report a run is never suspected on
cpu or lateness at all. It is `stalled` when its count has not moved for
`stall_s` — fifteen minutes unless the client said otherwise, so that one slow
row cannot convict a suite — with something queued, however busy it looks and
however early. A run whose count is moving is never stalled, only stopped at
its ceiling. Reports that repeat the same count are not movement. A count
that goes down has started something new, which is.

**Late means late on this box.** The lateness that makes a run a suspect is
measured against its estimate stretched for the load it is running under
(see "Busy-box estimates" below), so a run slowed by five neighbours is not
watched any sooner for it. The ceiling is not stretched: it is a backstop and
should stay a number someone can work out.

Either way the owner is usually an agent that sees only a dead process, so the
reason is kept for half an hour and handed to that worktree's next `acquire`,
which prints it. The tray raises a balloon for it too.

**Busy-box estimates.** Every estimate is a run measured on some box, and the
box is not always the same one: in the history `run_test.sh all` takes a
median 504 s with one engine on the box and 673 s with five. That is about a
tenth longer for each engine past the first (`CONTENTION_PER_ENGINE`), and a
running job's estimate is stretched by how much busier the box is now — the
mean engines over the run so far — than it was for the runs the estimate came
from, the median of their own means. It is only ever stretched, never shrunk:
rows from before this record the most engines a run saw rather than the
average, which would make a quiet box look quieter than it is. An estimate
that is not out of the history (a weights file, or the client's own `eta_s`)
is taken as measured on a quiet box. The page says `busy box` once the
stretch passes 15%; `start_in` uses the stretched number for what is running
too.

What is read, and what is killed, is the shell's process subtree plus the
engines running out of the job's worktree. The second half is most of it for a
bash client: Git-Bash's `timeout` has no living Windows parent, so
`run_test.sh`'s engines are never under its shell and the subtree is one
sleeping bash. Nothing the kill reaches was working — every engine it can match
was in the reading that just came back idle.

**An engine belongs to the innermost worktree it is under.** Worktrees nest:
every mfrs worktree lives at `mfrs/.claude/worktrees/<name>`, inside the main
checkout. Matching the worktree's leaf name in the engine's command line, which
is what cancel used to do, made `mfrs` match all of them — cancelling a job in
the main checkout would have killed every worktree's engines. The match is now
on the normalised `--path`, and an engine below a `worktrees` directory inside
a tree is not that tree's. Two jobs in **one** worktree cannot be told apart by
path, so whatever sits under another running job's shell is spared; that covers
a Node job beside anything, and two bash jobs in one worktree are still one
pool of engines to a cancel. An engine started with a relative `--path`
— every prognosticator harness uses `--path godot` — is placed by its working
directory, which is read out of the process because nothing on Windows reports
it. If that read fails the engine counts as activity for any job it might
belong to, and is never killed by the sweep.

A process table that cannot be read is skipped, not taken as idle.

**Queue time is free.** Every outer `timeout` in the run scripts wraps only its
engine invocation, and the engine-side watchdogs start with the engine, so a
job that waits an hour still gets its full 1500 s. All blocking happens before
launch, which is also why a client acquires before `godot_import` — the import
is itself an engine.

**The queue cannot break your tests.** If the daemon is unreachable and cannot
be started, the run goes ahead unqueued with a loud warning. Infrastructure
that can stop you testing is worse than the contention it was built to prevent.

### Clients that outlive their starter, and twice-asked jobs

**A run whose starter is gone leaves the queue.** Stopping a backgrounded
`bash run_test.sh` killed the wrapping shell and left the script's client
polling with ppid 1, holding a place for output nobody would read; on
2026-10-21 an app restart killed about eighteen agents and some twenty of their
jobs stayed queued that way. Both clients now watch the process that started
the script (the *parent* of the script's shell -- the script itself is alive by
definition; `process.ppid` for the Node client). While queued they check on
every poll (at most 25 s); while running, every few seconds. When it is gone
they `POST /cancel` with `"why": "orphan"` -- a running job by the page's own
path, so its processes are killed and its slots handed on -- and exit (bash 4,
Node 130). The history records `orphaned`, not `cancelled`, so a run its owner
walked away from is not counted with one somebody stopped. A parent that was
already gone when the script began was a deliberate detach (`nohup`,
`setsid`), and `TESTQ_DETACHED=1` says so explicitly; neither is watched.
`&` and an agent's background run keep their starter and are unaffected.

**`python testq.py cancel JOB... | --tree NAME`** is the same button from a
terminal: ids are the ones `status` now prints, and `--tree` takes every
*queued* job of the worktree whose whole id (`hats-a1b2c3`) or name before the hash (`hats`) is NAME -- not a fragment, so a short name cannot reach another agent's jobs. It lists what it will cancel, and refuses a name two checkouts share. Running jobs are
stopped by id only, one at a time, on purpose.

**A job identical to one already queued from the same worktree is not queued
twice.** Same `tree_id`, script and arg, and the same `cmdline` where both sent
one (the Node client does: an arg is a label, and one tool run with seven sets
of flags is seven jobs), while the first is still *queued* (a
copy that is running does not count: that is how a suite is run again after an
edit). A client that sends `"dedupe": 1` is answered `{"duplicate": 1,
"existing": ID, "position": N, ...}` with no `ticket`, and both clients print
the id and exit 6, printing `=== RESULT: FAIL (exit 6) -- duplicate of ID queued from this tree ===` for anything parsing that line; `testq cancel ID` replaces it. Refusal rather than handing
back the existing ticket: two callers sharing one ticket would both think they
held the booking and one slot would run two jobs. A client that does not send
`dedupe` (older ones) is queued as before, and the same client process asking
again after a lost reply gets its own ticket back.

## Testing the queue itself

    python -m unittest discover tests

Two hundred and thirty-eight tests, standard library only, under a minute. They start no
daemon, engine or process: the queue is driven through `Queue.tick()` on a fake
clock against a dictionary shaped like the process table, so a test can
describe a hung Godot in one line and watch what the daemon does about it over
twenty simulated minutes. Run them before `start --restart`: a handover
carries the queue across, and into whatever the new code does with it.


`run_mp.sh` in mfrs is the regression test. Its stray count and INCONCLUSIVE
verdict were left exactly as they were; under a working queue it measures zero
and never fires. An INCONCLUSIVE from a queued run means the queue let something
through.

## History

testq started as `tools/testq/` inside mfrs and was lifted out when a second
project turned out to be half the load. That is where the remaining traces of
the old name come from. The runtime directory was `%LOCALAPPDATA%\mfrs-testq`
for as long as a project might still carry its own copy of the daemon, since
either copy could win the port and they had to agree on where the history
was; none does now, so `start` moves it to `%LOCALAPPDATA%\testq` the first
time it runs with no daemon up — renamed if the directory will let go, copied
if something is sitting in it, in which case the old one is left behind with
a `MOVED.txt` and never read again. `tray.ps1` keeps `mfrs-testq-tray-<port>`
as its mutex so an old tray and this one still exclude each other. What changed on
the way out — `projects.json`, the `project` field, the Node client, the tray
raised by the daemon, self-rescue of hung runs, reading the process table
without WMI, the tests — is in the commit log. None of it changed the wire
protocol, which is still `PROTO` 1.

## License

[MIT](LICENSE).
