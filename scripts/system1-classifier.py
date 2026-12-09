#!/usr/bin/env python3
"""Disposable System-1 milestone tier classifier sidecar for vascular plexus.

Exposes POST /decide accepting:
  {"text": "...", "labels": ["low", "mid", "high"], "metadata": {...}}
and returning:
  {"label": "low"|"mid"|"high", "confidence": 0.0..1.0, "reason": "..."}

Supported backends (SYSTEM1_BACKEND):
  - gliner       : fastino/GLiNER2.5-Decide on CPU (requires `uv run --with gliner2 ...`)
  - laya         : convaiinnovations/laya on CPU (requires `uv run --with laya ...`)
  - openai-local : calls local C++ llama-swap /v1/chat/completions (zero ML deps)
  - heuristic    : instant deterministic fallback (zero deps)
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HIGH_RE = re.compile(
    r"\b(architect|architecture|security|sandbox|isolation|concurrency|deadlock|"
    r"consensus|crypto|passkey|tla|kani|migration|schema|protocol|compiler|"
    r"refactor\s+across|multi-crate|orchestrat)\b",
    re.I,
)
LOW_RE = re.compile(
    r"\b(docstring|readme|comment|format|lint\s+fix|rename|typo|scaffold|"
    r"boilerplate|changelog|badge|css|color|label|copy\s+edit|fixture)\b",
    re.I,
)


def classify_heuristic(text: str, deps: int = 0) -> dict:
    if HIGH_RE.search(text):
        return {"label": "high", "confidence": 0.75, "reason": "heuristic:high-signal"}
    if LOW_RE.search(text) and deps == 0:
        return {"label": "low", "confidence": 0.72, "reason": "heuristic:low-signal"}
    return {"label": "mid", "confidence": 0.65, "reason": "heuristic:default-mid"}


def make_openai_local_classifier(endpoint: str, model: str):
    url = endpoint.rstrip("/") + "/chat/completions"

    def _classify(text: str, labels: list[str], deps: int) -> dict:
        payload = json.dumps(
            {
                "model": model,
                "temperature": 0.0,
                "max_tokens": 64,
                "response_format": {"type": "json_object"},
                "messages": [
                    {
                        "role": "system",
                        "content": (
                            f"Classify the engineering task difficulty into one of {labels}. "
                            'Reply ONLY JSON: {"label":"low|mid|high","confidence":0.8,"reason":"short"}'
                        ),
                    },
                    {"role": "user", "content": text[:2000]},
                ],
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            url, data=payload, headers={"content-type": "application/json"}, method="POST"
        )
        with urllib.request.urlopen(req, timeout=3.0) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        content = body["choices"][0]["message"]["content"]
        parsed = json.loads(content)
        label = parsed.get("label", "")
        if label not in labels:
            return classify_heuristic(text, deps)
        return {
            "label": label,
            "confidence": float(parsed.get("confidence", 0.8)),
            "reason": str(parsed.get("reason", f"openai-local:{model}")),
        }

    return _classify


def make_gliner_classifier(model_id: str):
    from gliner2 import GLiNER2  # type: ignore[import-not-found]

    model = GLiNER2.from_pretrained(model_id)

    def _classify(text: str, labels: list[str], deps: int) -> dict:
        res = model.classify_text(text[:2000], {"difficulty": labels})
        raw = res.get("difficulty")
        label = raw[0] if isinstance(raw, list) and raw else raw
        if label not in labels:
            return classify_heuristic(text, deps)
        return {"label": label, "confidence": 0.85, "reason": f"gliner:{model_id}"}

    return _classify


def make_laya_classifier(model_id: str):
    from laya import Laya  # type: ignore[import-not-found]

    model = Laya.from_pretrained(model_id)

    def _classify(text: str, labels: list[str], deps: int) -> dict:
        res = model.decide(text[:2000], options=labels)
        label = res.get("choice") if isinstance(res, dict) else str(res)
        if label not in labels:
            return classify_heuristic(text, deps)
        conf = float(res.get("confidence", 0.85)) if isinstance(res, dict) else 0.85
        return {"label": label, "confidence": conf, "reason": f"laya:{model_id}"}

    return _classify


def load_backend():
    backend = os.environ.get("SYSTEM1_BACKEND", "heuristic").strip().lower()
    if backend == "openai-local":
        endpoint = os.environ.get("VASCULAR_LOCAL_LLM_URL", "http://127.0.0.1:8001/v1")
        model = os.environ.get("SYSTEM1_MODEL", "qwen3-8b")
        return backend, make_openai_local_classifier(endpoint, model)
    if backend == "gliner":
        model_id = os.environ.get("SYSTEM1_MODEL", "fastino/GLiNER2.5-Decide")
        return backend, make_gliner_classifier(model_id)
    if backend == "laya":
        model_id = os.environ.get("SYSTEM1_MODEL", "convaiinnovations/laya")
        return backend, make_laya_classifier(model_id)
    return "heuristic", lambda text, _labels, deps: classify_heuristic(text, deps)


def main() -> None:
    host = os.environ.get("SYSTEM1_HOST", "127.0.0.1")
    port = int(os.environ.get("SYSTEM1_PORT", "8791"))
    backend_name, classify_fn = load_backend()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:
            if self.path == "/health":
                body = json.dumps({"ok": True, "backend": backend_name}).encode("utf-8")
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_error(404)

        def do_POST(self) -> None:
            if self.path not in ("/decide", "/classify"):
                self.send_error(404)
                return
            length = int(self.headers.get("content-length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            req = json.loads(raw.decode("utf-8"))
            text = str(req.get("text", ""))
            labels = list(req.get("labels", ["low", "mid", "high"]))
            deps = int((req.get("metadata") or {}).get("deps", 0))
            try:
                out = classify_fn(text, labels, deps)
            except Exception as exc:  # noqa: BLE001
                out = classify_heuristic(text, deps)
                out["reason"] = f"fallback({exc.__class__.__name__})"
            body = json.dumps(out).encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer((host, port), Handler)
    print(json.dumps({"ok": True, "backend": backend_name, "url": f"http://{host}:{port}/decide"}), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
