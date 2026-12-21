"""Only synthetic local configuration; no sources, queue or credential reads."""
from datetime import datetime
import os
from pathlib import Path
from runpy import run_path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
def script(rel):
    return run_path(str(ROOT / rel))

class PublicationLocalConfig(unittest.TestCase):
    def test_vault_is_opt_in_and_does_not_prevent_pyxis(self):
        read = script("server/weeklyKnowledgeEvidence.py")["collect_knowledge"]
        loaded = []
        root = Path(tempfile.gettempdir()).resolve()
        d = datetime.fromisoformat("2026-12-19T00:00:00-03:00")
        def fake_run_path(path):
            name = Path(path).name
            loaded.append(name)
            if name == "weeklyEvidence.py":
                return {"read_pyxis_state": lambda field: {"version": 1, "value": []}}
            if name == "weeklyPyxisKnowledge.py":
                return {"pyxis_knowledge_from_state": lambda *args: {"status": "observed"}}
            if name == "weeklyVaultEvidence.py":
                def collect(path, *args, **kwargs):
                    self.assertEqual(path, root)
                    self.assertTrue(kwargs["include_titles"])
                    return {"status": "observed"}
                return {"collect_vault_evidence": collect}
            raise AssertionError(name)
        with patch.dict(read.__globals__, {"run_path": fake_run_path}):
            for env in ("", "relative-fixture"):
                with patch.dict(os.environ, {"PSYKCHAT_VAULT_ROOT": env}):
                    self.assertEqual(read(d,d), {"vault": {"status": "unavailable"}, "pyxis": {"status": "observed"}})
            self.assertNotIn("weeklyVaultEvidence.py", loaded)
            with patch.dict(os.environ, {"PSYKCHAT_VAULT_ROOT": str(root)}):
                self.assertEqual(read(d,d), {"vault": {"status": "observed"}, "pyxis": {"status": "observed"}})

    @unittest.skipUnless(os.name == "nt", "Windows maintenance adapter")
    def test_maintenance_requires_explicit_valid_existing_entry_before_staging(self):
        m=script("scripts/safe-maintenance-local-runtime.py")
        for invalid in ("", "maintenance.py"):
            with patch.dict(os.environ, {"PSYKCHAT_SAFE_MAINTENANCE_ENTRY": invalid}):
                with self.assertRaisesRegex(ValueError, "PSYKCHAT_SAFE_MAINTENANCE_ENTRY"):
                    m["stage_weekly"](Path("not-an-intent.json"))
        with tempfile.TemporaryDirectory(prefix="psyk-publication-queue-") as path:
            helper=Path(path)/"maintenance.py"
            helper.write_text("# fixture, never executed\n",encoding="utf8")
            with patch.dict(os.environ, {"PSYKCHAT_SAFE_MAINTENANCE_ENTRY": str(helper)}):
                self.assertEqual(m["configured_maintenance_entry"](),helper.resolve())

if __name__ == "__main__":
    unittest.main()
