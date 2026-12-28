#!/usr/bin/env python3
"""Replay recorded jobs through a testq scheduler, on a fake clock.

    python tools/replay.py --db history.db --from "2026-12-27 20:00" --minutes 45
    python tools/replay.py --db history.db --from ... --testq old/testq.py
    python tools/replay.py --db history.db --from ... --solo 0.4

Every job that joined the queue inside the window arrives when it did, books
what it booked and runs for as long as it ran; the scheduler under test decides
when it starts. So two versions of testq.py, or two settings of one, are
compared on the same work, in seconds and without a daemon.

What it cannot say: a job's length is the one recorded, whatever ran beside it
here, and an agent that would have asked for its next job sooner still asks at
the recorded moment. Treat the difference between two replays as the result,
not either number alone.

`--solo F` turns every whole-card job into one that loads on a shared place for
F of its length and has the card to itself for the rest.

Copy the database first (testq.db is live): it is only read, but a copy can be
kept next to the numbers that came from it.
"""

import argparse
import heapq
import importlib.util
import os
import shutil
import sqlite3
import sys
import tempfile
import time

TICK = 5.0


def load_testq(path):
    home = tempfile.mkdtemp(prefix="testq-replay-")
    os.environ["TESTQ_HOME"] = home
    spec = importlib.util.spec_from_file_location("testq_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, home


def recorded_jobs(path, start, end):
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT *, finished - dur_s - queued_s AS asked FROM runs"
        " WHERE verdict IN ('released', 'reclaimed') AND dur_s > 0"
        " AND finished - dur_s - queued_s BETWEEN ? AND ? ORDER BY asked",
        (start, end)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


class Replay(object):
    def __init__(self, testq, jobs, solo=0.0, capacity=None, card_mb=None):
        self.testq = testq
        self.jobs = jobs
        self.solo = solo
        self.clock = jobs[0]["asked"]
        testq.now = lambda: self.clock
        testq.process_table = lambda: {}
        testq.process_alive = lambda pid, ctime: True
        testq.process_ctime = lambda pid: 1
        testq.spawn_tray = lambda *a, **k: False
        testq.kill_job = lambda *a, **k: None
        if hasattr(testq, "free_video_memory"):
            testq.free_video_memory = lambda: None if card_mb is None else (
                card_mb - testq.CAPACITY["gpu_window_mb"] * sum(
                    1 for l in self.queue.leases.values() if l["gpu"]))
        self.queue = testq.Queue(capacity or testq.CAPACITY)
        # The database is not this test's subject, and one write a job is most
        # of what a replay would spend its time on.
        self.queue.append_history = lambda row: None
        self.queue.save_state = lambda: None
        self.whole = self.queue.capacity["gpu"]
        self.events = []
        self.seen = set()
        self.asking = {}
        self.records = {}
        self.usage = {"whole": 0.0, "none": 0.0}
        self.seq = 0

    def at(self, when, what, key):
        self.seq += 1
        heapq.heappush(self.events, (when, self.seq, what, key))

    def notice(self):
        """Start the clock of whatever was granted since the last look."""
        for lease_id, lease in list(self.queue.leases.items()):
            record = self.records[lease_id]
            if lease_id not in self.seen:
                self.seen.add(lease_id)
                record["granted"] = self.clock
                length = record["job"]["dur_s"]
                if record["solo"]:
                    self.at(self.clock + length * self.solo, "loaded", lease_id)
                else:
                    self.at(self.clock + length, "end", lease_id)
            elif lease_id in self.asking and lease.get("solo") == "have":
                self.asking.pop(lease_id)
                record["parked"] = self.clock - record["loaded"]
                self.at(self.clock + record["job"]["dur_s"] * (1 - self.solo),
                        "end", lease_id)

    def ask(self, index):
        job = self.jobs[index]
        gpu = job["gpu"] or 0
        solo = bool(self.solo) and gpu >= self.whole > 1
        body = {"script": job["script"], "arg": job["arg"] or "",
                "tree_id": "%s#%d" % (job["tree"], index), "winpid": index + 1,
                "slots": job["slots"] or 1, "gpu": gpu, "engines": job["engines"] or 1,
                "exclusive": bool(job["exclusive"]), "eta_s": job["eta_s"],
                "max_s": 86400, "idle_ok": True}
        if solo:
            body["solo"] = 1
        ticket = self.queue.enqueue(body)
        # enqueue() asks the database for an estimate a job had none of.
        ticket["eta_s"] = job["eta_s"]
        self.records[ticket["id"]] = {"job": job, "asked": self.clock, "gpu": gpu,
                                      "whole": gpu >= self.whole, "solo": solo,
                                      "parked": 0.0}

    def account(self, until):
        span = until - self.clock
        held = [self.records[i] for i in self.queue.leases if self.records[i]["gpu"]]
        if any(r["whole"] and not r["solo"] for r in held):
            key = "whole"
        elif any(l.get("solo") == "have" for l in self.queue.leases.values()):
            key = "whole"
        else:
            key = len(held) or "none"
        self.usage[key] = self.usage.get(key, 0.0) + span

    def run(self):
        for index, job in enumerate(self.jobs):
            self.at(job["asked"], "ask", index)
        self.at(self.clock, "tick", None)
        while self.events:
            when, _, what, key = heapq.heappop(self.events)
            self.account(when)
            self.clock = when
            for ticket in self.queue.queue:
                ticket["last_poll"] = when
            if what == "ask":
                self.ask(key)
            elif what == "loaded":
                self.records[key]["loaded"] = when
                self.asking[key] = True
                self.queue.ask_solo(key)
            elif what == "end":
                self.records[key]["ended"] = when
                self.queue.release(key, 0)
            elif what == "tick":
                with self.queue.lock:
                    self.queue.grant_pass()
                if len(self.events) or self.queue.queue:
                    self.at(when + TICK, "tick", None)
            self.notice()
            if what == "tick" and all(e[2] == "tick" for e in self.events) \
                    and not self.queue.leases and not self.queue.queue:
                break
        return self

    def report(self, label):
        done = [r for r in self.records.values() if "ended" in r]
        gpu = [r for r in done if r["gpu"]]
        out = {"jobs": len(done), "gpu_jobs": len(gpu)}
        if gpu:
            first = min(r["asked"] for r in gpu)
            last = max(r["ended"] for r in gpu)
            out["gpu_minutes"] = (last - first) / 60.0
            out["gpu_per_hour"] = len(gpu) / ((last - first) / 3600.0)

        def waits(rows):
            w = sorted(r["granted"] - r["asked"] + r["parked"] for r in rows)
            if not w:
                return "none"
            return "%2d, wait mean %5.1f  median %5.1f  p90 %5.1f  worst %5.1f min" % (
                len(w), sum(w) / len(w) / 60, w[len(w) // 2] / 60,
                w[int(len(w) * 0.9)] / 60, w[-1] / 60)
        print("== %s" % label)
        print("  %d jobs, %d of them on the GPU, done in %.1f min: %.1f GPU jobs an hour"
              % (out["jobs"], out["gpu_jobs"], out.get("gpu_minutes", 0),
                 out.get("gpu_per_hour", 0)))
        print("  whole card  %s" % waits([r for r in gpu if r["whole"]]))
        print("  shared      %s" % waits([r for r in gpu if not r["whole"]]))
        print("  every GPU   %s" % waits(gpu))
        print("  headless    %s" % waits([r for r in done if not r["gpu"]]))
        print("  card, min:  " + "  ".join(
            "%s %.1f" % ("%s window(s)" % k if isinstance(k, int) else
                         {"whole": "one alone", "none": "empty"}[k], v / 60)
            for k, v in sorted(self.usage.items(), key=lambda kv: str(kv[0]))))
        return out


def main():
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--db", required=True)
    ap.add_argument("--from", dest="start", required=True, help="local time")
    ap.add_argument("--minutes", type=float, default=45)
    ap.add_argument("--testq", default=os.path.join(here, "testq.py"))
    ap.add_argument("--solo", type=float, default=0.0)
    ap.add_argument("--gpu", type=int, help="GPU places, if not the default")
    ap.add_argument("--card-mb", type=float,
                    help="video memory free with no window up, for the places past capacity")
    ap.add_argument("--set", action="append", default=[], metavar="NAME=NUMBER",
                    help="a constant of testq.py to try another value of")
    args = ap.parse_args()
    start = time.mktime(time.strptime(args.start, "%Y-%m-%d %H:%M"))
    jobs = recorded_jobs(args.db, start, start + args.minutes * 60)
    if not jobs:
        print("nothing joined the queue in that window")
        return 1
    testq, home = load_testq(args.testq)
    try:
        for item in args.set:
            name, _, value = item.partition("=")
            if not hasattr(testq, name):
                print("%s has no %s" % (args.testq, name))
                return 2
            setattr(testq, name, float(value))
        capacity = dict(testq.CAPACITY)
        if args.gpu:
            capacity["gpu"] = args.gpu
        Replay(testq, jobs, args.solo, capacity, args.card_mb).run().report(
            " ".join([os.path.basename(args.testq)] + args.set
                     + (["--solo %g" % args.solo] if args.solo else [])
                     + (["--card-mb %g" % args.card_mb] if args.card_mb else [])))
    finally:
        shutil.rmtree(home, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
