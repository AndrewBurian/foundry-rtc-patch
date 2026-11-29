// AV Glare Patch: runtime fix for SimplePeerAVClient peer churn. Lost on reload.
// - Only the user with the lower id dials each pair, so offers never cross.
// - A peer still negotiating is left alone until STUCK_MS, then torn down before redialing.
// - A replaced peer is destroyed instead of leaked.
// - A stale peer's close/error never disconnects the current peer for that user.
(async () => {
  const c = game.webrtc?.client;
  if ( c?.constructor?.name !== "SimplePeerAVClient" ) return ui.notifications.warn("AV patch: not using SimplePeer A/V");
  if ( c.__glarePatch ) return ui.notifications.info("AV patch already applied");
  c.__glarePatch = true;
  const STUCK_MS = 15000;
  const isDialer = userId => game.userId < userId;

  // Track which peer is emitting close/error, so disconnectPeer can ignore stale ones.
  let emitting = null;
  const origDisconnect = c.disconnectPeer.bind(c);
  c.disconnectPeer = function(userId) {
    if ( emitting && (this.peers.get(userId) !== emitting) ) return Promise.resolve();
    return origDisconnect(userId);
  };

  const origConnect = c.connectPeer.bind(c);
  c.connectPeer = function(userId, isInitiator=false) {
    const prev = this.peers.get(userId);
    const peer = origConnect(userId, isInitiator);
    peer.__created = Date.now();
    const emit = peer.emit.bind(peer);
    peer.emit = (ev, ...args) => {
      if ( (ev !== "close") && (ev !== "error") ) return emit(ev, ...args);
      const outer = emitting;
      emitting = peer;
      try { return emit(ev, ...args); } finally { emitting = outer; }
    };
    if ( prev && (prev !== peer) && !prev.destroyed ) prev.destroy();
    return peer;
  };

  c.initializePeerStream = async function(userId) {
    const peer = this.peers.get(userId);
    if ( peer && !peer.destroyed ) {
      if ( peer.connected || peer._connecting ) return peer;
      if ( (Date.now() - (peer.__created ?? 0)) < STUCK_MS ) return peer;
      this.peers.delete(userId);
      peer.destroy();
    }
    if ( !isDialer(userId) ) return null;
    return this.connectPeer(userId, true);
  };

  const origReceive = c.receiveSignal.bind(c);
  c.receiveSignal = function(userId, data) {
    const peer = this.peers.get(userId);
    // A new offer on a peer that never connected means the remote started over.
    if ( peer && (peer.destroyed || ((data?.type === "offer") && !peer.connected)) ) {
      this.peers.delete(userId);
      if ( !peer.destroyed ) peer.destroy();
    }
    return origReceive(userId, data);
  };

  await game.webrtc.connect();
  ui.notifications.info("AV glare patch applied and A/V reconnected");
})();
