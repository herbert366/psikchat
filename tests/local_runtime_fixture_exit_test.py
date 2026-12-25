"""Live Windows process/receipt regression for the disposable promotion harness."""
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time
import unittest

import local_runtime_promotion_fixture as fixture


def owner(control, exit_delay):
    """Bounded synthetic owner; never uses an application database or official port."""
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        assert port != 18863
        listener.listen()
        state = dict(generation=control.name, pid=os.getpid(), port=port,
                     host="psikchat-fixture.localhost", phase="held", sequence=0, id=None)
        fixture.m.atomic(control/"status.json", state)
        command = fixture.m.wait(lambda: fixture.m.read(control/"command.json"), 20)
        assert command["op"] == "stop" and command["sequence"] == 1
        assert command["generation"] == control.name
        # Match real owner ordering: close listener, publish stopped, then exit later.
        listener.close()
        state.update(phase="stopped", sequence=1, id=command["id"])
        fixture.m.atomic(control/"status.json", state)
        time.sleep(exit_delay)


class FixtureExitTest(unittest.TestCase):
    def test_stop_receipt_is_not_process_exit(self):
        with fixture.promotion_slot(Path(os.environ["LOCALAPPDATA"]).resolve()) as slot:
            control = slot/secrets.token_hex(16)
            control.mkdir()
            child = subprocess.Popen([sys.executable, "-B", __file__, "--owner", str(control), "4"],
                                     creationflags=subprocess.CREATE_NO_WINDOW)
            try:
                state = fixture.m.wait(lambda: fixture.m.read(control/"status.json"), 10)
                self.assertEqual(state["pid"], child.pid)
                self.assertNotEqual(state["port"], 18863)
                start = time.monotonic()
                fixture.stop_verified_fixture_owner(
                    slot, state["port"], {"generation": control.name, "pid": child.pid})
                self.assertFalse(fixture.m.listening(state["port"]))
                self.assertEqual(fixture.m.read(control/"status.json")["phase"], "stopped")
                print("STOP_RETURN seconds=%.3f child_exit=%r" % (time.monotonic()-start, child.poll()), flush=True)
                self.assertEqual(child.poll(), 0, "returned before exact owned process exited")
            finally:
                # Cleanup proof is natural exit of the owned child, not a PID kill.
                child.wait(timeout=25)
        self.assertFalse(slot.exists())


    def test_process_exit_timeout_retains_receipt_without_replay(self):
        with self.assertRaisesRegex(TimeoutError, "exit not verified"):
            with fixture.promotion_slot(Path(os.environ["LOCALAPPDATA"]).resolve()) as slot:
                control = slot/secrets.token_hex(16)
                control.mkdir()
                child = subprocess.Popen([sys.executable, "-B", __file__, "--owner", str(control), "9"],
                                         creationflags=subprocess.CREATE_NO_WINDOW)
                try:
                    state = fixture.m.wait(lambda: fixture.m.read(control/"status.json"), 10)
                    self.assertEqual(state["pid"], child.pid)
                    fixture.stop_verified_fixture_owner(
                        slot, state["port"], {"generation": control.name, "pid": child.pid})
                finally:
                    # The only child is our fixture and it exits naturally.
                    self.assertEqual(child.wait(timeout=25), 0)
        status = fixture.m.read(control/"status.json")
        self.assertEqual(status["phase"], "stopped")
        self.assertEqual(status["sequence"], 1)
        self.assertEqual(fixture.m.read(control/"command.json")["sequence"], 1)
        self.assertFalse(fixture.m.listening(status["port"]))
        print("TIMEOUT_RETAIN path=%s child_exit=0 sequence=1" % slot, flush=True)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--owner":
        owner(Path(sys.argv[2]), float(sys.argv[3]))
    else:
        unittest.main()
