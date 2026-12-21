"""Deterministic guarded model cutover through the canonical adapter; no live ports."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from contextlib import nullcontext

ROOT=Path(__file__).resolve().parent.parent
spec=importlib.util.spec_from_file_location("psykchat_guard",ROOT/"scripts/safe-maintenance-local-runtime.py")
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class GuardedWeekly(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix="weekly-model-guard-")
        self.addCleanup(self.tmp.cleanup)
        self.slot=Path(self.tmp.name)
        self.events=[]
        self.old={"generation":"1"*32,"release_id":"3"*32,"pid":1}
        self.new={"generation":"2"*32,"release_id":"4"*32,"pid":2}
        self.rollback={"generation":"5"*32,"release_id":"3"*32,"pid":3}
        self.plan={"expected_generation":self.old["generation"],"fixture":True,
                   "old_pid":1,"slot":str(self.slot),"port":18775,"host":"psikchat-fixture.localhost",
                   "candidate":{"id":self.new["release_id"]},"previous":{"id":self.old["release_id"]},
                   "model_before":{"model":"a/old","providers":["old/zdr"]},
                   "model_after":{"model":"a/new","providers":["new/zdr"]}}
        self.pointer=self.slot/"active.json"
        self.plan_file=self.slot/"plan.json"
        m.atomic(self.pointer,self.old)
        self.served=self.plan["model_before"]
        self.mismatch=False
        self.listens=True

    def http_model(self, host, port, path):
        assert path=="/api/model"
        self.events.append(("probe",self.served["model"]))
        return json.dumps(self.served).encode()

    def command(self, slot, active, verb, phase):
        self.events.append((verb,active["pid"]))
        if verb=="stop":self.listens=False

    def launch(self, plan, slot, release):
        if release["id"]==self.plan["candidate"]["id"]:
            self.events.append(("launch",self.new["pid"]))
            self.served=self.plan["model_before"] if self.mismatch else self.plan["model_after"]
            self.listens=True
            return self.new
        self.events.append(("launch",self.rollback["pid"]))
        self.served=self.plan["model_before"]
        self.listens=True
        return self.rollback

    def deploy(self):
        m.atomic(self.plan_file,self.plan)
        with patch.multiple(m,plan_schema=lambda p:self.slot,acl=lambda p:None,
                verify_release=lambda r:("assets","index"),exclusive=lambda s:nullcontext(True),
                listening=lambda p:self.listens,prove=lambda *a:None,
                command=self.command,launch=self.launch,get=self.http_model,wait=lambda check,sec:check()):
            return m.deploy(self.plan_file)

    def test_stale_generation_cannot_freeze_even_with_same_previous_release(self):
        self.plan["expected_generation"]="6"*32
        status,receipt=self.deploy()
        self.assertEqual(status,1)
        self.assertIn("generation",receipt["detail"])
        self.assertEqual(self.events,[])
        self.assertEqual(m.read(self.pointer),self.old)

    def test_verify_new_route_before_resume_and_again_before_success(self):
        status,receipt=self.deploy()
        self.assertEqual(status,0)
        self.assertTrue(receipt["verified"])
        self.assertEqual(m.read(self.pointer),self.new)
        self.assertEqual(self.events,[("probe","a/old"),("freeze",1),("stop",1),("launch",2),
                                     ("probe","a/new"),("resume",2),("probe","a/new")])

    def test_model_drift_stops_held_candidate_and_restores_previous(self):
        self.mismatch=True
        status,receipt=self.deploy()
        self.assertEqual(status,1)
        self.assertFalse(receipt["changed"])
        self.assertEqual(m.read(self.pointer),self.rollback)
        self.assertNotIn(("resume",2),self.events)
        self.assertEqual(self.events[-4:],[("stop",2),("launch",3),("probe","a/old"),("resume",3)])

    def test_incomplete_or_extra_guard_rejected(self):
        self.plan["model_before"]["missing"]=None
        with self.assertRaises(ValueError): m.validate_model_guard(self.plan)


    def test_stage_gate_requires_exact_pending_benchmark_intent(self):
        path=self.slot/"weekly.sqlite"
        intent={"action":"request-safe-maintenance","idempotencyKey":"6"*64}
        with m.closing(m.sqlite3.connect(path)) as db:
            db.executescript("CREATE TABLE weekly_run(week TEXT,outcome TEXT);"
                             "CREATE TABLE weekly_intent(id TEXT,week TEXT,intent_json TEXT);"
                             "INSERT INTO weekly_run VALUES ('week',NULL);")
            db.execute("INSERT INTO weekly_intent VALUES (?,?,?)",("6"*64,"week",json.dumps(intent)))
            db.commit()
        with patch.object(m,"acl",lambda *a:None):
            with self.assertRaises(ValueError):
                m.require_reviewed_weekly_intent(self.slot,"6"*64,{**intent,"unexpected":True})
            m.require_reviewed_weekly_intent(self.slot,"6"*64,intent)
            with m.closing(m.sqlite3.connect(path)) as db:
                db.execute("UPDATE weekly_run SET outcome='finished'")
                db.commit()
            with self.assertRaises(ValueError):
                m.require_reviewed_weekly_intent(self.slot,"6"*64,intent)

if __name__=="__main__":
    unittest.main()
