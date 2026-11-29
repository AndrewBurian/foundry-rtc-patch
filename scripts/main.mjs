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

    /** @override */
    async initializePeerStream(userId) {
      const peer = this.peers.get(userId);
      if ( peer?.destroyed ) this.peers.delete(userId);
      else if ( peer ) {
        if ( peer.connected || peer._connecting ) return peer;
        if ( (Date.now() - (peer[CREATED] ?? 0)) < NEGOTIATION_TIMEOUT_MS ) return peer;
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
      // A new offer on a peer that never connected means the remote restarted negotiation.
      // An offer on a connected peer is a renegotiation and is passed through.
      if ( peer && (peer.destroyed || ((data?.type === "offer") && !peer.connected)) ) {
        this.peers.delete(userId);
        if ( !peer.destroyed ) peer.destroy();
      }
      return super.receiveSignal(userId, data);
    }

    /** @override */
    connectPeer(userId, isInitiator=false) {
      const prior = this.peers.get(userId);
      const peer = super.connectPeer(userId, isInitiator);
      peer[CREATED] = Date.now();

      // The base class listeners can't be edited, so filter at emit
      const emit = peer.emit.bind(peer);
      peer.emit = (event, ...args) => {
        if ( (event === "stream") && (this.peers.get(userId) !== peer) ) return false;
        if ( (event !== "close") && (event !== "error") ) return emit(event, ...args);
        const outer = this.#emitting;
        this.#emitting = peer;
        try { return emit(event, ...args); }
        finally { this.#emitting = outer; }
      };

      if ( prior && (prior !== peer) && !prior.destroyed ) prior.destroy();
      return peer;
    }

    /** @override */
    async disconnectPeer(userId) {
      // Runs synchronously inside the emitting peer's close/error listener
      const source = this.#emitting;
      if ( source && (this.peers.get(userId) !== source) ) return;
      return super.disconnectPeer(userId);
    }
  };
}
