# STT sidecar (faster-whisper)

Local speech-to-text for browsers that cannot use Web Speech (notably **Opera GX**).
The Node app proxies auth'd uploads to this process; audio never leaves the host.

## Setup (host machine)

```powershell
cd ~/barkbarkbark
python -m venv stt\.venv
stt\.venv\Scripts\pip install -r stt\requirements.txt
# ffmpeg must be on PATH (Whisper decodes webm/opus via ffmpeg)
ffmpeg -version
```

First run downloads the Whisper model weights (~140MB for `base`).

## Run

```powershell
# defaults: 127.0.0.1:8091, model=base, device=cpu, compute=int8
stt\.venv\Scripts\python stt\sidecar.py
```

Optional env:

| Var | Default | Notes |
|-----|---------|--------|
| `STT_HOST` | `127.0.0.1` | never expose past localhost |
| `STT_PORT` | `8091` | |
| `STT_MODEL` | `base` | `tiny` / `base` / `small` / … |
| `STT_DEVICE` | `cpu` | `cuda` if GPU available |
| `STT_COMPUTE_TYPE` | `int8` (cpu) | |

## Wire into barkbarkbark

In `.env` next to the Node app:

```
STT_ENABLED=1
STT_SIDECAR_URL=http://127.0.0.1:8091/transcribe
STT_MAX_BYTES=5242880
STT_MAX_SECONDS=30
```

Then `npm start`. Client Mic Setup → engine **auto** or **server** uses `POST /api/stt`.

## Smoke test

```powershell
# health
curl http://127.0.0.1:8091/health

# with a short wav/webm clip:
curl -X POST http://127.0.0.1:8091/transcribe `
  -H "Content-Type: application/octet-stream" `
  -H "X-Filename: sample.webm" `
  --data-binary "@sample.webm"
```
