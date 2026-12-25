import json
import os
from datetime import date
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import fleet_dailies
import tracker_live


class TrackerMachineNamesTest(unittest.TestCase):
    def test_mesh_peers_match_export_keys_and_dedupe(self):
        peers = {
            "home": {},
            "Desk.Foo": {},
            "another-node": {"machine": "DESK_FOO"},
            "Space Box": {},
        }
        with patch.dict(os.environ, {"NOUGEN_MACHINE": "Home.Box", "NOUGENTRACKER_EXPECTED_MACHINES": ""}), \
             patch.object(tracker_live.mesh, "node", return_value="home"), \
             patch.object(tracker_live.mesh, "nodes", return_value=peers):
            self.assertEqual(tracker_live.local_machine(), fleet_dailies.resolve_machine())
            self.assertEqual(tracker_live.expected_machines(), ["desk-foo", "home-box", "space-box"])

    def test_env_and_direct_aliases_find_one_published_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            directory = root / "dailies" / fleet_dailies.slugify_machine("Desk.Foo")
            directory.mkdir(parents=True)
            (directory / "2026-01-12.json").write_text(json.dumps({
                "date": "2026-01-12", "machine": "desk-foo", "partial": False,
            }), encoding="utf-8")
            with patch.dict(os.environ, {"NOUGENTRACKER_EXPECTED_MACHINES": "Desk.Foo,desk_foo",
                                         "NOUGENTRACKER_EXPECTED_OFFLINE_MACHINES": "Desk Foo"}):
                for explicit in (None, ["Desk Foo", "DESK__foo"]):
                    status = tracker_live.inspect_tracker(root, explicit, today=date(2026, 1, 12))
                    self.assertEqual(len(status["machines"]), 1)
                    self.assertEqual(status["machines"][0]["state"], "fresh")
                    self.assertTrue(status["machines"][0]["expected_offline"])

    def test_path_and_empty_slug_are_rejected(self):
        for label in ("../desk.foo", "a\\desk", "..."):
            with self.subTest(label=label), self.assertRaisesRegex(ValueError, "invalid machine name"):
                tracker_live.inspect_tracker(Path("."), [label])


if __name__ == "__main__":
    unittest.main()
