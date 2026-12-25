"""Ownership/retention checks for promotion fixtures; no listeners are started."""
import contextlib
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import local_runtime_promotion_fixture as fixture


class FixtureCleanupTest(unittest.TestCase):
    def setUp(self):
        self.profile = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.stderr = self.enterContext(contextlib.redirect_stderr(io.StringIO()))
        self.adapter = self.enterContext(patch.object(fixture, "m"))
        self.winapi = self.enterContext(patch.object(fixture, "_winapi"))
        self.winapi.SYNCHRONIZE = 0x100000
        self.winapi.WAIT_OBJECT_0 = 0
        self.winapi.WAIT_TIMEOUT = 258
        self.winapi.OpenProcess.return_value = 72
        self.winapi.WaitForSingleObject.side_effect = lambda _, ms: 258 if ms == 0 else 0
        self.owner = {"generation": "a" * 32, "pid": 58999}
        self.port = 44910
        self.adapter.receipt.return_value = (
            self.profile,
            {"phase": "ready", "port": self.port, "host": "psikchat-fixture.localhost"},
        )
        self.adapter.port_pid.return_value = self.owner["pid"]
        self.adapter.listening.return_value = True

    def test_clean_exit_removes_only_slot(self):
        outside = self.profile / "unrelated"
        outside.touch()
        with fixture.promotion_slot(self.profile) as slot:
            (slot / "active.json").touch()
        self.assertFalse(slot.exists())
        self.assertTrue(outside.exists())

    def test_body_failure_preserves_early_manifest_even_without_pointer(self):
        with self.assertRaisesRegex(TimeoutError, "launch timeout"):
            with fixture.promotion_slot(self.profile) as slot:
                (slot / "manifest.json").write_text("retained", encoding="utf-8")
                raise TimeoutError("launch timeout")
        self.assertEqual((slot / "manifest.json").read_text(encoding="utf-8"), "retained")
        self.assertFalse((slot / "active.json").exists())
        self.assertIn(str(slot), self.stderr.getvalue())

    def test_missing_receipt_or_wrong_pid_retains_slot_without_commands(self):
        for current, pattern in (
            (None, "no verified owner"),
            (self.owner, "ownership could not be verified")
        ):
            with self.subTest(pattern=pattern):
                self.adapter.port_pid.return_value = self.owner["pid"] + 1
                with self.assertRaisesRegex(RuntimeError, pattern):
                    with fixture.promotion_slot(self.profile) as slot:
                        (slot / "status.json").touch()
                        fixture.stop_verified_fixture_owner(slot, self.port, current)
                self.assertTrue((slot / "status.json").exists())
                self.adapter.command.assert_not_called()

    def test_stop_timeout_keeps_identity_and_does_not_replay(self):
        def timeout_stop(slot, current, op, phase):
            if op == "stop":
                raise TimeoutError("stop timeout")
        self.adapter.command.side_effect = timeout_stop
        with self.assertRaisesRegex(TimeoutError, "stop timeout"):
            with fixture.promotion_slot(self.profile) as slot:
                (slot / "status.json").touch()
                fixture.stop_verified_fixture_owner(slot, self.port, self.owner)
        self.assertTrue((slot / "status.json").exists())
        self.assertEqual(
            [x.args[2:] for x in self.adapter.command.call_args_list],
            [("freeze", "held"), ("stop", "stopped")],
        )
        self.adapter.wait.assert_not_called()

    def test_verified_ready_owner_is_drained_once_and_checked_after_stop(self):
        with fixture.promotion_slot(self.profile) as slot:
            self.adapter.listening.side_effect = [True, False]
            self.adapter.wait.side_effect = lambda check, _: self.assertTrue(check())
            fixture.stop_verified_fixture_owner(slot, self.port, self.owner)
            self.assertEqual(
                [x.args for x in self.adapter.command.call_args_list],
                [(slot, self.owner, "freeze", "held"), (slot, self.owner, "stop", "stopped")],
            )
        self.assertFalse(slot.exists())

    def test_unbound_generation_without_receipt_is_retained(self):
        self.adapter.listening.return_value = False
        with self.assertRaisesRegex(RuntimeError, "no verified owner"):
            with fixture.promotion_slot(self.profile) as slot:
                control = slot / self.owner["generation"]
                control.mkdir()
                (control / "manifest.json").touch()
                fixture.stop_verified_fixture_owner(slot, self.port, None)
        self.assertTrue((control / "manifest.json").exists())
        self.adapter.command.assert_not_called()
        self.winapi.OpenProcess.assert_not_called()

    def test_stopped_receipt_with_live_process_retains_control(self):
        self.adapter.receipt.return_value[1]["phase"] = "stopped"
        self.adapter.listening.return_value = False
        self.winapi.WaitForSingleObject.side_effect = None
        self.winapi.WaitForSingleObject.return_value = 258
        with self.assertRaisesRegex(TimeoutError, "exit not verified"):
            with fixture.promotion_slot(self.profile) as slot:
                (slot / "status.json").touch()
                fixture.stop_verified_fixture_owner(slot, self.port, self.owner)
        self.assertTrue((slot / "status.json").exists())
        self.adapter.command.assert_not_called()
        self.winapi.CloseHandle.assert_called_once_with(72)

    def test_stop_timeout_in_process_wait_never_replays_stop(self):
        self.winapi.WaitForSingleObject.side_effect = [258, 258]
        with self.assertRaisesRegex(TimeoutError, "exit not verified"):
            with fixture.promotion_slot(self.profile) as slot:
                (slot / "status.json").touch()
                fixture.stop_verified_fixture_owner(slot, self.port, self.owner)
        self.assertTrue((slot / "status.json").exists())
        self.assertEqual([x.args[2:] for x in self.adapter.command.call_args_list],
                         [("freeze", "held"), ("stop", "stopped")])
        self.winapi.CloseHandle.assert_called_once_with(72)

    def test_stopped_receipt_with_absent_pid_can_finish(self):
        self.adapter.receipt.return_value[1]["phase"] = "stopped"
        self.adapter.listening.return_value = False
        error = OSError("Process not found")
        error.winerror = 87
        self.winapi.OpenProcess.side_effect = error
        self.adapter.wait.side_effect = lambda check, _: self.assertTrue(check())
        with fixture.promotion_slot(self.profile) as slot:
            fixture.stop_verified_fixture_owner(slot, self.port, self.owner)
        self.assertFalse(slot.exists())
        self.adapter.command.assert_not_called()

    def test_even_valid_receipt_cannot_target_official_port(self):
        self.adapter.receipt.return_value[1]["port"] = 18863
        with self.assertRaisesRegex(RuntimeError, "ownership could not be verified"):
            fixture.stop_verified_fixture_owner(self.profile, 18863, self.owner)
        self.adapter.command.assert_not_called()


if __name__=="__main__":
    unittest.main()
