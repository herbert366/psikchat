"""Regression tests at the isolated Python weekly auditor boundary."""
import json
import sys
import unittest
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from weeklyPyxisKnowledge import MAX_REFERENCES, MAX_TITLE, pyxis_knowledge_from_state

START = datetime.fromisoformat("2026-12-13T00:00:00-03:00")
END = datetime.fromisoformat("2026-12-20T00:00:00-03:00")
TITLE = "A\u00e7\u00e3o \u4e2d\u6587 e\u0301 \U0001f9ed \" \\ \nsegunda linha"


def creation(entity_id, kind="note", when="2026-12-17T12:10:00Z", **fields):
    return {"id": f"activity-{entity_id}", "entityId": entity_id, "type": kind,
            "mutation": "create", "createdAt": when, "title": TITLE, **fields}


def evidence(events, goals=(), tasks=()):
    # Assert serialization/readback through the same UTF-8 bytes and standard
    # JSON protocol used by the actual local weekly collector.
    values = json.loads(json.dumps({"events": events, "goals": list(goals),
                                    "tasks": list(tasks)}, ensure_ascii=True).encode("utf-8"))
    payload = pyxis_knowledge_from_state(values, START, END)
    return json.loads(json.dumps(payload, ensure_ascii=False).encode("utf-8"))


class PyxisKnowledgeTests(unittest.TestCase):
    def drafts(self, result):
        return result["drafts_and_ideas_created_in_window"]

    def test_created_at_recife_half_open_not_edit_import_or_task(self):
        events = [
            creation(1, when="2026-12-13T02:59:59Z"),  # before lower boundary
            creation(2, when="2026-12-13T03:00:00Z"),
            creation(3, kind="idea", when="2026-12-20T02:59:59Z"),
            creation(4, kind="idea", when="2026-12-20T03:00:00Z"),
            dict(creation(5), mutation="update"),
            dict(creation(6), type="migration", mutation="import"),
            creation(7, kind="task"),
            creation(8, kind="project"),
        ]
        report = self.drafts(evidence(events))
        self.assertEqual(report["note"]["count"], 1)
        self.assertEqual(report["idea"]["count"], 1)
        self.assertEqual(report["note"]["references"][0]["entity_id"], 2)
        self.assertEqual(report["idea"]["references"][0]["entity_id"], 3)

    def test_exact_unicode_title_without_raw_details_or_capture(self):
        event = creation(41, kind="idea", capture={"details": "Private canary"},
                         details="Private canary", summary="Private canary")
        report = evidence([event])
        card = self.drafts(report)["idea"]["references"][0]
        self.assertEqual(card["title"], TITLE)
        self.assertEqual(card["url"], "http://pyxis.localhost/?tela=caixa&atividade=activity-41")
        self.assertNotIn("Private canary", json.dumps(report))

    def test_real_zero_is_not_unavailable(self):
        self.assertEqual(self.drafts(evidence([]))["note"]["count"], 0)
        self.assertEqual(self.drafts(evidence(None))["note"]["status"], "unavailable")
        self.assertIsNone(self.drafts(evidence(None))["note"]["count"])
        self.assertEqual(evidence(None)["status"], "partial")
        self.assertEqual(pyxis_knowledge_from_state({}, START, END)["status"], "unavailable")

    def test_invalid_rows_and_naive_dates_keep_valid_rows(self):
        events = [creation(1), creation(2, when="2026-12-19T00:00:00"), creation(True),
                  dict(creation(4), id="../x"), dict(creation(5), title="\ud800")]
        report = self.drafts(evidence(events))
        self.assertEqual(report["note"]["invalid_records"], 4)
        # The missing title does not invalidate the event proving creation.
        self.assertEqual(report["note"]["count"], 2)
        self.assertEqual(report["note"]["status"], "partial")
        self.assertEqual(report["idea"]["status"], "observed")

    def test_reference_budget_and_duplicates(self):
        rows = [dict(creation(i), title="x" * (MAX_TITLE + 12)) for i in range(1, 30)]
        report = self.drafts(evidence(rows + rows[:1]))["note"]
        self.assertEqual(report["count"], 29)
        self.assertEqual(len(report["references"]), MAX_REFERENCES)
        self.assertTrue(report["references_truncated"])
        title = report["references"][0]["title"]
        self.assertEqual(len(title), MAX_TITLE)
        self.assertTrue(title.endswith("\u2026"))

    def test_goal_associations_use_only_exact_stored_fk(self):
        goals = [{"id": "launch", "title": TITLE}, {"id": "unused", "title": "unused"}]
        tasks = [{"id": 21, "title": "A real link", "goal": "launch"},
                 {"id": 22, "title": "launch", "project": "launch"},
                 {"id": 23, "title": "dangling", "goal": "Launch"},
                 {"id": 24, "title": "unrelated", "goalId": "launch"}]
        links = evidence([], goals, tasks)["current_goal_task_links"]
        self.assertEqual(links["status"], "partial")
        self.assertEqual(links["dangling_links"], 1)
        self.assertEqual(links["count"], 1)
        self.assertEqual(links["references"][0]["title"], TITLE)
        self.assertEqual(links["references"][0]["tasks"], [{"task_id": 21, "title": "A real link"}])
        self.assertEqual(links["references"][1]["linked_task_count"], 0)

    def test_completion_identity_and_assignment_are_independent(self):
        def complete(task, actor, identity=None, when="2026-12-16T12:00:00Z"):
            return {"type": "task", "mutation": "complete", "task": task, "id": f"event-{task}-{when[8:10]}",
                    "createdAt": when, "actor": actor, "actorIdentity": identity, "title": TITLE}
        proof = {"id": "agent-fixture", "label": "Agente \u00e7", "evidence": "desktop_local_transport"}
        invalid = {"id": "agent-fixture", "label": "Do not expose", "evidence": "claimed"}
        rows = [complete(10, "agent", proof), complete(11, "me"),
                complete(12, "agent", invalid), complete(13, "agent", proof),
                complete(10, "me", when="2026-12-15T12:00:00Z"),
                complete(14, "agent", proof, when="2026-12-20T03:00:00Z")]
        tasks = [{"id": 10, "assignees": ["owner"]}, {"id": 11, "assignees": ["dot"]},
                 {"id": 12, "assignees": ["dot", "owner"]}]
        c = evidence(rows, tasks=tasks)["task_completion_evidence"]
        self.assertEqual(c["count"], 4)
        self.assertEqual(c["channels"], {"verified_agent": 2, "browser_channel": 1, "unverified": 1})
        self.assertEqual(c["actors"], [{"label": "Agente \u00e7", "count": 2}])
        self.assertEqual(c["assignment"], {"dot_only": 1, "owner_only": 1, "shared": 1, "unassigned": 0, "unknown": 1})
        a = {x["task_id"]: x for x in c["references"]}
        self.assertEqual(a[10]["actor_label"], "Agente \u00e7")
        self.assertIsNone(a[12]["actor_label"])
        self.assertNotIn("agent-fixture", json.dumps(c))
        self.assertNotIn("Do not expose", json.dumps(c))
        self.assertIsNone(evidence(None)["task_completion_evidence"]["count"])

    def test_goal_journal_and_current_links_do_not_retroactively_join_later_edit(self):
        events = [
            {"id":"g-create","type":"goal","mutation":"create","createdAt":"2026-12-13T03:00:00Z","title":TITLE},
            {"id":"g-update","type":"goal","mutation":"update","createdAt":"2026-12-19T14:00:00Z","title":TITLE},
            {"id":"g-delete","type":"goal","mutation":"delete","createdAt":"2026-12-20T03:00:00Z","title":TITLE},
            {"id":"g-areas","type":"goal","mutation":"assessment","createdAt":"2026-12-18T14:00:00Z","title":TITLE},
            {"id":"done-1","type":"task","mutation":"complete","createdAt":"2026-12-17T14:00:00Z","task":1,"title":TITLE},
            {"id":"done-2","type":"task","mutation":"complete","createdAt":"2026-12-17T14:00:00Z","task":2,"title":TITLE},
            {"id":"current-relink","type":"task","mutation":"update","createdAt":"2026-12-20T04:00:00Z","task":1,"changes":[{"field":"goal"}]},
            {"id":"later-title","type":"task","mutation":"rename","createdAt":"2026-12-18T14:00:00Z","task":2,"changes":[{"field":"title"}]},
        ]
        linked = [{"id":1,"title":"Task A","goal":"active"}, {"id":2,"title":"Task B","goal":"active"}]
        result = evidence(events, goals=[{"id":"active","title":TITLE}], tasks=linked)
        activity = result["goal_activity_in_window"]
        self.assertEqual((activity["created"],activity["updated"],activity["deleted"]), (1,1,0))
        self.assertEqual(activity["references"][0]["title"], TITLE)
        self.assertNotIn("goal_id", activity["references"][0])
        facts = result["current_goal_task_links"]
        self.assertEqual(facts["count"], 2)
        self.assertEqual(facts["completed_with_current_link"], 1)
        self.assertEqual(facts["excluded_later_goal_change"], 1)
        self.assertEqual(facts["references"][0]["linked_completions_in_window"], 1)
        self.assertEqual(facts["references"][0]["linked_completion_refs"][0]["task_id"], 2)
        self.assertIsNone(evidence(None, goals=[{"id":"active","title":TITLE}], tasks=linked)
                          ["current_goal_task_links"]["completed_with_current_link"])

    def test_invalid_windows_fail_without_false_zero(self):
        for a, b in ((END, START), (START.replace(tzinfo=None), END), ("2026", END)):
            with self.subTest(a=a, b=b), self.assertRaises(ValueError):
                pyxis_knowledge_from_state({}, a, b)


if __name__ == "__main__":
    unittest.main()
