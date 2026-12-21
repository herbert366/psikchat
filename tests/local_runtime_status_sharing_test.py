import importlib.util
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import MagicMock, patch

adapter=Path(__file__).resolve().parents[1]/'scripts'/'safe-maintenance-local-runtime.py'
spec=importlib.util.spec_from_file_location('receipt_adapter',adapter)
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class StatusSharing(TestCase):
    def test_recovers_from_windows_status_replacement(self):
        p=MagicMock(name='path')
        p.name='status.json'
        p.read_text.side_effect=[PermissionError(13,'sharing'),PermissionError(13,'sharing'),'{"phase":"stopped"}']
        with patch.object(m.time,'sleep') as delay:
            self.assertEqual(m.read(p),dict(phase='stopped'))
            self.assertEqual([c.args[0] for c in delay.call_args_list],[.025,.05])
        self.assertEqual(p.read_text.call_count,3)

    def test_persistent_status_denial_remains_bounded(self):
        p=MagicMock(name='path');p.name='status.json'
        p.read_text.side_effect=PermissionError(13,'persistent denial')
        with patch.object(m.time,'sleep') as delay, self.assertRaises(PermissionError):
            m.read(p)
        self.assertEqual(p.read_text.call_count,6)
        self.assertEqual(delay.call_count,5)

    def test_permissions_on_a_manifest_still_fail_immediately(self):
        p=MagicMock(name='path');p.name='manifest.json'
        p.read_text.side_effect=PermissionError(13,'denied')
        with patch.object(m.time,'sleep') as delay, self.assertRaises(PermissionError):
            m.read(p)
        delay.assert_not_called()
        p.read_text.assert_called_once()

if __name__=='__main__': main()
