const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, "data", "db.json");
const SESSION_SECRET = process.env.SESSION_SECRET || "development-session-secret-change-me";
const APP_ORIGIN = process.env.APP_ORIGIN || `http://localhost:${PORT}`;
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;
const RESET_TTL_MS = 1000 * 60 * 20;

const socketsByUser = new Map();
const rooms = new Map();

function nowIso() {
  return new Date().toISOString();
}

function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function timingSafeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function sign(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}

function createSignedToken(payload, ttlMs = SESSION_TTL_MS) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + ttlMs })).toString("base64url");
  return `${body}.${sign(body)}`;
}

function verifySignedToken(token) {
  if (!token || !token.includes(".")) return null;
  const [body, signature] = token.split(".");
  if (!timingSafeEqual(sign(body), signature)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function hashPassword(password, salt = randomId(16)) {
  const hash = crypto.scryptSync(password, salt, 64).toString("base64url");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, hash] = stored.split(":");
  return timingSafeEqual(hashPassword(password, salt).split(":")[1], hash);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("base64url");
}

function ensureDb() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    writeDb({ users: [], meetings: [], resetTokens: [] });
  }
}

function readDb() {
  ensureDb();
  return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
}

function writeDb(db) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    title: user.title || "",
    createdAt: user.createdAt,
  };
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  return Object.fromEntries(
    header
      .split(";")
      .map((part) => part.trim().split("="))
      .filter(([key, value]) => key && value)
      .map(([key, value]) => [key, decodeURIComponent(value)])
  );
}

function currentUser(req) {
  const session = verifySignedToken(parseCookies(req).session);
  if (!session?.userId) return null;
  const db = readDb();
  return db.users.find((user) => user.id === session.userId) || null;
}

function setSession(res, user) {
  const token = createSignedToken({ userId: user.id });
  const secure = APP_ORIGIN.startsWith("https://") ? "; Secure" : "";
  res.setHeader("Set-Cookie", `session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`);
}

function clearSession(res) {
  res.setHeader("Set-Cookie", "session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error("request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function assertOrigin(req) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return true;
  const origin = req.headers.origin;
  return !origin || origin === APP_ORIGIN || origin === `http://127.0.0.1:${PORT}`;
}

function securityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), display-capture=(self)");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; media-src 'self' blob:; script-src 'self'; style-src 'self'; frame-ancestors 'none'"
  );
}

function serveStatic(req, res) {
  const url = new URL(req.url, APP_ORIGIN);
  const safePath = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(PUBLIC_DIR, safePath === "/" ? "index.html" : safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendError(res, 403, "forbidden");
    return;
  }
  const finalPath = fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? filePath : path.join(PUBLIC_DIR, "index.html");
  const ext = path.extname(finalPath);
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
  };
  res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
  fs.createReadStream(finalPath).pipe(res);
}

function validateEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validatePassword(password) {
  return typeof password === "string" && password.length >= 8;
}

function meetingSummary(meeting) {
  return {
    id: meeting.id,
    name: meeting.name,
    ownerId: meeting.ownerId,
    createdAt: meeting.createdAt,
  };
}

function getIceServers() {
  const stun = (process.env.STUN_URLS || "stun:stun.l.google.com:19302")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  const turn = (process.env.TURN_URLS || "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  const iceServers = [];
  if (stun.length) iceServers.push({ urls: stun });
  if (turn.length) {
    iceServers.push({
      urls: turn,
      username: process.env.TURN_USERNAME || "",
      credential: process.env.TURN_CREDENTIAL || "",
    });
  }
  return iceServers;
}

async function handleApi(req, res) {
  if (!assertOrigin(req)) return sendError(res, 403, "origin rejected");
  const url = new URL(req.url, APP_ORIGIN);

  try {
    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, { status: "ok", time: nowIso() });
    }

    if (req.method === "GET" && url.pathname === "/api/me") {
      const user = currentUser(req);
      return sendJson(res, 200, { user: user ? publicUser(user) : null });
    }

    if (req.method === "POST" && url.pathname === "/api/signup") {
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      if (name.length < 2) return sendError(res, 400, "name must be at least 2 characters");
      if (!validateEmail(email)) return sendError(res, 400, "enter a valid email");
      if (!validatePassword(password)) return sendError(res, 400, "password must be at least 8 characters");
      const db = readDb();
      if (db.users.some((user) => user.email === email)) return sendError(res, 409, "email already exists");
      const user = {
        id: randomId(12),
        name,
        email,
        title: "",
        passwordHash: hashPassword(password),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      db.users.push(user);
      writeDb(db);
      setSession(res, user);
      return sendJson(res, 201, { user: publicUser(user) });
    }

    if (req.method === "POST" && url.pathname === "/api/login") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const db = readDb();
      const user = db.users.find((candidate) => candidate.email === email);
      if (!user || !verifyPassword(password, user.passwordHash)) return sendError(res, 401, "invalid email or password");
      setSession(res, user);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === "POST" && url.pathname === "/api/logout") {
      clearSession(res);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "PATCH" && url.pathname === "/api/profile") {
      const user = currentUser(req);
      if (!user) return sendError(res, 401, "login required");
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      const title = String(body.title || "").trim();
      if (name.length < 2) return sendError(res, 400, "name must be at least 2 characters");
      const db = readDb();
      const stored = db.users.find((candidate) => candidate.id === user.id);
      stored.name = name;
      stored.title = title.slice(0, 80);
      stored.updatedAt = nowIso();
      writeDb(db);
      return sendJson(res, 200, { user: publicUser(stored) });
    }

    if (req.method === "POST" && url.pathname === "/api/password/forgot") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const db = readDb();
      const user = db.users.find((candidate) => candidate.email === email);
      if (user) {
        const token = randomId(24);
        db.resetTokens = db.resetTokens.filter((item) => item.userId !== user.id && item.expiresAt > Date.now());
        db.resetTokens.push({ userId: user.id, tokenHash: hashToken(token), expiresAt: Date.now() + RESET_TTL_MS, usedAt: null });
        writeDb(db);
        console.log(`Password reset link for ${user.email}: ${APP_ORIGIN}/reset?token=${token}`);
      }
      return sendJson(res, 200, { ok: true, message: "If the account exists, a reset link was generated." });
    }

    if (req.method === "POST" && url.pathname === "/api/password/reset") {
      const body = await readBody(req);
      const token = String(body.token || "");
      const password = String(body.password || "");
      if (!validatePassword(password)) return sendError(res, 400, "password must be at least 8 characters");
      const db = readDb();
      const tokenHash = hashToken(token);
      const reset = db.resetTokens.find((item) => item.tokenHash === tokenHash && !item.usedAt && item.expiresAt > Date.now());
      if (!reset) return sendError(res, 400, "reset token is invalid or expired");
      const user = db.users.find((candidate) => candidate.id === reset.userId);
      if (!user) return sendError(res, 400, "reset token is invalid or expired");
      user.passwordHash = hashPassword(password);
      user.updatedAt = nowIso();
      reset.usedAt = nowIso();
      writeDb(db);
      setSession(res, user);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === "GET" && url.pathname === "/api/ice") {
      return sendJson(res, 200, { iceServers: getIceServers() });
    }

    if (req.method === "GET" && url.pathname === "/api/meetings") {
      const user = currentUser(req);
      if (!user) return sendError(res, 401, "login required");
      const db = readDb();
      return sendJson(res, 200, { meetings: db.meetings.filter((meeting) => meeting.ownerId === user.id).map(meetingSummary) });
    }

    if (req.method === "POST" && url.pathname === "/api/meetings") {
      const user = currentUser(req);
      if (!user) return sendError(res, 401, "login required");
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      const password = String(body.password || "");
      if (name.length < 3) return sendError(res, 400, "meeting name must be at least 3 characters");
      if (password.length < 6) return sendError(res, 400, "meeting password must be at least 6 characters");
      const db = readDb();
      const meeting = {
        id: randomId(8),
        name,
        ownerId: user.id,
        passwordHash: hashPassword(password),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      db.meetings.push(meeting);
      writeDb(db);
      return sendJson(res, 201, { meeting: meetingSummary(meeting) });
    }

    return sendError(res, 404, "not found");
  } catch (error) {
    return sendError(res, 400, error.message);
  }
}

function wsAcceptKey(key) {
  return crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
}

function wsSend(socket, data) {
  if (socket.destroyed) return;
  const payload = Buffer.from(JSON.stringify(data));
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function decodeWsFrames(socket, buffer) {
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset++];
    const second = buffer[offset++];
    const opcode = first & 0x0f;
    const masked = Boolean(second & 0x80);
    let length = second & 0x7f;
    if (length === 126) {
      if (offset + 2 > buffer.length) return;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (offset + 8 > buffer.length) return;
      length = Number(buffer.readBigUInt64BE(offset));
      offset += 8;
    }
    if (!masked || offset + 4 + length > buffer.length) return;
    const mask = buffer.subarray(offset, offset + 4);
    offset += 4;
    const payload = buffer.subarray(offset, offset + length);
    offset += length;
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    if (opcode === 0x8) {
      socket.end();
      return;
    }
    if (opcode === 0x9) {
      socket.write(Buffer.from([0x8a, 0x00]));
      continue;
    }
    if (opcode === 0x1) {
      try {
        handleWsMessage(socket, JSON.parse(payload.toString("utf8")));
      } catch {
        wsSend(socket, { type: "error", message: "invalid websocket message" });
      }
    }
  }
}

function getRoomState(roomId) {
  const room = rooms.get(roomId);
  if (!room) return [];
  return [...room.participants.values()].map((participant) => ({
    id: participant.id,
    name: participant.name,
    media: participant.media,
    network: participant.network,
  }));
}

function broadcast(roomId, message, exceptSocket = null) {
  const room = rooms.get(roomId);
  if (!room) return;
  for (const participant of room.participants.values()) {
    if (participant.socket !== exceptSocket) wsSend(participant.socket, message);
  }
}

function leaveRoom(socket) {
  if (!socket.roomId) return;
  const room = rooms.get(socket.roomId);
  const participantId = socket.participantId;
  if (room) {
    room.participants.delete(participantId);
    broadcast(socket.roomId, { type: "peer-left", peerId: participantId });
    if (room.participants.size === 0) rooms.delete(socket.roomId);
  }
  socket.roomId = null;
  socket.participantId = null;
}

function handleWsMessage(socket, message) {
  if (message.type === "join-room") {
    const user = socket.user;
    const roomId = String(message.roomId || "").trim();
    const password = String(message.password || "");
    const db = readDb();
    const meeting = db.meetings.find((candidate) => candidate.id === roomId);
    if (!meeting || !verifyPassword(password, meeting.passwordHash)) {
      wsSend(socket, { type: "error", message: "meeting not found or password rejected" });
      return;
    }
    leaveRoom(socket);
    const participantId = `${user.id}:${randomId(6)}`;
    socket.roomId = roomId;
    socket.participantId = participantId;
    if (!rooms.has(roomId)) rooms.set(roomId, { meetingId: roomId, participants: new Map() });
    const room = rooms.get(roomId);
    room.participants.set(participantId, {
      id: participantId,
      userId: user.id,
      name: user.name,
      socket,
      media: { camera: true, microphone: true },
      network: { mode: "good", rtt: null, loss: null },
    });
    wsSend(socket, { type: "room-joined", selfId: participantId, meeting: meetingSummary(meeting), participants: getRoomState(roomId) });
    broadcast(roomId, { type: "peer-joined", peer: getRoomState(roomId).find((peer) => peer.id === participantId) }, socket);
    return;
  }

  if (!socket.roomId || !socket.participantId) {
    wsSend(socket, { type: "error", message: "join a meeting first" });
    return;
  }

  if (message.type === "signal") {
    const room = rooms.get(socket.roomId);
    const target = room?.participants.get(message.to);
    if (!target) return;
    wsSend(target.socket, {
      type: "signal",
      from: socket.participantId,
      data: message.data,
    });
    return;
  }

  if (message.type === "media-state") {
    const room = rooms.get(socket.roomId);
    const participant = room?.participants.get(socket.participantId);
    if (!participant) return;
    participant.media = {
      camera: Boolean(message.camera),
      microphone: Boolean(message.microphone),
    };
    broadcast(socket.roomId, { type: "peer-media", peerId: socket.participantId, media: participant.media });
    return;
  }

  if (message.type === "network-state") {
    const room = rooms.get(socket.roomId);
    const participant = room?.participants.get(socket.participantId);
    if (!participant) return;
    participant.network = {
      mode: message.mode === "degraded" ? "degraded" : "good",
      rtt: Number.isFinite(message.rtt) ? message.rtt : null,
      loss: Number.isFinite(message.loss) ? message.loss : null,
    };
    broadcast(socket.roomId, { type: "peer-network", peerId: socket.participantId, network: participant.network });
  }
}

function handleUpgrade(req, socket) {
  const url = new URL(req.url, APP_ORIGIN);
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  const user = currentUser(req);
  if (!user) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${wsAcceptKey(key)}`,
      "\r\n",
    ].join("\r\n")
  );
  socket.user = user;
  socket.on("data", (buffer) => decodeWsFrames(socket, buffer));
  socket.on("close", () => leaveRoom(socket));
  socket.on("error", () => leaveRoom(socket));
  socketsByUser.set(user.id, socket);
  wsSend(socket, { type: "ready", user: publicUser(user) });
}

const server = http.createServer((req, res) => {
  securityHeaders(res);
  if (req.url.startsWith("/api/")) {
    handleApi(req, res);
    return;
  }
  serveStatic(req, res);
});

server.on("upgrade", handleUpgrade);

server.listen(PORT, () => {
  ensureDb();
  console.log(`Video Conference MVP running at ${APP_ORIGIN}`);
});
