// Wait for the Foundry tab to reload, then inject the logger as soon as the A/V client and dock exist.
// Usage: node reinject.mjs <logger.js>
import { readFileSync } from "node:fs";
const logger = readFileSync(process.argv[2], "utf8");
const probe = "(() => { try { return (typeof game !== 'undefined') && !!game.webrtc?.client && !!ui?.webrtc && !window.__av; } catch { return false; } })()";
const evalIn = (url, expr) => new Promise((res, rej) => {
  const ws = new WebSocket(url);
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, returnByValue: true } }));
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if ( m.id === 1 ) { ws.close(); res(m.result?.result?.value); } };
  ws.onerror = () => rej(new Error("ws"));
});
const deadline = Date.now() + 10 * 60 * 1000;
let sawGone = false;
while ( Date.now() < deadline ) {
  try {
    const list = await (await fetch("http://127.0.0.1:9222/json/list")).json();
    const tab = list.find(t => t.type === "page" && /\/game$/.test(t.url));
    if ( tab ) {
      const hasLogger = await evalIn(tab.webSocketDebuggerUrl, "!!window.__av");
      if ( !hasLogger ) sawGone = true;
      if ( sawGone && await evalIn(tab.webSocketDebuggerUrl, probe) ) {
        console.log(new Date().toISOString(), await evalIn(tab.webSocketDebuggerUrl, logger));
        process.exit(0);
      }
    }
  } catch {}
  await new Promise(r => setTimeout(r, 100));
}
console.log("timed out");
