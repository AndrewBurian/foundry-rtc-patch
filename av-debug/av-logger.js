(() => {
  if ( window.__av ) return "already installed";
  const t0 = performance.now();
  const log = [];
  const name = id => game.users.get(id)?.name ?? id;
  const push = (ev, data) => {
    const e = { t: +((performance.now() - t0) / 1000).toFixed(2), ev, ...data };
    log.push(e); if ( log.length > 5000 ) log.shift();
  };
  const client = game.webrtc.client;
  const stats = { peersCreated: 0, pcCreated: 0, pcLive: 0, renders: 0, orphaned: 0, killedCurrentByStale: 0 };

  // Track every RTCPeerConnection, including ones that are never cleaned up.
  const OrigPC = window.RTCPeerConnection;
  const pcs = new Set();
  window.RTCPeerConnection = class extends OrigPC {
    constructor(...a) {
      super(...a);
      stats.pcCreated++; stats.pcLive++; pcs.add(this);
      this.addEventListener("connectionstatechange", () => {
        if ( this.connectionState === "closed" && pcs.delete(this) ) stats.pcLive--;
      });
    }
    close() { if ( pcs.delete(this) ) stats.pcLive--; return super.close(); }
  };

  // Number each SimplePeer and log its lifecycle. Our listeners run before Foundry's.
  const OrigSP = window.SimplePeer;
  let n = 0;
  window.SimplePeer = class extends OrigSP {
    constructor(opts) {
      super(opts);
      const id = this.__n = ++n;
      stats.peersCreated++;
      this.on("iceStateChange", (ice, gather) => push("ice", { p: id, ice, gather }));
      this.on("connect", () => push("connect", { p: id }));
      this.on("error", err => push("error", { p: id, code: err.code, msg: err.message }));
      this.on("close", () => {
        const uid = this.__user;
        const cur = client.peers.get(uid);
        const stale = cur && cur !== this;
        if ( stale ) stats.killedCurrentByStale++;
        push("close", { p: id, user: name(uid), mappedPeer: cur?.__n ?? null, staleCloseKillsCurrent: !!stale });
      });
      this.on("signal", d => push("sig-out", { p: id, type: d.type ?? (d.candidate ? "candidate" : "?") }));
    }
  };

  const wrap = (obj, key, fn) => { const o = obj[key].bind(obj); obj[key] = (...a) => fn(o, ...a); };

  wrap(client, "connectPeer", (o, userId, isInitiator) => {
    const prev = client.peers.get(userId);
    if ( prev && !prev.destroyed ) stats.orphaned++;
    const p = o(userId, isInitiator);
    p.__user = userId;
    push("create", { p: p.__n, user: name(userId), initiator: isInitiator,
      replaces: prev?.__n ?? null, prevDestroyed: prev?.destroyed ?? null, prevIce: prev?._pc?.iceConnectionState ?? null });
    p.on("stream", s => push("stream", { p: p.__n, user: name(userId), tracks: s.getTracks().map(t => t.kind).join("+") }));
    return p;
  });
  wrap(client, "receiveSignal", (o, userId, data) => {
    const cur = client.peers.get(userId);
    push("sig-in", { user: name(userId), type: data?.type ?? (data?.candidate ? "candidate" : "?"),
      toPeer: cur?.__n ?? "new", toInitiator: cur?.initiator ?? null, toDestroyed: cur?.destroyed ?? null });
    return o(userId, data);
  });
  wrap(client, "disconnectPeer", (o, userId) => {
    push("disconnect", { user: name(userId), mappedPeer: client.peers.get(userId)?.__n ?? null });
    return o(userId);
  });
  wrap(ui.webrtc, "render", (o, ...a) => { stats.renders++; push("render", {}); return o(...a); });

  window.__av = {
    log, stats, pcs,
    peers: () => [...client.peers].map(([u, p]) => ({ user: name(u), p: p.__n, initiator: p.initiator, connected: p.connected,
      destroyed: p.destroyed, ice: p._pc?.iceConnectionState, conn: p._pc?.connectionState,
      hasStream: client.remoteStreams.has(u) })),
    since: s => log.filter(e => e.t >= s),
    summary: () => ({ uptimeS: +((performance.now() - t0) / 1000).toFixed(0), ...stats, peers: window.__av.peers() })
  };
  push("installed", { users: game.users.filter(u => u.active).map(u => u.name) });
  return "installed";
})()
