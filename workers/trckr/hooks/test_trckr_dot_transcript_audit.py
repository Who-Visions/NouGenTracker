import unittest

from trckr_dot_transcript_audit import audit


def page(items, cursor=None, thread="thread-test"):
    return {"threadId": thread, "items": items, "nextCursor": cursor}


def item(i, role, text, truncated=False):
    return {"id": i, "role": role, "text": text, "truncated": truncated}


class TranscriptAuditTest(unittest.TestCase):
    def test_transcript_separate_from_metering(self):
        u = item("1", "user", "one two")
        a = item("2", "assistant", "three")
        p = audit([page([a, u], "older"), page([u, item("3", "tool", "ignore")])], str.split)
        self.assertEqual((p["user_text_tokens"], p["assistant_text_tokens"]), (2, 1))
        self.assertEqual(p["unique_visible_items"], 2)
        self.assertIsNone(p["runtime_input_tokens"])
        self.assertIsNone(p["cache_tokens"])

    def test_truncated_and_missing_page(self):
        p = audit([page([item("x", "user", "part", True)], "older")], str.split)
        self.assertEqual(p["truncated_visible_items"], 1)
        self.assertFalse(p["terminal_page_present"])

    def test_conflicting_duplicates_rejected(self):
        with self.assertRaisesRegex(ValueError, "conflicting"):
            audit([page([item("x", "user", "one")]), page([item("x", "user", "two")])], str.split)

    def test_mixed_threads_rejected(self):
        with self.assertRaisesRegex(ValueError, "same thread"):
            audit([page([]), page([], thread="different")], str.split)


if __name__ == "__main__":
    unittest.main()
