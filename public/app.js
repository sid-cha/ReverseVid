const state = {
  user: null,
  ws: null,
  shouldReconnect: true,
  wsBackoff: 400,
  currentMeeting: null,
  meetingPassword: "",
  selfId: null,
  iceServers: [],
  localStream: null,
  peers: new Map(),
  participants: new Map(),
  media: { camera: true, microphone: true },
  networkMode: "idle",
  statsTimer: null,
};

const $ = (selector) => document.querySelector(selector);
const authView = $("#authView");
const appView = $("#appView");
const toast = $("#toast");

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 3200);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "request failed");
  return data;
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function setAuthTab(tab) {
  for (const button of document.querySelectorAll(".tab")) button.classList.remove("active");
  for (const form of [$("#loginForm"), $("#signupForm"), $("#forgotForm"), $("#resetForm")]) form.classList.add("hidden");
  if (tab === "login") {
    $("#loginTab").classList.add("active");
    $("#loginForm").classList.remove("hidden");
  }
  if (tab === "signup") {
    $("#signupTab").classList.add("active");
    $("#signupForm").classList.remove("hidden");
  }
  if (tab === "reset") {
    $("#resetTab").classList.add("active");
    $("#forgotForm").classList.remove("hidden");
    $("#resetForm").classList.remove("hidden");
  }
}

function renderSession() {
  const loggedIn = Boolean(state.user);
  authView.classList.toggle("hidden", loggedIn);
  appView.classList.toggle("hidden", !loggedIn);
  if (!loggedIn) return;
  $("#userName").textContent = state.user.name;
  $("#userEmail").textContent = state.user.email;
  $("#profileForm").name.value = state.user.name;
  $("#profileForm").title.value = state.user.title || "";
}

async function loadMeetings() {
  const { meetings } = await api("/api/meetings");
  const list = $("#meetingList");
  list.innerHTML = "";
  for (const meeting of meetings) {
    const item = document.createElement("div");
    item.className = "meeting-item";
    item.innerHTML = `<span>${meeting.name}<br><small>${meeting.id}</small></span>`;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "Use";
    copy.addEventListener("click", () => {
      $("#joinMeetingForm").roomId.value = meeting.id;
      showToast("Room ID copied into join form");
    });
    item.append(copy);
    list.append(item);
  }
}

async function initDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const devices = await navigator.mediaDevices.enumerateDevices();
  const cameras = devices.filter((device) => device.kind === "videoinput");
  const mics = devices.filter((device) => device.kind === "audioinput");
  const speakers = devices.filter((device) => device.kind === "audiooutput");
  fillSelect($("#cameraSelect"), cameras);
  fillSelect($("#micSelect"), mics);
  fillSelect($("#speakerSelect"), speakers);
}

function fillSelect(select, devices) {
  select.innerHTML = "";
  if (!devices.length) {
    select.append(new Option("Default", ""));
    return;
  }
  for (const device of devices) {
    select.append(new Option(device.label || `${device.kind} ${select.length + 1}`, device.deviceId));
  }
}

async function getLocalMedia() {
  if (state.localStream) return state.localStream;
  const constraints = {
    video: $("#cameraSelect").value ? { deviceId: { exact: $("#cameraSelect").value } } : true,
    audio: $("#micSelect").value ? { deviceId: { exact: $("#micSelect").value } } : true,
  };
  state.localStream = await navigator.mediaDevices.getUserMedia(constraints);
  $("#localVideo").srcObject = state.localStream;
  await initDevices();
  return state.localStream;
}

function wsUrl() {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}/ws`;
}

function connectWs() {
  if (state.ws && [WebSocket.OPEN, WebSocket.CONNECTING].includes(state.ws.readyState)) return;
  state.shouldReconnect = true;
  const ws = new WebSocket(wsUrl());
  state.ws = ws;

  ws.addEventListener("open", () => {
    state.wsBackoff = 400;
    setConnectionStatus("Signaling connected");
    if (state.currentMeeting) joinCurrentRoom();
  });

  ws.addEventListener("message", (event) => handleWsMessage(JSON.parse(event.data)));

  ws.addEventListener("close", () => {
    if (!state.shouldReconnect) return;
    setConnectionStatus("Reconnecting signaling...");
    setTimeout(connectWs, state.wsBackoff);
    state.wsBackoff = Math.min(state.wsBackoff * 1.8, 8000);
  });
}

function send(message) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  state.ws.send(JSON.stringify(message));
}

function setConnectionStatus(text) {
  $("#connectionStatus").textContent = text;
}

async function joinCurrentRoom() {
  await getLocalMedia();
  send({ type: "join-room", roomId: state.currentMeeting.id, password: state.meetingPassword });
}

async function joinRoom(roomId, password) {
  state.currentMeeting = { id: roomId, name: roomId };
  state.meetingPassword = password;
  $("#meetingTitle").textContent = roomId;
  connectWs();
  if (state.ws?.readyState === WebSocket.OPEN) await joinCurrentRoom();
}

function handleWsMessage(message) {
  if (message.type === "ready") return;
  if (message.type === "error") {
    showToast(message.message);
    setConnectionStatus(message.message);
    return;
  }
  if (message.type === "room-joined") {
    state.selfId = message.selfId;
    state.currentMeeting = message.meeting;
    $("#meetingTitle").textContent = `${message.meeting.name} (${message.meeting.id})`;
    setConnectionStatus("In meeting");
    state.participants.clear();
    for (const participant of message.participants) {
      state.participants.set(participant.id, participant);
    }
    renderParticipants();
    for (const participant of message.participants) {
      if (participant.id !== state.selfId) ensurePeer(participant.id, true);
    }
    startStatsLoop();
    return;
  }
  if (message.type === "peer-joined") {
    state.participants.set(message.peer.id, message.peer);
    renderParticipants();
    return;
  }
  if (message.type === "peer-left") {
    removePeer(message.peerId);
    state.participants.delete(message.peerId);
    renderParticipants();
    return;
  }
  if (message.type === "peer-media") {
    const participant = state.participants.get(message.peerId);
    if (participant) participant.media = message.media;
    renderParticipants();
    return;
  }
  if (message.type === "peer-network") {
    const participant = state.participants.get(message.peerId);
    if (participant) participant.network = message.network;
    renderParticipants();
    return;
  }
  if (message.type === "signal") {
    handleSignal(message.from, message.data);
  }
}

async function ensurePeer(peerId, initiator) {
  if (state.peers.has(peerId)) return state.peers.get(peerId);
  const stream = await getLocalMedia();
  const pc = new RTCPeerConnection({ iceServers: state.iceServers });
  const remoteStream = new MediaStream();
  const entry = { id: peerId, pc, remoteStream, makingOffer: false };
  state.peers.set(peerId, entry);

  for (const track of stream.getTracks()) pc.addTrack(track, stream);

  pc.onicecandidate = (event) => {
    if (event.candidate) send({ type: "signal", to: peerId, data: { candidate: event.candidate } });
  };

  pc.ontrack = (event) => {
    event.streams[0].getTracks().forEach((track) => remoteStream.addTrack(track));
    renderRemote(peerId, remoteStream);
  };

  pc.onconnectionstatechange = () => {
    if (["failed", "disconnected"].includes(pc.connectionState)) {
      setConnectionStatus(`Peer ${pc.connectionState}; trying to recover`);
      pc.restartIce?.();
    }
  };

  pc.onnegotiationneeded = async () => {
    if (!initiator) return;
    try {
      entry.makingOffer = true;
      await pc.setLocalDescription(await pc.createOffer());
      send({ type: "signal", to: peerId, data: { description: pc.localDescription } });
    } finally {
      entry.makingOffer = false;
    }
  };

  if (initiator) {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ type: "signal", to: peerId, data: { description: pc.localDescription } });
  }
  return entry;
}

async function handleSignal(peerId, data) {
  const entry = await ensurePeer(peerId, false);
  const { pc } = entry;
  if (data.description) {
    const offerCollision = data.description.type === "offer" && (entry.makingOffer || pc.signalingState !== "stable");
    if (offerCollision) return;
    await pc.setRemoteDescription(data.description);
    if (data.description.type === "offer") {
      await pc.setLocalDescription(await pc.createAnswer());
      send({ type: "signal", to: peerId, data: { description: pc.localDescription } });
    }
  } else if (data.candidate) {
    await pc.addIceCandidate(data.candidate).catch(() => {});
  }
}

function renderRemote(peerId, stream) {
  let card = document.querySelector(`[data-peer="${CSS.escape(peerId)}"]`);
  if (!card) {
    card = document.createElement("div");
    card.className = "video-card";
    card.dataset.peer = peerId;
    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    const label = document.createElement("span");
    label.textContent = state.participants.get(peerId)?.name || "Participant";
    card.append(video, label);
    $("#remoteGrid").append(card);
  }
  const video = card.querySelector("video");
  video.srcObject = stream;
  setSpeakerOutput(video);
}

function removePeer(peerId) {
  const entry = state.peers.get(peerId);
  if (entry) entry.pc.close();
  state.peers.delete(peerId);
  document.querySelector(`[data-peer="${CSS.escape(peerId)}"]`)?.remove();
}

function renderParticipants() {
  const list = $("#participantList");
  list.innerHTML = "";
  for (const participant of state.participants.values()) {
    const item = document.createElement("div");
    item.className = "participant";
    const media = `${participant.media?.camera ? "cam" : "no cam"} / ${participant.media?.microphone ? "mic" : "muted"}`;
    const net = participant.network?.mode || "good";
    item.innerHTML = `<strong>${participant.name}${participant.id === state.selfId ? " (me)" : ""}</strong><span>${media} / ${net}</span>`;
    list.append(item);
  }
}

function toggleTrack(kind) {
  const stream = state.localStream;
  if (!stream) return;
  const tracks = kind === "video" ? stream.getVideoTracks() : stream.getAudioTracks();
  const enabled = !tracks.every((track) => track.enabled);
  for (const track of tracks) track.enabled = enabled;
  if (kind === "video") state.media.camera = enabled;
  if (kind === "audio") state.media.microphone = enabled;
  $("#cameraButton").classList.toggle("active", state.media.camera);
  $("#micButton").classList.toggle("active", state.media.microphone);
  send({ type: "media-state", ...state.media });
}

async function replaceLocalMedia() {
  const oldStream = state.localStream;
  if (oldStream) oldStream.getTracks().forEach((track) => track.stop());
  state.localStream = null;
  const stream = await getLocalMedia();
  for (const { pc } of state.peers.values()) {
    for (const sender of pc.getSenders()) {
      const replacement = sender.track?.kind === "video" ? stream.getVideoTracks()[0] : stream.getAudioTracks()[0];
      if (replacement) await sender.replaceTrack(replacement);
    }
  }
}

async function setSpeakerOutput(video) {
  const sinkId = $("#speakerSelect").value;
  if (video.setSinkId && sinkId) {
    await video.setSinkId(sinkId).catch(() => showToast("Speaker output is blocked by this browser."));
  }
}

async function updateNetworkMode(mode, detail = "") {
  if (state.networkMode === mode) return;
  state.networkMode = mode;
  const pill = $("#networkPill");
  pill.className = `network-pill ${mode}`;
  pill.textContent = mode === "good" ? "Good" : mode === "degraded" ? "Degraded" : "Idle";
  $("#qualityText").textContent = detail || (mode === "degraded" ? "Reduced outgoing video bitrate to protect audio." : "Connection quality looks healthy.");
  if (mode === "degraded") await applyVideoLimit(220_000);
  if (mode === "good") await applyVideoLimit(900_000);
}

async function applyVideoLimit(maxBitrate) {
  for (const { pc } of state.peers.values()) {
    for (const sender of pc.getSenders().filter((item) => item.track?.kind === "video")) {
      const params = sender.getParameters();
      params.encodings = params.encodings?.length ? params.encodings : [{}];
      params.encodings[0].maxBitrate = maxBitrate;
      await sender.setParameters(params).catch(() => {});
    }
  }
}

function startStatsLoop() {
  clearInterval(state.statsTimer);
  state.statsTimer = setInterval(sampleNetworkStats, 4000);
}

async function sampleNetworkStats() {
  let worstRtt = 0;
  let worstLoss = 0;
  let samples = 0;
  for (const { pc } of state.peers.values()) {
    const stats = await pc.getStats();
    stats.forEach((report) => {
      if (report.type === "candidate-pair" && report.state === "succeeded" && report.currentRoundTripTime) {
        worstRtt = Math.max(worstRtt, report.currentRoundTripTime);
        samples += 1;
      }
      if (report.type === "inbound-rtp" && typeof report.packetsLost === "number" && typeof report.packetsReceived === "number") {
        const total = report.packetsLost + report.packetsReceived;
        if (total > 0) worstLoss = Math.max(worstLoss, report.packetsLost / total);
      }
    });
  }
  if (!samples) return;
  const degraded = worstRtt > 0.45 || worstLoss > 0.05;
  await updateNetworkMode(
    degraded ? "degraded" : "good",
    `RTT ${Math.round(worstRtt * 1000)} ms, packet loss ${(worstLoss * 100).toFixed(1)}%`
  );
  send({ type: "network-state", mode: degraded ? "degraded" : "good", rtt: worstRtt, loss: worstLoss });
}

function leaveMeeting() {
  for (const peerId of [...state.peers.keys()]) removePeer(peerId);
  state.participants.clear();
  renderParticipants();
  if (state.localStream) state.localStream.getTracks().forEach((track) => track.stop());
  state.localStream = null;
  $("#localVideo").srcObject = null;
  $("#remoteGrid").innerHTML = "";
  state.currentMeeting = null;
  state.meetingPassword = "";
  clearInterval(state.statsTimer);
  updateNetworkMode("idle");
  $("#meetingTitle").textContent = "Not connected";
  setConnectionStatus("Left meeting");
}

function bindForms() {
  $("#loginTab").addEventListener("click", () => setAuthTab("login"));
  $("#signupTab").addEventListener("click", () => setAuthTab("signup"));
  $("#resetTab").addEventListener("click", () => setAuthTab("reset"));

  $("#loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const { user } = await api("/api/login", { method: "POST", body: JSON.stringify(formData(event.target)) });
      state.user = user;
      renderSession();
      await loadMeetings();
      connectWs();
    } catch (error) {
      showToast(error.message);
    }
  });

  $("#signupForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const { user } = await api("/api/signup", { method: "POST", body: JSON.stringify(formData(event.target)) });
      state.user = user;
      renderSession();
      await loadMeetings();
      connectWs();
    } catch (error) {
      showToast(error.message);
    }
  });

  $("#forgotForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/api/password/forgot", { method: "POST", body: JSON.stringify(formData(event.target)) });
      showToast("Reset link generated in the server console.");
    } catch (error) {
      showToast(error.message);
    }
  });

  $("#resetForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const { user } = await api("/api/password/reset", { method: "POST", body: JSON.stringify(formData(event.target)) });
      state.user = user;
      renderSession();
      await loadMeetings();
      connectWs();
    } catch (error) {
      showToast(error.message);
    }
  });

  $("#profileForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const { user } = await api("/api/profile", { method: "PATCH", body: JSON.stringify(formData(event.target)) });
      state.user = user;
      renderSession();
      showToast("Profile saved");
    } catch (error) {
      showToast(error.message);
    }
  });

  $("#createMeetingForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const body = formData(event.target);
      const { meeting } = await api("/api/meetings", { method: "POST", body: JSON.stringify(body) });
      await loadMeetings();
      $("#joinMeetingForm").roomId.value = meeting.id;
      $("#joinMeetingForm").password.value = body.password;
      showToast(`Room created: ${meeting.id}`);
    } catch (error) {
      showToast(error.message);
    }
  });

  $("#joinMeetingForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = formData(event.target);
    try {
      await joinRoom(body.roomId, body.password);
    } catch (error) {
      showToast(error.message);
    }
  });

  $("#logoutButton").addEventListener("click", async () => {
    leaveMeeting();
    await api("/api/logout", { method: "POST", body: "{}" });
    state.user = null;
    state.shouldReconnect = false;
    state.ws?.close();
    renderSession();
  });

  $("#cameraButton").addEventListener("click", () => toggleTrack("video"));
  $("#micButton").addEventListener("click", () => toggleTrack("audio"));
  $("#leaveButton").addEventListener("click", leaveMeeting);
  $("#cameraSelect").addEventListener("change", replaceLocalMedia);
  $("#micSelect").addEventListener("change", replaceLocalMedia);
  $("#speakerSelect").addEventListener("change", () => document.querySelectorAll(".video-card video").forEach(setSpeakerOutput));
}

async function boot() {
  bindForms();
  const resetToken = new URLSearchParams(location.search).get("token");
  if (resetToken) {
    setAuthTab("reset");
    $("#resetForm").token.value = resetToken;
  }
  const [{ user }, { iceServers }] = await Promise.all([api("/api/me"), api("/api/ice")]);
  state.user = user;
  state.iceServers = iceServers;
  renderSession();
  if (user) {
    await loadMeetings();
    connectWs();
  }
}

boot().catch((error) => showToast(error.message));
