# RTC Peer Race Fix

Foundry VTT module that fixes peer churn in the built-in A/V client (`SimplePeerAVClient`).

With 3+ users, the stock client's 8 second reconnect poll replaces peers that are still negotiating, and every client dials every other client. Symptoms:

- Video feeds flicker on an ~8s cycle.
- Different users see different subsets of feeds.
- Abandoned `RTCPeerConnection`s are never closed. Over a long session video stops for everyone until a reload.
- Console errors such as `Failed to set remote answer sdp: Called in wrong state: stable`, `wrong state: have-remote-offer`, `Failed to start SCTP transport`, and `Rejected data channel transport`.

Upstream report: https://github.com/foundryvtt/foundryvtt/issues/15029

## Install

Manifest URL:

```
https://github.com/AndrewBurian/foundry-rtc-patch/releases/latest/download/module.json
```

Enable the module in the world. It must be enabled for every client that should run the fix, but a pair of users is fixed if either side runs it.

## Compatibility

- Foundry 14.
- Only replaces `CONFIG.WebRTC.clientClass` if it is still the stock `SimplePeerAVClient`. Other A/V modules (such as LiveKit) are left alone.
- Does nothing if `CONFIG.WebRTC.peerNegotiationTimeoutMS` exists, which is the config key added by the proposed upstream fix.

## How it works

A subclass of `SimplePeerAVClient` is set as `CONFIG.WebRTC.clientClass` in the `init` hook.

- Deterministic initiator: only the user with the lower id dials each pair. The other side only answers. This removes glare, including against unpatched clients.
- Negotiation grace: the poll leaves a peer that is negotiating alone for 15s, then destroys it before redialing.
- Replaced peers are destroyed instead of leaked.
- Identity-checked teardown: `close`, `error` and `stream` events from a peer that is no longer mapped for its user are ignored. Before, a stale peer's `close` destroyed the current peer.
- An `offer` from a new remote connection (different ICE ufrag) arriving at a peer that never connected destroys it and answers with a new peer. Other offers are renegotiations and are passed through.
- A repeated offer or answer for the same peer is dropped. A client that has just loaded handles some `av` messages twice (see Known issues).
- An `answer` arriving with no live peer is dropped. Stock Foundry creates a new answering peer for it, which fails with `Called in wrong state: stable`.
- An `answer` arriving while the peer has no offer pending is dropped. SimplePeer destroys the peer on it, even a connected one.
- The dialer adds a `recvonly` transceiver for each media kind its own stream lacks, such as audio for a camera-only user. Without it, SimplePeer renegotiates after connecting to request the missing transceiver. A duplicated answer to the first offer that arrives during that renegotiation is applied to the wrong offer and fails with `The order of m-lines in answer doesn't match order in offer`, and Foundry then destroys the working link.

## Known issues

- Duplicate signals at startup: `Game` buffers all socket events from page load until `activateSocketListeners()` runs after the canvas is ready, then replays them (`client/game.mjs:506`, `:1970`, `:2004`). `initializeRTC()` runs earlier (`:746`), so the A/V client's `av` listener is already registered during buffering. An `av` message arriving in that window is handled live and again on replay, 0.1-2.3s later. The module drops repeated offers and answers. Without that, the link fails and redials on the next poll (up to 8s), which shows as one flicker and does not leak connections.
- Dock re-renders: Foundry re-renders every camera view on any peer event, so all feeds flicker once when a user joins or reconnects. The module does not change this.

## Diagnostics

Each client records what the patch handled. Run in the console:

```js
game.webrtc.client.rtcPatch.summary()   // counts, live RTCPeerConnections, current peers
game.webrtc.client.rtcPatch.log         // last 500 events with timestamps
```

- `stuckDestroyed`: a peer still negotiating after 15s was torn down before redialing.
- `restartOnOffer`: an offer arrived for a peer that never connected, so negotiation restarted.
- `replacedDestroyed`: a mapped peer was replaced and destroyed instead of leaked.
- `staleDisconnectIgnored`: a stale peer's `close` or `error` would have torn down the current peer.
- `staleStreamIgnored`: a stale peer's stream was not shown.
- `strayAnswerDropped`: an answer arrived for a peer already torn down.
- `duplicateSignalDropped`: the same offer or answer arrived twice for a peer.
- `unexpectedAnswerDropped`: a different answer arrived while the peer had no offer pending. The log entry shows both ICE ufrags.
- `sdpIn` / `sdpOut` log entries record each offer and answer with its ICE ufrag.
- `peersCreated` log entries show `recvOnly` when transceivers were added to the offer.
- `errors`: SimplePeer errors, with code and message in the log.

`pcLive` should equal the number of connected peers.

### Report macro

`macros/rtc-patch-report.js` is a script macro that players can run during a game to send their diagnostics to the GM. Create it as a script macro with default ownership Observer. It whispers a one-line summary to the GM and stores the full report (versions, browser, active users, summary and event log) in the chat message flag `rtc-patch.report`. Read reports on the GM client with:

```js
game.messages.contents.map(m => m.flags?.["rtc-patch"]?.report ?? m.flags?.world?.rtcPatchReport).filter(Boolean)
```

## Debug tooling

`av-debug/` contains the scripts used to diagnose the issue. They need Chrome started with `--remote-debugging-port=9222` and Node 22+.

- `cdp-eval.mjs <file.js>`: evaluates a JS expression in the Foundry `/game` tab and prints the result.
- `av-logger.js`: numbers each SimplePeer instance and logs create/replace, signals, ICE state, errors, closes and dock renders. Counts live `RTCPeerConnection`s, including leaked ones. Read with `__av.summary()` and `__av.since(seconds)`.
- `reinject.mjs <av-logger.js>`: waits for the tab to reload and injects the logger as soon as the A/V client exists, to capture joins.
- `av-glare-patch.js`: the same fix applied to a running client from the console. It reconnects A/V and is lost on reload.

A healthy client has `__av.stats.pcLive` equal to the number of connected peers.

## License

MIT
