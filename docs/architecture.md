# Architecture Notes

## MVP Architecture

```mermaid
flowchart LR
  BrowserA["Browser A"] <--> Signaling["Node HTTP + WebSocket signaling"]
  BrowserB["Browser B"] <--> Signaling
  BrowserA <-- "WebRTC media, DTLS-SRTP" --> BrowserB
  Signaling <--> Store["JSON store"]
```

The MVP uses peer-to-peer WebRTC for media and WebSocket signaling for room presence, SDP offers/answers, ICE candidates, and network state messages.

## Zoom-Like Scale-Up Architecture

Zoom-style systems do not rely on simple browser-to-browser mesh once meetings grow. A scalable production design usually has these layers:

- Edge/load balancer: TLS termination, geo routing, rate limiting, WAF.
- API service: accounts, profiles, meetings, policies, billing, audit logs.
- Auth/session service: SSO/OAuth, MFA, device trust, refresh tokens.
- Signaling gateway: WebSocket fanout, room presence, WebRTC negotiation orchestration.
- SFU media tier: selective forwarding units route media streams instead of mixing every call in every client.
- TURN fleet: relay media when NAT/firewall traversal fails.
- Media control plane: assigns users to SFU regions, handles failover, cascades large meetings.
- Data plane observability: packet loss, jitter, RTT, bitrate, reconnects, MOS-like quality metrics.
- Recording pipeline: compositing, storage, transcription, retention policies.
- Chat/events service: reliable in-meeting chat, reactions, hand raise, moderation events.
- Admin/compliance: access policies, retention, legal hold, encryption controls, abuse tooling.

## Scaling Path

1. Keep this MVP API contract but replace the in-process JSON store with Postgres.
2. Move sessions to Redis or signed JWT plus server-side revocation.
3. Replace peer-to-peer rooms with an SFU such as LiveKit, mediasoup, Jitsi Videobridge, Janus, or a managed service.
4. Add a TURN service such as coturn and publish ICE servers through the existing `/api/ice` endpoint.
5. Split signaling into a stateless gateway with Redis/NATS pub-sub for room fanout.
6. Add quality telemetry from `RTCPeerConnection.getStats()` and feed it into autoscaling and degraded-mode decisions.
7. Add regional media routing so participants join the nearest healthy SFU.
8. Add recording workers that subscribe as special SFU participants.

## Key Tradeoffs

- Peer-to-peer is fast to build but grows poorly. Each participant uploads media to every other participant.
- SFU is operationally harder but lets clients upload once and receive selected streams.
- TURN is mandatory for reliability in corporate networks.
- End-to-end encryption can be layered on top of WebRTC insertable streams, but it complicates recording, moderation, and web compatibility.
