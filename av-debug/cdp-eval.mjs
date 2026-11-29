// Usage: node cdp-eval.mjs <file-with-js-expression>
// Evaluates the expression in the Foundry /game tab over CDP port 9222 and prints the JSON result.
import { readFileSync } from "node:fs";
const expr = readFileSync(process.argv[2], "utf8");
const list = await (await fetch("http://127.0.0.1:9222/json/list")).json();
const tab = list.find(t => t.type === "page" && /\/game$/.test(t.url) && !t.url.startsWith("devtools"));
if ( !tab ) { console.error("No Foundry /game tab found"); process.exit(1); }
const ws = new WebSocket(tab.webSocketDebuggerUrl);
ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate",
  params: { expression: expr, awaitPromise: true, returnByValue: true } }));
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data);
  if ( msg.id !== 1 ) return;
  const r = msg.result;
  if ( r.exceptionDetails ) console.error("EXCEPTION:", r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  else console.log(typeof r.result.value === "string" ? r.result.value : JSON.stringify(r.result.value, null, 2));
  ws.close();
};
ws.onerror = e => { console.error("WS error", e.message); process.exit(1); };
