/**
 * Replaces the built-in SimplePeerAVClient with a subclass that fixes peer churn:
 * - Only the user with the lower id dials each pair, so offers never cross (glare).
 * - The reconnect poll leaves a negotiating peer alone until NEGOTIATION_TIMEOUT_MS.
 * - A replaced peer is destroyed instead of leaked.
 * - close, error and stream events from a peer that is no longer mapped for its user are ignored.
 * - A fresh offer on a peer that never connected restarts negotiation with a new peer.
 */

const MODULE_ID = "rtc-patch";
const NEGOTIATION_TIMEOUT_MS = 15000;
const CREATED = Symbol("createdAt");
const PEER_N = Symbol("peerNumber");
const LAST_SDP_IN = Symbol("lastSdpIn");
const userName = id => game.users?.get(id)?.name ?? id;
const iceUfrag = sdp => sdp?.match(/^a=ice-ufrag:(\S+)/m)?.[1];

Hooks.once("init", () => {
  const Stock = foundry.av?.clients?.SimplePeerAVClient;
  if ( !Stock || (CONFIG.WebRTC.clientClass !== Stock) ) {
    console.log(`${MODULE_ID} | A/V client is not the built-in SimplePeerAVClient, not patching`);
    return;
  }
  // Key added by the proposed upstream fix
  if ( "peerNegotiationTimeoutMS" in CONFIG.WebRTC ) {
    console.log(`${MODULE_ID} | Foundry includes an upstream peer negotiation fix, not patching`);
    return;
  }
  CONFIG.WebRTC.clientClass = createPatchedClient(Stock);
  console.log(`${MODULE_ID} | Patched SimplePeerAVClient installed`);
});

function createPatchedClient(Stock) {
  return class PatchedSimplePeerAVClient extends Stock {

    /** The peer currently emitting close or error, if any. */
    #emitting = null;

    #peerCount = 0;

    /**
     * Counts and recent events for each case the patch handles. Read from the console:
     * game.webrtc.client.rtcPatch.summary()
     */
    rtcPatch = {
      stats: { peersCreated: 0, connects: 0, errors: 0, stuckDestroyed: 0, restartOnOffer: 0,
        replacedDestroyed: 0, staleDisconnectIgnored: 0, staleStreamIgnored: 0, strayAnswerDropped: 0,
        unexpectedAnswerDropped: 0, duplicateSignalDropped: 0 },
      log: [],
      summary: () => ({ stats: this.rtcPatch.stats, pcLive: this.#countLivePCs(), peers: [...this.peers].map(([u, p]) => ({ user: userName(u),
        peer: p[PEER_N], initiator: p.initiator, connected: p.connected, ice: p._pc?.iceConnectionState })) })
    };

    /** Every peer created whose RTCPeerConnection may still be open. */
    #tracked = new Set();

    /** Open RTCPeerConnections, including leaked ones. Healthy when equal to the connected peer count. */
    #countLivePCs() {
      for ( const p of this.#tracked ) {
        if ( p.destroyed && (!p._pc || (p._pc.connectionState === "closed")) ) this.#tracked.delete(p);
      }
      return [...this.#tracked].filter(p => p._pc && (p._pc.connectionState !== "closed")).length;
    }

    /** Log an event. Events named in rtcPatch.stats are also counted. */
    #record(event, userId, peer, extra={}) {
      if ( event in this.rtcPatch.stats ) this.rtcPatch.stats[event]++;
      const log = this.rtcPatch.log;
      log.push({ t: new Date().toISOString().slice(11, 23), event, user: userName(userId), peer: peer?.[PEER_N], ...extra });
      if ( log.length > 500 ) log.shift();
    }

    /** @override */
    async initializePeerStream(userId) {
      const peer = this.peers.get(userId);
      if ( peer?.destroyed ) this.peers.delete(userId);
      else if ( peer ) {
        if ( peer.connected || peer._connecting ) return peer;
        if ( (Date.now() - (peer[CREATED] ?? 0)) < NEGOTIATION_TIMEOUT_MS ) return peer;
        this.#record("stuckDestroyed", userId, peer, { ice: peer._pc?.iceConnectionState });
        this.peers.delete(userId);
        peer.destroy();
      }
      // Only one side of each pair initiates
      if ( game.userId > userId ) return null;
      return this.connectPeer(userId, true);
    }

    /** @override */
    receiveSignal(userId, data) {
      const peer = this.peers.get(userId);
      if ( data?.sdp ) this.#record("sdpIn", userId, peer, { type: data.type, ufrag: iceUfrag(data.sdp),
        signaling: peer?._pc?.signalingState });

      // During startup Game buffers socket events and replays them once ready, while the av listener is already
      // active, so the same signal can be handled twice. Applying a repeat breaks the peer: a second answer
      // destroys it, and a second offer restarts it.
      const live = peer && !peer.destroyed;
      if ( data?.sdp && live && (peer[LAST_SDP_IN] === data.sdp) ) {
        this.#record("duplicateSignalDropped", userId, peer, { type: data.type });
        return;
      }

      // An answer is only valid while our offer is pending. SimplePeer destroys the peer on any other answer,
      // even a connected one, so drop it.
      const pc = peer?._pc;
      const remoteUfrag = iceUfrag(pc?.remoteDescription?.sdp);
      if ( (data?.type === "answer") && pc && live && (pc.signalingState !== "have-local-offer") ) {
        this.#record("unexpectedAnswerDropped", userId, peer, { signaling: pc.signalingState,
          ufrag: iceUfrag(data.sdp), remoteUfrag });
        return;
      }

      // A new offer from a different remote connection, on a peer that never connected, means the remote
      // restarted negotiation. An offer from the same remote connection is a renegotiation and is passed through.
      const restart = (data?.type === "offer") && live && !peer.connected
        && (!remoteUfrag || (iceUfrag(data.sdp) !== remoteUfrag));
      if ( peer && (peer.destroyed || restart) ) {
        if ( restart ) this.#record("restartOnOffer", userId, peer, { signaling: pc?.signalingState });
        this.peers.delete(userId);
        if ( !peer.destroyed ) peer.destroy();
      }
      // An answer is only valid for our own offer. With no live peer it belongs to one already torn down.
      if ( (data?.type === "answer") && !this.peers.has(userId) ) {
        this.#record("strayAnswerDropped", userId);
        return;
      }
      const result = super.receiveSignal(userId, data);
      if ( data?.sdp ) {
        const current = this.peers.get(userId);
        if ( current ) current[LAST_SDP_IN] = data.sdp;
      }
      return result;
    }

    /** @override */
    connectPeer(userId, isInitiator=false) {
      const prior = this.peers.get(userId);
      const peer = super.connectPeer(userId, isInitiator);
      peer[CREATED] = Date.now();
      peer[PEER_N] = ++this.#peerCount;
      this.#tracked.add(peer);

      // Offer every media kind up front so the answerer never needs a transceiverRequest renegotiation.
      // A duplicated first answer applied to that renegotiation fails with an m-line order mismatch.
      // Joins SimplePeer's batched first offer because negotiation is deferred to a microtask.
      const recvOnly = [];
      if ( isInitiator ) {
        const have = new Set(this.localStream?.getTracks().map(t => t.kind) ?? []);
        for ( const kind of ["audio", "video"] ) {
          if ( have.has(kind) ) continue;
          peer.addTransceiver(kind, { direction: "recvonly" });
          recvOnly.push(kind);
        }
      }
      this.#record("peersCreated", userId, peer, { initiator: isInitiator, replaces: prior?.[PEER_N],
        recvOnly: recvOnly.join("+") || undefined });

      // The base class listeners can't be edited, so filter at emit
      const emit = peer.emit.bind(peer);
      peer.emit = (event, ...args) => {
        if ( (event === "stream") && (this.peers.get(userId) !== peer) ) {
          this.#record("staleStreamIgnored", userId, peer);
          return false;
        }
        if ( event === "connect" ) this.#record("connects", userId, peer);
        if ( (event === "signal") && args[0]?.sdp ) this.#record("sdpOut", userId, peer, { type: args[0].type,
          ufrag: iceUfrag(args[0].sdp) });
        if ( event === "error" ) this.#record("errors", userId, peer, { code: args[0]?.code, msg: args[0]?.message });
        if ( (event !== "close") && (event !== "error") ) return emit(event, ...args);
        const outer = this.#emitting;
        this.#emitting = peer;
        try { return emit(event, ...args); }
        finally { this.#emitting = outer; }
      };

      if ( prior && (prior !== peer) && !prior.destroyed ) {
        this.#record("replacedDestroyed", userId, prior);
        prior.destroy();
      }
      return peer;
    }

    /** @override */
    async disconnectPeer(userId) {
      // Runs synchronously inside the emitting peer's close/error listener
      const source = this.#emitting;
      if ( source && (this.peers.get(userId) !== source) ) {
        this.#record("staleDisconnectIgnored", userId, source, { mapped: this.peers.get(userId)?.[PEER_N] });
        return;
      }
      return super.disconnectPeer(userId);
    }
  };
}
