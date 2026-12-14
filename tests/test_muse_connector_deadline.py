"""Absolute deadline tests for the Muse MCP client. No outbound IO."""
import importlib.util
import io
import json
from http.client import HTTPResponse
from pathlib import Path
import socket
import sys
import threading
import time
import types
import unittest
from unittest.mock import patch
from email.message import Message


def _load_client():
    client_path = Path(__file__).resolve().parents[1] / "muse-connector" / "bin" / "client.py"
    spec = importlib.util.spec_from_file_location("muse_deadline_client", client_path)
    module = importlib.util.module_from_spec(spec)
    stub = types.ModuleType("dynamic_credentials")
    stub.DynamicCredentialError = RuntimeError
    stub.add_surrogate_to_request = lambda *args, **kwargs: None
    with patch.dict(sys.modules, {"dynamic_credentials": stub}):
        spec.loader.exec_module(module)
    return module


client = _load_client()
REPLY = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"ok": True}}).encode()
SSE_REPLY = b"data: " + REPLY + b"\n\n"


class _Response(io.BytesIO):
    status = 200

    def __init__(self, body, content_type, session=None):
        super().__init__(body)
        self.headers = Message()
        self.headers["Content-Type"] = content_type
        if session:
            self.headers["Mcp-Session-Id"] = session


class _Block:
    def __init__(self):
        self.entered = threading.Event()
        self.released = threading.Event()
        self.finished = threading.Event()

    def run(self, then):
        self.entered.set()
        self.released.wait(0.75)  # fallback stops a regressed test without hanging
        try:
            return then()
        finally:
            self.finished.set()


class DeadlineTests(unittest.TestCase):
    def _blocked_response(self, content_type, body, method):
        block = _Block()
        response = _Response(body, content_type)
        original = getattr(response, method)
        setattr(response, method, lambda: block.run(original))
        try:
            with self.assertRaisesRegex(client.McpError, "total deadline"):
                client.Client.read_result(response, 1, time.monotonic() + 0.15)
            self.assertTrue(block.entered.is_set(), "fixture must have entered the blocking read")
            self.assertFalse(block.finished.is_set(), "return at deadline, not after the read finishes")
        finally:
            block.released.set()

    def test_single_blocked_json_read(self):
        self._blocked_response("application/json", REPLY, "read")

    def test_single_blocked_sse_line(self):
        self._blocked_response("text/event-stream", SSE_REPLY, "readline")

    def test_httpresponse_body_wait_is_bounded_over_socketpair(self):
        # A local socketpair exercises urllib's actual buffered HTTP reader;
        # no listener, network address, credentials, or provider is involved.
        reader, writer = socket.socketpair()
        response = HTTPResponse(reader)
        read_finished = threading.Event()

        def release_body():
            try:
                writer.sendall(REPLY[1:])
            except OSError:
                pass

        original = response.read

        def tracked_read():
            try:
                return original()
            finally:
                read_finished.set()

        response.read = tracked_read
        fallback = threading.Timer(0.75, release_body)
        try:
            writer.sendall(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                + f"Content-Length: {len(REPLY)}\r\n\r\n".encode()
                + REPLY[:1]
            )
            response.begin()
            fallback.start()
            with self.assertRaisesRegex(client.McpError, "total deadline"):
                client.Client.read_result(response, 1, time.monotonic() + 0.15)
            self.assertFalse(read_finished.is_set(), "the real response read is still blocked")
        finally:
            fallback.cancel()
            release_body()
            read_finished.wait(0.5)
            response.close()
            reader.close()
            writer.close()

    def test_send_does_not_wait_for_headers_or_replay_after_timeout(self):
        block = _Block()
        closed = threading.Event()
        transport = client.Client()
        calls = []

        class Reply(_Response):
            def close(self):
                try:
                    super().close()
                finally:
                    closed.set()

        class Opener:
            def open(self, request, timeout):
                calls.append(timeout)
                return block.run(lambda: Reply(REPLY, "application/json", session="late-session"))

        transport.opener = Opener()
        try:
            with patch.object(client, "REQUEST_TIMEOUT", 0.15):
                with self.assertRaisesRegex(client.McpError, "total deadline"):
                    transport.send("tools/list", {})
            self.assertTrue(block.entered.is_set())
            self.assertFalse(block.finished.is_set())
            self.assertEqual(len(calls), 1)
            self.assertGreater(calls[0], 0)
            self.assertLessEqual(calls[0], 0.15)
            self.assertIsNone(transport.session)
        finally:
            block.released.set()
        self.assertTrue(closed.wait(0.5), "the worker closes the response on unwind")
        self.assertIsNone(transport.session, "a late response cannot mutate the client")

    def test_fast_json_and_sse_replies_remain_compatible(self):
        for content_type, body in [("application/json", REPLY), ("text/event-stream", SSE_REPLY)]:
            with self.subTest(content_type=content_type):
                response = _Response(body, content_type)
                self.assertEqual(
                    client.Client.read_result(response, 1, time.monotonic() + 1),
                    {"ok": True},
                )


if __name__ == "__main__":
    unittest.main()
