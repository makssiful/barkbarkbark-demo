#!/usr/bin/env python3
"""
barkbarkbark local STT sidecar — faster-whisper over plain HTTP.

Binds 127.0.0.1 only (Tailscale already fronts the Node app). Node POSTs raw
audio bytes; we write a temp file, transcribe, return JSON.

Env:
  STT_HOST          default 127.0.0.1
  STT_PORT          default 8091
  STT_MODEL         default base  (tiny/base/small/medium/large-v3)
  STT_DEVICE        default cpu
  STT_COMPUTE_TYPE  default int8  (cpu) / float16 (cuda)

POST /transcribe
  Body: raw audio bytes (webm/opus, wav, mp3, … — needs ffmpeg on PATH)
  Headers:
    Content-Type: audio/* or application/octet-stream
    X-Filename: optional original name (for suffix)
    X-Lang: optional language code (e.g. en); omit for auto
  Response: { "text": "...", "engine": "faster-whisper", "model": "...", "duration_ms": N }

GET /health
  Response: { "ok": true, "model": "...", "ready": true }
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

HOST = os.environ.get("STT_HOST", "127.0.0.1")
PORT = int(os.environ.get("STT_PORT", "8091"))
MODEL_NAME = os.environ.get("STT_MODEL", "base")
DEVICE = os.environ.get("STT_DEVICE", "cpu")
COMPUTE_TYPE = os.environ.get("STT_COMPUTE_TYPE", "int8" if DEVICE == "cpu" else "float16")

# Loaded once at startup — first request would otherwise pay the model download cost.
_model = None


def load_model():
    global _model
    if _model is not None:
        return _model
    print(f"[stt] loading faster-whisper model={MODEL_NAME} device={DEVICE} compute={COMPUTE_TYPE}", flush=True)
    from faster_whisper import WhisperModel

    _model = WhisperModel(MODEL_NAME, device=DEVICE, compute_type=COMPUTE_TYPE)
    print("[stt] model ready", flush=True)
    return _model


def transcribe_bytes(data: bytes, filename: str, lang: str | None) -> tuple[str, int]:
    """Write audio to a temp file, run Whisper, return (text, duration_ms)."""
    suffix = Path(filename).suffix or ".webm"
    # NamedTemporaryFile on Windows cannot be re-opened by another process while
    # still open — close first, then pass the path to Whisper (which uses ffmpeg).
    fd, path = tempfile.mkstemp(suffix=suffix, prefix="bark-stt-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        t0 = time.perf_counter()
        model = load_model()
        # beam_size=5 matches the hermes-agent STT settings — measurably less
        # spotty than beam 1 on the same base model; short chat clips stay fast.
        segments, _info = model.transcribe(
            path,
            language=lang or None,
            beam_size=5,
            vad_filter=True,
        )
        parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
        text = " ".join(parts).strip()
        ms = int((time.perf_counter() - t0) * 1000)
        return text, ms
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


class Handler(BaseHTTPRequestHandler):
    # Quiet the default "GET /health 200" spam slightly — still log errors.
    def log_message(self, fmt, *args):
        sys.stderr.write("[stt] " + (fmt % args) + "\n")

    def _json(self, code: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            self._json(
                200,
                {
                    "ok": True,
                    "engine": "faster-whisper",
                    "model": MODEL_NAME,
                    "ready": _model is not None,
                    "device": DEVICE,
                },
            )
            return
        self._json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        path = urlparse(self.path).path
        if path != "/transcribe":
            self._json(404, {"ok": False, "error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0:
            self._json(400, {"ok": False, "error": "empty body", "error_code": "INVALID_PARAMS"})
            return
        # Hard cap at the Node proxy (default 5MB); reject absurd bodies here too.
        if length > 8 * 1024 * 1024:
            self._json(413, {"ok": False, "error": "audio too large", "error_code": "PAYLOAD_TOO_LARGE"})
            return
        data = self.rfile.read(length)
        filename = self.headers.get("X-Filename") or "audio.webm"
        lang = self.headers.get("X-Lang") or None
        if lang == "":
            lang = None
        try:
            text, ms = transcribe_bytes(data, filename, lang)
        except Exception as exc:
            traceback.print_exc()
            self._json(
                500,
                {
                    "ok": False,
                    "error": f"transcription failed: {exc}",
                    "error_code": "INTERNAL_ERROR",
                },
            )
            return
        self._json(
            200,
            {
                "ok": True,
                "text": text,
                "engine": "faster-whisper",
                "model": MODEL_NAME,
                "duration_ms": ms,
            },
        )


def main():
    # Fail fast if the package is missing — clearer than a 500 on first request.
    try:
        import faster_whisper  # noqa: F401
    except ImportError:
        print(
            "[stt] faster-whisper not installed. Run:\n"
            "  python -m venv stt/.venv\n"
            "  stt\\.venv\\Scripts\\pip install -r stt/requirements.txt",
            file=sys.stderr,
        )
        sys.exit(1)

    # Preload so the first user dictation is not a multi-second cold start.
    load_model()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"[stt] listening on http://{HOST}:{PORT}  (POST /transcribe, GET /health)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[stt] shutdown", flush=True)
        server.server_close()


if __name__ == "__main__":
    main()
