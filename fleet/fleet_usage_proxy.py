"""Fleet usage proxy — transparent logging shim in front of local Ollama.

Sits on the port every fleet client already hits (default 11434) and forwards
to the real Ollama upstream (default 127.0.0.1:11436). For /api/generate and
/api/chat it tees the response stream to capture exact token counts
(prompt_eval_count / eval_count) into the fleet usage ledger, so EVERY local
Gemma/Ollama call — router-routed or hardcoded — is tracked going forward.

Inference correctness comes first: bytes are forwarded faithfully (streaming
preserved); logging is a best-effort side effect that can never break a call.

Env:
  FLEET_PROXY_HOST       bind host        (default 127.0.0.1)
  FLEET_PROXY_PORT       listen port      (default 11434)
  FLEET_OLLAMA_UPSTREAM  real ollama url; when set it is used as-is
  FLEET_OLLAMA_UPSTREAM_PORT, NOUGEN_OLLAMA_PORTS, ~/.nougen/state/ollama_url,
  FLEET_OLLAMA_FALLBACK_PORTS (default 11436)
                         candidate upstream ports, probed in that order when
                         FLEET_OLLAMA_UPSTREAM is unset; the proxy's own port
                         and anything that answers as this proxy are skipped.
                         The pick is cached and re-resolved on a connect error.
"""
import os
import sys
import json
import logging
import threading
from urllib.parse import urlparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import requests

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "gui_api", "services"))
from fleet_usage_log import log_fleet_usage  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s [fleet-proxy] %(message)s")
logger = logging.getLogger("fleet_usage_proxy")

SERVER_TAG = "fleet-usage-proxy"
HOP_HEADER = "X-Fleet-Usage-Proxy-Hop"  # set on forwarded requests; seeing it again means a loop
STATE_FILE = os.path.join(os.path.expanduser("~"), ".nougen", "state", "ollama_url")
_upstream_lock = threading.Lock()
_upstream = None


def _own_port():
    return int(os.environ.get("FLEET_PROXY_PORT", "11434"))


def _ports_from(value):
    out = []
    for part in (value or "").replace(";", ",").split(","):
        part = part.strip()
        if part.isdigit():
            out.append(int(part))
    return out


def candidate_ports():
    """Ordered, de-duplicated upstream ports, never including our own."""
    ports = _ports_from(os.environ.get("FLEET_OLLAMA_UPSTREAM_PORT"))
    ports += _ports_from(os.environ.get("NOUGEN_OLLAMA_PORTS"))
    try:
        with open(STATE_FILE, encoding="utf-8") as fh:
            port = urlparse(fh.read().strip()).port
        if port:
            ports.append(port)
    except (OSError, ValueError):
        pass
    ports += _ports_from(os.environ.get("FLEET_OLLAMA_FALLBACK_PORTS", "11436"))
    seen, own = set(), _own_port()
    return [p for p in ports if p != own and not (p in seen or seen.add(p))]


def _is_ollama(base):
    try:
        r = requests.get(base + "/api/version", timeout=2)
    except requests.RequestException:
        return False
    if SERVER_TAG in r.headers.get("Server", ""):
        return False  # another copy of this proxy; following it would loop
    try:
        return r.ok and "version" in r.json()
    except ValueError:
        return False


def resolve_upstream(force=False):
    """Return the real Ollama base URL, probing candidates when needed."""
    global _upstream
    explicit = os.environ.get("FLEET_OLLAMA_UPSTREAM", "").strip()
    if explicit:
        return explicit.rstrip("/")
    with _upstream_lock:
        if _upstream and not force:
            return _upstream
        for port in candidate_ports():
            base = f"http://127.0.0.1:{port}"
            if _is_ollama(base):
                if base != _upstream:
                    logger.info(f"upstream -> {base}")
                _upstream = base
                return base
        logger.warning(f"no Ollama answered on {candidate_ports()}")
        _upstream = None  # never hand back a URL that just failed to answer
        return None
LOG_PATHS = ("/api/generate", "/api/chat")
HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
              "te", "trailers", "transfer-encoding", "upgrade", "content-length"}


def _record_from_final(obj, path):
    """Pull token counts out of a final ollama response object and log them."""
    try:
        if not isinstance(obj, dict):
            return
        if obj.get("prompt_eval_count") is None and obj.get("eval_count") is None:
            return
        log_fleet_usage(
            provider="Ollama (local)",
            model=obj.get("model") or "unknown",
            input_tokens=obj.get("prompt_eval_count") or 0,
            output_tokens=obj.get("eval_count") or 0,
            lane="local",
            source=f"ollama-proxy{path}",
        )
    except Exception:
        pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = SERVER_TAG + "/1.1"

    def log_message(self, *args):  # silence default access logging
        pass

    def _body(self):
        length = int(self.headers.get("Content-Length", 0) or 0)
        return self.rfile.read(length) if length else None

    def _fwd_headers(self):
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_BY_HOP}
        headers[HOP_HEADER] = "1"
        return headers

    def _proxy(self, method):
        body = self._body()
        if self.headers.get(HOP_HEADER):
            # Our own forwarded request came back: the upstream (explicit URL,
            # alias or a peer proxy) points at a proxy. Fail fast, never recurse.
            self.send_error(508, "fleet usage proxy loop detected")
            return
        up, err = None, None
        for attempt in (0, 1):
            base = resolve_upstream(force=attempt == 1)
            if not base:
                err = "no Ollama upstream found"
                break
            try:
                up = requests.request(method, base + self.path, headers=self._fwd_headers(),
                                      data=body, stream=True, timeout=600)
                break
            except requests.ConnectionError as e:
                err = e  # upstream moved or restarted: re-probe once
            except Exception as e:
                err = e
                break
        if up is None:
            self.send_error(502, f"upstream unreachable: {err}")
            return

        self.send_response(up.status_code)
        for k, v in up.headers.items():
            if k.lower() not in HOP_BY_HOP:
                self.send_header(k, v)
        self.send_header("Connection", "close")
        self.end_headers()

        log_this = method == "POST" and self.path in LOG_PATHS
        last_json = None
        try:
            for chunk in up.iter_lines(decode_unicode=False):
                if chunk is None:
                    continue
                # Faithfully forward the line (ollama streams NDJSON).
                self.wfile.write(chunk + b"\n")
                self.wfile.flush()
                if log_this and chunk.strip():
                    try:
                        obj = json.loads(chunk)
                        if isinstance(obj, dict) and (obj.get("done") or obj.get("eval_count") is not None):
                            last_json = obj
                    except Exception:
                        pass
        except Exception as e:
            logger.warning(f"stream relay error on {self.path}: {e}")
        finally:
            up.close()

        if log_this and last_json is not None:
            _record_from_final(last_json, self.path)

    def do_GET(self):
        self._proxy("GET")

    def do_POST(self):
        self._proxy("POST")

    def do_DELETE(self):
        self._proxy("DELETE")

    def do_PUT(self):
        self._proxy("PUT")

    def do_HEAD(self):
        self._proxy("HEAD")


def main():
    host = os.environ.get("FLEET_PROXY_HOST", "127.0.0.1")
    port = int(os.environ.get("FLEET_PROXY_PORT", "11434"))
    logger.info(f"listening on {host}:{port} -> upstream {resolve_upstream()}")
    ThreadingHTTPServer((host, port), Handler).serve_forever()


if __name__ == "__main__":
    main()
