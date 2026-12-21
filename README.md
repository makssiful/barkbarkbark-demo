# barkbarkbark

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

Discord-style chat for a small group — text, link embeds, GIFs, emoji, profile pictures, and 1:1 DMs. Run it on your own machine. Optionally publish it on a Tailscale tailnet so people you invite can open one link.

## Stack

- Node 22.9+ (Node 24 LTS works), Express 5, Socket.IO 4
- `node:sqlite` (built-in)
- No-build vanilla JS frontend
- GIFs via Giphy
- Speech-to-text: the browser Web Speech API, or an optional local faster-whisper sidecar (`stt/`) for browsers where Web Speech does not work

## Run locally

```sh
npm install
cp .env.example .env        # optional; set GIPHY_API_KEY to enable GIF search
HOST=127.0.0.1 PORT=3000 ADMIN_USERNAMES=<you> node src/server.js
```

Open http://127.0.0.1:3000, choose sign up, and create an account. `ADMIN_USERNAMES` is a comma-separated list of usernames that already exist; those accounts are promoted to admin when the server boots. Omit the variable and the server still starts, with no admin created.

`npm start` is the same process and loads `.env` when that file is present.

Optional pre-created accounts (users can also sign up in the app):

```sh
npm run seed -- <username> <password>
```

## Optional Tailscale

Keep the Node process on localhost and let Tailscale Serve proxy your tailnet to it. The names below are placeholders — substitute your own machine, tailnet IP, and MagicDNS name.

- Machine: `my-server`
- Tailnet IP: `100.x.y.z`
- MagicDNS name: `bark.example.ts.net`

```sh
HOST=127.0.0.1 PORT=3000 ADMIN_USERNAMES=<you> node src/server.js

tailscale serve --bg --https=443 3000
tailscale cert bark.example.ts.net
```

Open `https://bark.example.ts.net`. The microphone needs that HTTPS origin. Enable MagicDNS and HTTPS certificates in the Tailscale admin console. Certificates from `tailscale cert` last about 90 days; run it again before they expire.

## Optional server speech-to-text

See [`stt/README.md`](stt/README.md).

## Layout

- `src/server.js` — Express + Socket.IO entry
- `src/db.js` — sqlite schema
- `public/` — static client
- `stt/` — optional faster-whisper sidecar (Python; not a Node dependency)
- `data/`, `uploads/` — runtime state, gitignored
