import importlib.util
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "weeklyVaultEvidence", Path(__file__).resolve().parents[1] / "server" / "weeklyVaultEvidence.py"
)
vault = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vault)


class VaultEvidenceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        (self.root / ".obsidian").mkdir()
        self.start = datetime(2026, 12, 13, 0, tzinfo=timezone(timedelta(hours=-3)))
        self.end = self.start + timedelta(days=7)

    def write_fixture(self, rel, changed):
        file = self.root / rel
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("PRIVATE_BODY_SENTINEL", encoding="utf-8")
        os.utime(file, (changed.timestamp(), changed.timestamp()))
        return file

    def test_half_open_scope_privacy_and_total_independent_of_cap(self):
        self.write_fixture("nested/ZULU.MD", self.start)
        self.write_fixture("alpha.md", self.end - timedelta(seconds=1))
        self.write_fixture("end.md", self.end)
        self.write_fixture(".hidden.md", self.start)
        self.write_fixture(".obsidian/secret.md", self.start)
        self.write_fixture("nested/Templates/template.md", self.start)
        self.write_fixture("file.txt", self.start)
        result = vault.collect_vault_evidence(self.root, self.start, self.end, include_titles=True, max_items=1)
        self.assertEqual((result["total_markdown"], result["modified_count"]), (3, 2))
        self.assertTrue(result["items_truncated"])
        self.assertEqual([x["title"] for x in result["items"]], ["alpha"])
        self.assertIsNone(result["items"][0]["description"])
        self.assertNotIn("PRIVATE_BODY_SENTINEL", json.dumps(result))
        projection = vault.collect_vault_evidence(self.root, self.start, self.end)
        self.assertEqual(projection["items"], [])
        self.assertNotIn("alpha", json.dumps(projection))

    def test_birthtime_is_separate_from_last_write(self):
        f = self.write_fixture("created.md", self.start)
        born = getattr(f.stat(), "st_birthtime", None)
        if not born:
            self.assertIsNone(vault.collect_vault_evidence(self.root, self.start, self.end)["created_count"])
            return
        before = datetime.fromtimestamp(born, timezone.utc) - timedelta(seconds=1)
        after = before + timedelta(seconds=3)
        # The fixture's mtime was backdated independently.
        self.write_fixture("created.md", before - timedelta(days=2))
        result = vault.collect_vault_evidence(self.root, before, after, include_titles=True)
        self.assertEqual((result["status"], result["created_count"], result["modified_count"]), ("observed", 1, 0))
        self.assertTrue(result["items"][0]["created_in_period"])
        self.assertFalse(result["items"][0]["modified_in_period"])

    def test_reads_only_bounded_explicit_frontmatter_for_locally_selected_recent_note(self):
        f = self.root / "described.md"
        f.write_text('---\ncreated: 2026-12-14\ndescription: "Fixture concise"\n---\nPRIVATE_BODY\n',
                     encoding="utf-8")
        born = getattr(f.stat(), "st_birthtime", None)
        if not born:
            self.skipTest("Filesystem does not expose creation time")
        before = datetime.fromtimestamp(born, timezone.utc) - timedelta(seconds=1)
        after = before + timedelta(seconds=3)
        result = vault.collect_vault_evidence(self.root, before, after, include_titles=True)
        self.assertEqual(result["items"][0]["description"], "Fixture concise")
        self.assertEqual(result["items"][0]["recorded_created_date"], "2026-12-14")
        self.assertEqual(result["items"][0]["description_status"], "explicit_frontmatter")
        self.assertNotIn("PRIVATE_BODY", json.dumps(result))
        self.assertNotIn("Fixture concise", json.dumps(vault.collect_vault_evidence(self.root, before, after)))
        f.write_text('---\ndescription: |\n  DO_NOT_REPORT\n---\nPRIVATE_BODY', encoding="utf-8")
        changed = vault.collect_vault_evidence(self.root, before, after, include_titles=True)
        self.assertIsNone(changed["items"][0]["description"])
        self.assertNotIn("DO_NOT_REPORT", json.dumps(changed))


    def test_local_tag_groups_and_links_are_metadata_only_and_mark_truncation(self):
        fixtures = [
            ("T\u00edtulo \u2728.md", 'tags:\n  - Trabalho\n  - "#trabalho"\n  - v\u00eddeo/estudo\ndescription: "Descri\u00e7\u00e3o expl\u00edcita"\n'),
            ("outro.md", "tags: [trabalho, lixo, https://example.invalid]\n"),
            ("out-of-range.md", "tags: [PrivadoDesconhecido]\n"),
        ]
        for i, (name, block) in enumerate(fixtures):
            f = self.root / name
            f.write_text("---\n"+block+"---\nPRIVATE_BODY #FakeTheme\n", encoding="utf-8")
            change = self.end if i == 2 else self.start
            os.utime(f, (change.timestamp(), change.timestamp()))
        result = vault.collect_vault_evidence(self.root, self.start, self.end, include_titles=True)
        t = result["themes"]
        self.assertEqual((t["scanned_items"], t["tagged_count"], t["description_count"], t["group_count"]), (2,2,1,3))
        self.assertEqual(t["references"][0]["label"].casefold(), "trabalho")
        self.assertEqual(t["references"][0]["count"], 2)
        note = next(n for n in result["items"] if n["title"].startswith("T"))
        self.assertEqual(note["description"], "Descri\u00e7\u00e3o expl\u00edcita")
        self.assertIn("%C3%AD", note["url"])
        self.assertFalse(any(s in json.dumps(result) for s in ("Private", "PRIVATE_BODY", "FakeTheme", "PrivadoDesconhecido", "example.invalid")))
        limited = vault.collect_vault_evidence(self.root, self.start, self.end, include_titles=True, max_items=1)
        self.assertEqual(limited["themes"]["status"], "partial")

    def test_unavailable_and_invalid_argument(self):
        self.assertIsNone(vault.collect_vault_evidence(self.root / "missing", self.start, self.end)["total_markdown"])
        with self.assertRaises(ValueError):
            vault.collect_vault_evidence(self.root, self.end, self.start)
        with self.assertRaises(ValueError):
            vault.collect_vault_evidence(self.root, self.start.replace(tzinfo=None), self.end)

    @unittest.skipUnless(os.name == "nt", "Windows junction behavior")
    def test_junction_is_not_followed(self):
        import subprocess
        with tempfile.TemporaryDirectory() as outside:
            Path(outside, "PRIVATE_OUTSIDE_TITLE.md").touch()
            link = self.root / "outside"
            subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(link), outside], check=True, capture_output=True)
            try:
                outcome = vault.collect_vault_evidence(self.root, self.start, self.end, include_titles=True)
                self.assertEqual(outcome["total_markdown"], 0)
            finally:
                link.rmdir()


if __name__ == "__main__":
    unittest.main()
