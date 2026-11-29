// RTC Patch Report: whisper this client's A/V diagnostics to the GM.
// Script macro, default ownership Observer so players can run it.
// The full report is stored in the chat message flag "rtc-patch.report", or "world.rtcPatchReport"
// when the module is inactive (flag scopes must be an active package).
const client = game.webrtc?.client;
const diag = client?.rtcPatch;
const report = {
  user: game.user.name,
  at: new Date().toISOString(),
  foundry: game.version,
  module: game.modules.get("rtc-patch")?.active ? game.modules.get("rtc-patch").version : null,
  client: client?.constructor?.name ?? null,
  browser: navigator.userAgent,
  activeUsers: game.users.filter(u => u.active).map(u => u.name),
  summary: diag?.summary() ?? null,
  log: diag?.log ?? []
};

let detail;
if ( !diag ) detail = `Patch diagnostics unavailable (client ${report.client ?? "none"}, module ${report.module ?? "inactive"})`;
else {
  const counts = Object.entries(report.summary.stats).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`);
  const connected = report.summary.peers.filter(p => p.connected).length;
  detail = [`peers ${connected}/${report.summary.peers.length} connected`, `pcLive ${report.summary.pcLive}`, ...counts].join(", ");
}

await ChatMessage.create({
  content: `<p><strong>RTC patch report</strong> from ${report.user} (module ${report.module ?? "inactive"})</p><p>${detail}</p>`,
  whisper: ChatMessage.getWhisperRecipients("GM").map(u => u.id),
  flags: report.module ? { "rtc-patch": { report } } : { world: { rtcPatchReport: report } }
});
ui.notifications.info("A/V report sent to the GM");
