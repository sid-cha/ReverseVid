# Video Conference MVP

A small dependency-light video conference MVP focused on:

- user accounts: signup, login, profile, password reset
- meeting access: owned rooms, meeting passwords, access checks
- WebRTC: browser-to-browser media with signaling
- call controls: camera, microphone, speaker device selection
- network handling: reconnect, degraded mode, bitrate hints
- security basics: password hashing, signed sessions, secure headers, encrypted WebRTC media

This is an MVP, not a Zoom replacement. It uses peer-to-peer WebRTC and an in-process signaling server so it can be built and understood quickly. See [docs/architecture.md](docs/architecture.md) for the scale-up architecture.

## Run

```bash
npm run dev
```

Open `http://localhost:3000`.

## Configuration

Environment variables:

- `PORT`: HTTP port, default `3000`
- `SESSION_SECRET`: HMAC secret for signed sessions. A generated development fallback is used if omitted.
- `APP_ORIGIN`: expected origin for POST requests, default `http://localhost:${PORT}`
- `STUN_URLS`: comma-separated ICE STUN URLs, default `stun:stun.l.google.com:19302`
- `TURN_URLS`: comma-separated TURN URLs for production NAT traversal
- `TURN_USERNAME`: TURN username
- `TURN_CREDENTIAL`: TURN credential
- `DATA_FILE`: JSON database path, default `data/db.json`

## MVP Security Notes

- Passwords use `crypto.scrypt` with per-user salts.
- Sessions are signed and stored in `HttpOnly`, `SameSite=Lax` cookies.
- Password reset uses one-time hashed reset tokens and writes the development reset link to the server console.
- WebRTC media is encrypted by browsers with DTLS-SRTP.
- Production should terminate HTTPS at a load balancer and use `Secure` cookies.
