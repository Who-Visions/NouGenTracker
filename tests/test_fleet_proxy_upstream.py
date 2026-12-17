"""Dynamic upstream resolution in fleet/fleet_usage_proxy.py."""
import importlib
import json
import os
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import requests

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "fleet"))
ENV_KEYS = ("FLEET_OLLAMA_UPSTREAM", "FLEET_OLLAMA_UPSTREAM_PORT", "NOUGEN_OLLAMA_PORTS",
            "FLEET_OLLAMA_FALLBACK_PORTS")


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _FakeUpstream(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, obj):
        data = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._send({"version": "test"})

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
        self._send({"model": "m", "done": True, "prompt_eval_count": 3, "eval_count": 2,
                    "port": self.server.server_address[1]})


def _serve(handler, port):
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


@pytest.fixture
def proxy(monkeypatch, tmp_path):
    for k in ENV_KEYS:
        monkeypatch.delenv(k, raising=False)
    mod = importlib.reload(importlib.import_module("fleet_usage_proxy"))
    monkeypatch.setattr(mod, "STATE_FILE", str(tmp_path / "upstream_url"))
    monkeypatch.setattr(mod, "_record_from_final", lambda *a: None)
    return mod


def test_candidates_order_dedupe_and_skip_own_port(proxy, monkeypatch, tmp_path):
    monkeypatch.setenv("FLEET_PROXY_PORT", "11434")
    monkeypatch.setenv(ENV_KEYS[1], "9434")
    monkeypatch.setenv(ENV_KEYS[2], "11434,9434,24434")
    (tmp_path / "upstream_url").write_text("http://127.0.0.1:18080\n")
    assert proxy.candidate_ports() == [9434, 24434, 18080, 11436]


def test_explicit_url_wins(proxy, monkeypatch):
    monkeypatch.setenv(ENV_KEYS[0], "http://127.0.0.1:1/")
    assert proxy.resolve_upstream() == "http://127.0.0.1:1"


def test_skips_dead_port_and_another_proxy(proxy, monkeypatch):
    dead, other_proxy, real = _free_port(), _free_port(), _free_port()
    _serve(proxy.Handler, other_proxy)
    _serve(_FakeUpstream, real)
    monkeypatch.setenv("FLEET_PROXY_PORT", str(_free_port()))
    monkeypatch.setenv(ENV_KEYS[2], f"{dead},{other_proxy},{real}")
    assert proxy.resolve_upstream(force=True) == f"http://127.0.0.1:{real}"


def test_reprobes_when_upstream_moves(proxy, monkeypatch):
    first, second, me = _free_port(), _free_port(), _free_port()
    srv = _serve(_FakeUpstream, first)
    monkeypatch.setenv("FLEET_PROXY_PORT", str(me))
    monkeypatch.setenv(ENV_KEYS[2], f"{first},{second}")
    _serve(proxy.Handler, me)
    url = f"http://127.0.0.1:{me}/api/generate"
    assert requests.post(url, json={}, timeout=10).json()["port"] == first
    srv.shutdown()
    srv.server_close()
    _serve(_FakeUpstream, second)
    assert requests.post(url, json={}, timeout=10).json()["port"] == second


def test_self_loop_fails_fast(proxy, monkeypatch):
    me = _free_port()
    monkeypatch.setenv(ENV_KEYS[0], f"http://127.0.0.1:{me}")
    _serve(proxy.Handler, me)
    r = requests.post(f"http://127.0.0.1:{me}/api/generate", json={}, timeout=10)
    assert r.status_code == 508


def test_no_upstream_clears_cache(proxy, monkeypatch):
    real = _free_port()
    srv = _serve(_FakeUpstream, real)
    monkeypatch.setenv("FLEET_PROXY_PORT", str(_free_port()))
    monkeypatch.setenv(ENV_KEYS[2], str(real))
    monkeypatch.setenv("FLEET_OLLAMA_FALLBACK_PORTS", "")
    assert proxy.resolve_upstream() == f"http://127.0.0.1:{real}"
    srv.shutdown()
    srv.server_close()
    assert proxy.resolve_upstream(force=True) is None
