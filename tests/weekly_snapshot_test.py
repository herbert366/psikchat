"""No real data, scheduled tasks, or inference."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import runpy
import tempfile
import unittest

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "server" / "weeklySnapshot.py"))
T = datetime(2026, 12, 20, 13, tzinfo=timezone.utc)
W = {"from_inclusive": "2026-12-13T00:00:00-03:00", "to_exclusive": "2026-12-20T00:00:00-03:00", "zone": "America/Recife"}
NEXT = {"from_inclusive": "2026-12-14T00:00:00-03:00", "to_exclusive": "2026-12-21T00:00:00-03:00", "zone": "America/Recife"}
FULL = {"version": 1, "window": W, "sources": {k: {"status": "observed"} for k in api["GOOD"]}}


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "snapshot.json"

    def write(self, report=FULL, at=T, window=W):
        return api["refresh"](self.path, window, at, lambda: report)

    def state(self):
        return api["read_snapshot"](self.path)

    def test_explicit_missing(self):
        self.assertEqual(api["freshness"](self.state(), T, W), "missing")

    def test_complete_and_reuse_without_collect_or_write(self):
        self.assertEqual(self.write(), "complete")
        before = self.path.read_bytes()
        self.assertEqual(api["refresh"](self.path, W, T+timedelta(minutes=59), lambda: self.fail("called collector")), "reused")
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(api["freshness"](self.state(), T, W), "fresh")

    def test_failed_origin_does_not_replace_last_complete(self):
        self.write()
        before = self.state()["last_complete"]
        partial = deepcopy(FULL)
        partial["sources"]["pyxis"] = {"status": "unavailable"}
        later = T+timedelta(hours=1)
        self.assertEqual(self.write(partial, later), "partial")
        self.assertEqual(self.state()["last_complete"], before)
        self.assertEqual(self.state()["latest"]["report"]["sources"]["pyxis"], {"status": "unavailable"})
        self.assertEqual(api["freshness"](self.state(), later, W), "partial")

    def test_completed_window_never_inherited_silently(self):
        self.write()
        self.assertEqual(api["freshness"](self.state(), T, NEXT), "stale")
        next_report = {**FULL, "window": NEXT}
        self.assertEqual(self.write(next_report, T+timedelta(minutes=5), NEXT), "complete")
        self.assertEqual(self.state()["latest"]["report"]["window"], NEXT)

    def test_real_empty_is_not_missing(self):
        zero = deepcopy(FULL)
        zero["sources"]["focus"]["status"] = "no_observed_activity"
        zero["sources"]["work_timer"]["status"] = "no_confirmed_intervals"
        self.assertEqual(self.write(zero), "complete")

    def test_stale_clock_and_invalid_payload_preserve_existing(self):
        self.write()
        before = self.path.read_bytes()
        self.assertEqual(api["freshness"](self.state(), T+timedelta(hours=6), W), "stale")
        with self.assertRaises(ValueError):
            self.write(at=T-timedelta(seconds=1))
        with self.assertRaises(ValueError):
            self.write({**FULL,"window":NEXT}, at=T+timedelta(hours=1))
        with self.assertRaises(RuntimeError):
            api["refresh"](self.path,W,T+timedelta(hours=1),lambda: self.raise_failure())
        self.assertEqual(self.path.read_bytes(), before)

    def test_json_corruption_fails_closed(self):
        self.path.write_text("invalid", encoding="utf-8")
        with self.assertRaises(json.JSONDecodeError):
            self.write()
        self.assertEqual(self.path.read_text(encoding="utf-8"),"invalid")

    def test_chat_reads_fresh_snapshot_without_source_calls_or_writes(self):
        self.write()
        before = self.path.read_bytes()
        report = api["for_chat"](self.path,T,W,lambda: self.fail("source consulted"))
        self.assertEqual(report["observation"],{"mode":"scheduled","checked_at":T.isoformat()})
        self.assertEqual(self.path.read_bytes(), before)

    def test_chat_reads_partial_live_without_mixing_sources(self):
        self.write()
        current = deepcopy(FULL)
        current["sources"]["pyxis"]={"status":"unavailable"}
        later=T+timedelta(hours=6)
        report=api["for_chat"](self.path,later,W,lambda: current)
        self.assertEqual(report["observation"]["mode"],"live")
        self.assertEqual(report["sources"]["pyxis"],{"status":"unavailable"})

    def test_previous_is_truthfully_labelled_and_window_retained(self):
        self.write()
        unavailable={**FULL,"window":NEXT,"sources":{k:{"status":"unavailable"} for k in api["GOOD"]}}
        report=api["for_chat"](self.path,T+timedelta(days=1),NEXT,lambda: unavailable)
        self.assertEqual(report["window"], W)
        self.assertEqual(report["observation"],{"mode":"previous","checked_at":T.isoformat()})
        again=api["for_chat"](self.path,T+timedelta(days=1),NEXT,self.raise_failure)
        self.assertEqual(again, report)

    def test_missing_or_corrupt_snapshot_uses_live_without_writing(self):
        report=api["for_chat"](None,T,W,lambda: FULL)
        self.assertEqual(report["observation"]["mode"],"live")
        self.path.write_text("invalid",encoding="utf-8")
        self.assertEqual(api["for_chat"](self.path,T,W,lambda: FULL),report)
        self.assertEqual(self.path.read_text(encoding="utf-8"),"invalid")

    @staticmethod
    def raise_failure():
        raise RuntimeError("fixture")


if __name__ == "__main__":
    unittest.main(verbosity=2)
