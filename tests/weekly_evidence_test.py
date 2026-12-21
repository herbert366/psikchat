import base64
import gzip
import importlib.util
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from threading import Thread
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("weekly", Path(__file__).resolve().parents[1] / "server" / "weeklyEvidence.py")
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)
start, end = w.day_range(date(2026, 12, 19))
LOWER, UPPER = int(start.timestamp()*1000), int(end.timestamp()*1000)
SNAPSHOT = "abcdefghijklmnopqrstuvwx"
BASE_QUERY = {"from": LOWER, "to": UPPER-1, "icons": 0, "includeSummary": 1,
              "series": 1, "limit": w.FOCUS_PAGE_ROWS}


def activity(lo, hi, *, economy="neutral", presence="active", **metadata):
    return {"type": "activity", "id": LOWER+lo, "time": LOWER+hi, "start": LOWER+lo,
            "end": LOWER+hi, "economy": economy, "presence": presence, **metadata}


def page(*rows, totals=None, before=None, stamp=UPPER+1, **metadata):
    if totals is None:
        totals = dict.fromkeys(w.KEYS, 0)
        for row in rows:
            if row["type"] == "activity":
                totals[row["economy"]] += row["end"] - row["start"]
    return {"status": 200, "value": {"rows": list(rows), "before": before, "asOf": stamp,
                                      "summary": {"totals": totals}, **metadata}}


class EvidenceTests(unittest.TestCase):
    def test_clips_unions_and_excludes_unclosed(self):
        a = start - timedelta(hours=1)
        b = start + timedelta(hours=1)
        c = start + timedelta(hours=2)
        def closed(left, right):
            return {"start":left.isoformat(), "end":right.isoformat(), "status":"closed"}
        rows = [closed(a,b), closed(start,c), closed(end,end+timedelta(hours=1)),
                {"start":start.isoformat(),"lastConfirmed":b.isoformat(),"status":"interrupted"},
                {"start":"sem-horario"}]
        r=w.timer_evidence({"version":1,"intervals":rows},start,end)
        self.assertEqual((r["status"],r["confirmed_seconds"],r["closed_interval_count"],r["excluded_active_or_interrupted"],r["invalid_record_count"]),("partial",7200,2,1,1))

    def test_focus_subject_is_coarse_work_timer_never_imputed(self):
        rows = [
            activity(60100, 60110, economy="spend", presence="idle", url="https://idle.test/private"),
            activity(60050, 60100, presence=None, url="https://unavailable.example/secret"),
            activity(60000, 60050, app=r"C:\Personal\banque.exe", activityId="private-activity-key"),
            activity(0, 60000, economy="earn", url="https://www.alpha.net/a/b?token=secret",
                     title="private heading", app=r"C:\Users\FixtureUser\bin\browser.exe",
                     windowTitle="Private window", profile="non-exportable profile", activityAlias="sensitive name"),
        ]
        def reader(folder, request):
            self.assertEqual(request["query"], BASE_QUERY)
            return page(*rows)
        r = w.focus_evidence(reader, Path("."), start, end)
        self.assertEqual(r["history_totals_ms"], {"earn": 60000, "neutral": 100, "spend": 10})
        self.assertEqual(r["history_observed_ms"], 60110)
        self.assertEqual(r["classified_activity_ms"], 60050)
        a = r["attention"]
        self.assertEqual((a["observed_ms"], a["classified_ms"], a["unclassified_ms"]), (60050, 60050, 0))
        self.assertEqual((a["excluded_idle_ms"], a["excluded_unknown_presence_ms"]), (10, 50))
        self.assertEqual([(x["kind"], x["subject"], x["category"]) for x in a["signals"]],
                         [("site", "alpha.net", "earn"), ("app", "banque.exe", "neutral")])
        for secret in ("token=", "private heading", "non-exportable", "sensitive name", "Private window",
                       "unavailable.example", "idle.test", "private-activity-key", "Herbert"):
            self.assertNotIn(secret, json.dumps(r))
        self.assertEqual(r["status"],"observed")

    def test_confirmed_unknown_is_separate_even_when_neutral_total_exists(self):
        minute = 60000
        rows = [activity(i*10*minute, (i+1)*10*minute, economy="earn",
                         url=f"https://site-{i}.net/private") for i in range(5)]
        rows += [activity((50+i)*minute, (51+i)*minute, url=f"https://unknown-{i}.net/private")
                 for i in range(10)]
        result = w.focus_evidence(lambda *_: page(*reversed(rows)), Path("."), start, end)["attention"]
        self.assertEqual(result["classified_ms"], 50*minute)
        self.assertEqual(result["unclassified_ms"], 10*minute)
        self.assertEqual(len(result["signals"]), 5)
        self.assertIn({"kind": "unclassified", "subject": None, "category": "unclassified",
                       "duration_ms": 10*minute}, result["signals"])
        recovered = activity(0, minute, economy="neutral", activityId="named-but-recovered",
                             browserRecovered=True, url="http://private.localhost/very-secret")
        absent = w.focus_evidence(lambda *_: page(recovered), Path("."), start, end)["attention"]
        self.assertEqual(absent["unclassified_ms"], minute)
        self.assertEqual(absent["signals"][0]["subject"], None)

    def test_pinned_multi_page_summary_and_gzip_use_same_projection(self):
        early, late = activity(0, 20000, economy="spend"), activity(20000, 50000, economy="earn")
        totals = {"earn": 30000, "spend": 20000, "neutral": 0}
        cursor = [late["time"], late["id"]]
        queries = []
        def read(folder, request):
            queries.append(request["query"])
            if len(queries) == 1:
                return page(late, before=cursor, totals=totals, snapshot=SNAPSHOT)
            response = page(early, totals=totals, snapshot=SNAPSHOT)
            return {"status": 200, "encoding": "gzip-base64",
                    "data": base64.b64encode(gzip.compress(json.dumps(response["value"]).encode())).decode("ascii")}
        report = w.focus_evidence(read, Path("."), start, end)
        self.assertEqual(queries, [BASE_QUERY, {**BASE_QUERY, "before": cursor, "snapshot": SNAPSHOT}])
        self.assertEqual(report["attention"]["observed_ms"], 50000)
        self.assertEqual(report["history_totals_ms"], totals)
        self.assertNotIn(SNAPSHOT, json.dumps(report))

    def test_wallet_tail_does_not_cause_a_wasted_read_once_all_activity_is_counted(self):
        duration = 60000
        row = activity(60000, 60000+duration, economy="earn")
        wallet = {"type":"wallet", "id":-42, "time":LOWER+59000, "earned":5000}
        emitted = page(row, wallet, before=[wallet["time"],wallet["id"]])
        calls = []
        result = w.focus_evidence(lambda *args: calls.append(args) or emitted, Path("."), start, end)
        self.assertEqual(len(calls), 1)
        self.assertEqual(result["attention"]["observed_ms"], duration)
        self.assertEqual(result["classified_activity_ms"], duration)
        self.assertNotIn("earned", json.dumps(result))

    def test_focus_paging_does_not_claim_false_totals_or_retry_unpinned(self):
        one, two = activity(0, 20000, economy="earn"), activity(30000, 50000, economy="earn")
        totals = {"earn": 40000, "neutral": 0, "spend": 0}
        bounded = page(two, totals=totals, before=[two["time"], two["id"]], snapshot=SNAPSHOT)
        bad_followers = [
            ({"status": 409}, "snapshot_unavailable"),
            (page(one, totals=totals, snapshot="a"*24), "snapshot_changed"),
            (page(one, totals=totals, stamp=UPPER+2, snapshot=SNAPSHOT), "snapshot_changed"),
            (page(two, totals=totals, snapshot=SNAPSHOT), "duplicate_or_misordered_page"),
            (page(one, totals=totals, snapshot=SNAPSHOT, before=[1, 1]), "unverified_continuation"),
        ]
        for follower, reason in bad_followers:
            with self.subTest(reason=reason):
                sequence = iter((bounded, follower))
                report = w.focus_evidence(lambda *_: next(sequence), Path("."), start, end)
                self.assertEqual(report["history_totals_ms"], totals)
                self.assertEqual(report["attention"], w.focus_attention_absent("partial", reason))
        unpinned = page(two, totals=totals, before=[two["time"], two["id"]])
        calls = []
        report = w.focus_evidence(lambda *args: calls.append(args) or unpinned, Path("."), start, end)
        self.assertEqual(len(calls), 1)
        self.assertEqual(report["attention"]["reason"], "unverified_continuation")
        self.assertIsNone(report["classified_activity_ms"])

    def test_budget_exposes_only_a_disjoint_sample_lower_bound_not_weekly_totals(self):
        recent = activity(0, 60000, economy="earn", url="https://safe.net/path")
        totals = {"earn": 60000, "neutral": 60000, "spend": 0}
        response = page(recent, totals=totals, snapshot=SNAPSHOT, before=[recent["time"], recent["id"]])
        page_limit = w.FOCUS_MAX_PAGES
        try:
            w.FOCUS_MAX_PAGES = 1
            result = w.focus_evidence(lambda *_: response,Path("."),start,end)["attention"]
        finally:
            w.FOCUS_MAX_PAGES = page_limit
        self.assertEqual((result["status"],result["reason"],result["observed_ms"],result["signals"]),
                         ("partial","detail_budget",None,[]))
        sample = result["sample"]
        self.assertEqual((sample["status"], sample["bounds"]), ("observed_sample","lower_bound_not_weekly_ranking"))
        self.assertEqual((sample["history_rows_covered_ms"],sample["history_total_ms"]), (60000,120000))
        self.assertEqual(sample["signals"][0]["duration_ms"],60000)
        self.assertNotIn("/path", json.dumps(sample))
        conflict = w.focus_budget_sample([(LOWER,LOWER+2,"active","earn","earn","app","a.exe"),
                                          (LOWER+1,LOWER+6,"active","earn","earn","app","b.exe")],
                                         {"earn":7,"neutral":0,"spend":0},totals,LOWER,UPPER)
        self.assertNotIn("sample",conflict)

    def test_focus_stale_overlap_mismatched_total_and_explicit_legacy_fallback(self):
        first, overlapping = activity(0, 20000), activity(10000, 40000)
        observations = [
            (page(overlapping, first), "overlapping_or_outside_intervals"),
            (page(first, totals={"earn": 0, "neutral": 123, "spend": 0}), "detail_summary_disagree"),
            (page(first, stamp=UPPER-1), "source_window_not_sealed"),
            (page(activity(-100, 20000)), "overlapping_or_outside_intervals"),
        ]
        for response, reason in observations:
            r = w.focus_evidence(lambda *_: response, Path("."), start, end)
            self.assertEqual(r["attention"]["reason"], reason)
            self.assertIsNotNone(r["history_totals_ms"])
        requests = []
        def old(folder, request):
            requests.append(request["query"])
            return ({"status":400} if len(requests)==1 else
                    {"status":200,"value":{"totals":{"earn":0,"neutral":8,"spend":0}}})
        r = w.focus_evidence(old, Path("."), start, end)
        self.assertEqual(requests, [BASE_QUERY, {"from": LOWER, "to": UPPER-1, "summary": 1, "icons": 0}])
        self.assertEqual(r["history_observed_ms"], 8)
        self.assertEqual(r["attention"]["reason"], "detail_source_unsupported")

    def test_empty_is_not_unavailable(self):
        with tempfile.TemporaryDirectory() as home:
            root=Path(home)
            zero=lambda *_:page()
            pyxis=lambda key:{"value":None,"version":0}
            empty=w.collect(end.date(),root,zero,pyxis)
            self.assertEqual(empty["sources"]["pyxis"]["status"],"unavailable")
            self.assertEqual(empty["sources"]["focus"]["status"],"no_observed_activity")
            self.assertEqual(empty["sources"]["work_timer"]["status"],"unavailable")
            (root/"WorkTimer").mkdir()
            (root/"WorkTimer"/"work-intervals.json").write_text('{"version":1,"intervals":[]}',encoding="utf-8")
            empty=w.collect(end.date(),root,lambda *_:{"status":503},pyxis)
            self.assertEqual(empty["sources"]["focus"]["status"],"unavailable")
            self.assertEqual(empty["sources"]["work_timer"]["status"],"no_confirmed_intervals")

    def test_pyxis_dates_scope_and_provenance(self):
        def event(key, task, at, mutation="complete"):
            return {"id":key,"task":task,"type":"task","mutation":mutation,
                    "createdAt":at.isoformat(),"title":"privado: ação 医 👋"}
        data = {
            "events": [event("before",1,start-timedelta(seconds=1)),
                       event("start",2,start),event("latest",2,start+timedelta(seconds=1)),
                       event("end",3,end),event("reopened",4,start,"reopen")],
            "tasks": [{"id":5,"date":"2026-12-12"},{"id":6,"date":"2026-12-12"},
                      {"id":7,"date":"2026-12-18"},{"id":8,"date":"2026-12-19"},
                      {"id":9,"date":"2026-12-11"},{"id":10,"due":-1}],
            "done": [6], "occurrences": {"7":{"closed":True}},
            "goals": [{"id":"g178","title":"privado: ação 医 👋"}],
        }
        r=w.pyxis_evidence(lambda key:{"value":data[key],"version":7},start,end,end.date())
        self.assertEqual(r["status"],"observed")
        completed=r["completed_tasks_in_window"]
        self.assertEqual(completed["count"],1)
        self.assertEqual(completed["references"][0]["event_id"],"latest")
        self.assertEqual(completed["references"][0]["url"],"http://pyxis.localhost/?tela=caixa&atividade=latest")
        self.assertEqual(r["current_goals"]["ids"],["g178"])
        late=r["currently_open_overdue_tasks_due_in_window"]
        self.assertEqual(late["count"],1)
        self.assertEqual(late["references"][0]["task_id"],5)
        self.assertNotIn("privado",json.dumps(r,ensure_ascii=False))

    def test_pyxis_incomplete_versus_empty_and_invalid(self):
        def read(key):
            if key=="events": return {"value":[],"version":1}
            if key=="goals": return {"value":None,"version":0}
            if key=="tasks": return {"value":[],"version":0}
            raise OSError("offline")
        r=w.pyxis_evidence(read,start,end,end.date())
        self.assertEqual(r["status"],"partial")
        self.assertEqual(r["collections"]["goals"],"not_initialized")
        self.assertEqual(r["collections"]["tasks"],"unavailable")
        self.assertEqual(r["completed_tasks_in_window"]["count"],0)
        self.assertNotIn("current_goals",r)
        self.assertNotIn("currently_open_overdue_tasks_due_in_window",r)

    def test_pyxis_http_get_only_and_strict_encoding(self):
        requests=[]
        goal={"id":"g1","title":"produção 医 👋"}
        class Fixture(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_GET(self):
                requests.append((self.command,self.path,self.headers.get("Host")))
                if self.path.endswith("/events"):
                    body=b'{"value":["\\xff"],"version":1}'.replace(b"\\xff", bytes([255]))
                else:
                    body=json.dumps({"value":[goal],"version":1},ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)
        with ThreadingHTTPServer(("127.0.0.1",0),Fixture) as server:
            thread=Thread(target=server.serve_forever,daemon=True)
            thread.start()
            try:
                self.assertEqual(w.read_pyxis_state("goals",server.server_port)["value"],[goal])
                with self.assertRaises(UnicodeDecodeError):
                    w.read_pyxis_state("events",server.server_port)
                with self.assertRaises(ValueError):
                    w.read_pyxis_state("vault",server.server_port)
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(requests,[("GET","/api/state/goals","pyxis.localhost"),
                                   ("GET","/api/state/events","pyxis.localhost")])

if __name__ == "__main__":
    unittest.main()
