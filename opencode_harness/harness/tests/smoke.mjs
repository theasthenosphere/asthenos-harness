/**
 * tests/smoke.mjs — behavioral smoke suite for the asthenos plugins.
 *
 * The 2026-09-26/27 incident week showed the failure mode shape: plugins that
 * parse fine, load fine, and then quietly do the wrong thing live (push into
 * busy sessions, swallow pause commands, quote automation as operator text).
 * Parsing is not behavior. This suite drives the ACTUAL hook surface of each
 * plugin against a fake opencode client + a temp HOME, and asserts outcomes.
 *
 * Per-case isolation: the core module reads HOME at import time, so each case
 * spawns a FRESH module instance via cache-busting import query AND a fresh
 * temp HOME. Runtime: ~3s. No network, no real opencode state touched.
 *
 * Run: node tests/smoke.mjs   (from harness/)
 */
import { mkdtempSync, writeFileSync, existsSync, readFileSync, utimesSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const AP_CORE = join(ROOT, "cores", "asthenos-autopilot.core.js");

let failures = 0, runs = 0;
const ok = (name, cond, extra = "") => { runs++; if (cond) console.log(`  ok  ${name}`); else { failures++; console.error(`FAIL  ${name} ${extra}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeHome() {
  const h = mkdtempSync(join(tmpdir(), "asth-smoke-"));
  mkdirSync(join(h, ".local/share/asthenos/autopilot"), { recursive: true });
  return h;
}
function writeFlag(h, extra = {}) {
  writeFileSync(join(h, ".local/share/asthenos/autopilot/enabled"),
    JSON.stringify({ session: "ses_t1", delay_s: 0.05, trigger: "timer", settle_s: 0.05, operator_quiet_s: 0, max_hours: 24, model_routing: false, supervision: "supervised", ...extra }));
}
function writeAssignment(h) {
  writeFileSync(join(h, ".local/share/asthenos/autopilot/assignment.md"), "TEST SCOPE: work the test queue until empty.\n");
}
function makeClient({ messages = [], status = {} } = {}) {
  const calls = { prompts: [], summarize: 0 };
  const client = {
    session: {
      prompt: async (b) => { calls.prompts.push(b); return { data: {} }; },
      status: async () => ({ data: status }),
      messages: async () => ({ data: messages }),
      get: async () => ({ data: { parentID: null } }),
      list: async () => ({ data: [{ id: "ses_t1" }] }),
      todo: async () => ({ data: [] }),
      summarize: async () => { calls.summarize++; return { data: {} }; },
      children: async () => ({ data: [] }),
    },
    tui: { showToast: async () => ({}) },
  };
  return { client, calls };
}
async function loadAutopilot(h, client) {
  process.env.HOME = h;                       // module consts bind HOME at import
  const mod = await import(pathToFileURL(AP_CORE).href + "?t=" + Date.now() + Math.random());
  return mod.default({ client, directory: h });
}
const userMsg = (hooks, text) => hooks["chat.message"]({ sessionID: "ses_t1" }, { message: { role: "user", sessionID: "ses_t1" }, parts: [{ type: "text", text }] });
const idle = (hooks) => hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_t1" } } });

// ── 1. armed + idle → a push is made ─────────────────────────────────────────
{
  const h = fakeHome(); writeFlag(h); writeAssignment(h);
  const { client, calls } = makeClient();
  const hooks = await loadAutopilot(h, client);
  await idle(hooks);
  await sleep(400);
  ok("armed idle pushes", calls.prompts.length >= 1);
  ok("push carries autopilot sentinel", String(calls.prompts[0]?.body?.parts?.[0]?.text ?? "").includes("[asthenos-autopilot]"));
  await hooks.dispose?.();
}

// ── 2. in-flight assistant turn (no completed ts) → NO push ──────────────────
{
  const h = fakeHome(); writeFlag(h); writeAssignment(h);
  const inflight = [{ info: { role: "assistant", agent: "build", time: { created: Date.now() } }, parts: [] }];
  const { client, calls } = makeClient({ messages: inflight });
  const hooks = await loadAutopilot(h, client);
  await idle(hooks);
  await sleep(400);
  ok("in-flight assistant turn blocks the push", calls.prompts.length === 0, `(got ${calls.prompts.length})`);
  await hooks.dispose?.();
}

// ── 3. verbal pause is machine-enforced; resume clears it ────────────────────
{
  const h = fakeHome(); writeFlag(h); writeAssignment(h);
  const { client, calls } = makeClient();
  const hooks = await loadAutopilot(h, client);
  await userMsg(hooks, "pause");
  ok("pause writes the paused flag", existsSync(join(h, ".local/share/asthenos/autopilot/paused")));
  await idle(hooks); await sleep(300);
  ok("paused loop never pushes", calls.prompts.length === 0, `(got ${calls.prompts.length})`);
  await userMsg(hooks, "resume");
  ok("resume clears the paused flag", !existsSync(join(h, ".local/share/asthenos/autopilot/paused")));
  await idle(hooks); await sleep(300);
  ok("resumed loop pushes again", calls.prompts.length >= 1);
  await hooks.dispose?.();
}

// ── 4. watchdog/automation messages never become operator directives ─────────
{
  const h = fakeHome(); writeFlag(h); writeAssignment(h);
  const { client, calls } = makeClient();
  const hooks = await loadAutopilot(h, client);
  await userMsg(hooks, "[asthenos-watchdog] The provider returned a degenerate empty reply. Retry your last step now.");
  await idle(hooks); await sleep(300);
  const body = String(calls.prompts[0]?.body?.parts?.[0]?.text ?? "");
  ok("watchdog text never quoted as operator directive", !body.includes("degenerate empty reply"));
  await hooks.dispose?.();
  // positive control: a real operator directive does get quoted in a fresh armed instance
  const h2 = fakeHome(); writeFlag(h2); writeAssignment(h2);
  const { client: client2, calls: calls2 } = makeClient();
  const hooks2 = await loadAutopilot(h2, client2);
  await userMsg(hooks2, "please prioritize the flux capacitor recalibration first");
  await idle(hooks2); await sleep(300);
  const body2 = String(calls2.prompts[0]?.body?.parts?.[0]?.text ?? "");
  ok("real operator directive IS quoted in the push", body2.includes("flux capacitor"), "directive missing");
  await hooks2.dispose?.();
}

// ── 5. "reset the timer" refreshes the armed window without other side effects ─
{
  const h = fakeHome(); writeFlag(h); writeAssignment(h);
  const flagPath = join(h, ".local/share/asthenos/autopilot/enabled");
  const old = Date.now() / 1000 - 3600; utimesSync(flagPath, old, old);
  const { client } = makeClient();
  const hooks = await loadAutopilot(h, client);
  await userMsg(hooks, "reset the timer");
  const { statSync } = await import("node:fs");
  ok("timer-reset refreshes the flag mtime", statSync(flagPath).mtimeMs > (old + 3000) * 1000 - 1000);
  await hooks.dispose?.();
}

// ── 6. queue extraction: Landed section never surfaces as CURRENT FOCUS ──────
{
  const h = fakeHome(); writeFlag(h); writeAssignment(h);
  writeFileSync(join(h, ".local/share/asthenos/autopilot/queue.md"),
    "# q\n## Open\n- [x] RECOVER lower.ub — DONE long ago\n- [ ] ring0 v1 kernel boot\n\n## Landed\n- lower.ub recovered\n");
  const { client, calls } = makeClient();
  const hooks = await loadAutopilot(h, client);
  await idle(hooks); await sleep(300);
  const body = String(calls.prompts[0]?.body?.parts?.[0]?.text ?? "");
  ok("CURRENT FOCUS is the open item", body.includes("ring0 v1 kernel boot"), body.slice(0, 400));
  ok("landed lower.ub history not quoted in push", !body.includes("recovered"));
  await hooks.dispose?.();
}

// ── 7. inbox dedupe: replayed events append once; legacy rows compact ───────
//
// The duplicate bug: two plugin-host instances (or a replay after a hot
// reload) delivered the same session event, and both recorders appended it to
// the shared JSONL. The per-process `seen` set could not catch it. This case
// drives the real writer twice and the real compaction over a legacy file.
{
  const h = fakeHome();
  const inbox = join(h, ".local/share/asthenos/inbox");
  mkdirSync(inbox, { recursive: true });
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const file = join(inbox, `inbox-${day}.jsonl`);
  const at = new Date().toISOString();
  const legacy = (kind, text, ts, step, extra = {}) =>
    JSON.stringify({ ts, day, time: "12:00:00", kind, sessionID: "ses_dup", title: null, step, chars: text.length, text, ...extra }) + "\n";
  // Two live-host duplicates of the same user prompt: same text, same second,
  // different step counters, and no messageID (the pre-fix format).
  writeFileSync(file,
    legacy("user", "same prompt", at, 756) +
    legacy("user", "same prompt", at, 8) +
    legacy("assistant", "same answer", at, 756, { ordinal: 0 }) +
    legacy("assistant", "same answer", at, 8, { ordinal: 0 }) +
    legacy("error", "distinct error", at, 1));
  // The provenance audit still knows the inboxID of the prompt.
  writeFileSync(join(inbox, "audit.jsonl"),
    JSON.stringify({ ts: at, action: "enqueued", sessionID: "ses_dup", inboxID: "msg_legacy_1", text: "same prompt" }) + "\n");

  process.env.HOME = h;
  process.env.ASTHENOS_USER_INBOX = "1";
  const url = pathToFileURL(join(ROOT, "plugins/asthenos-user-inbox/index.js")).href + `?v=${Date.now()}`;
  const mod = await import(url);
  const rows = () => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

  const compacted = rows();
  ok("legacy duplicate user rows collapse to one", compacted.filter((r) => r.kind === "user").length === 1, `(got ${compacted.filter((r) => r.kind === "user").length})`);
  ok("legacy duplicate assistant rows collapse to one", compacted.filter((r) => r.kind === "assistant").length === 1);
  ok("distinct rows survive compaction", compacted.some((r) => r.kind === "error" && r.text === "distinct error"));
  ok("legacy user row gains the timeline messageID", compacted.find((r) => r.kind === "user")?.messageID === "msg_legacy_1", JSON.stringify(compacted.find((r) => r.kind === "user")));

  const before = rows().length;
  mod.writeRecord("user", "ses_dup", null, 1, "new prompt", { messageID: "msg_new_1" });
  mod.writeRecord("user", "ses_dup", null, 1, "new prompt", { messageID: "msg_new_1" });      // replay
  mod.writeRecord("assistant", "ses_dup", null, 1, "part", { messageID: "msg_asst_1", ordinal: 0 });
  mod.writeRecord("assistant", "ses_dup", null, 1, "part", { messageID: "msg_asst_1", ordinal: 0 }); // replay
  mod.writeRecord("assistant", "ses_dup", null, 1, "part", { messageID: "msg_asst_1", ordinal: 1 }); // distinct part
  const after = rows();
  ok("replayed events append exactly once", after.length - before === 3, `(appended ${after.length - before})`);
  ok("per-part ordinal is preserved", after.filter((r) => r.messageID === "msg_asst_1").length === 2);
}

// ── 8. multi-directory location eviction must not kill active bridge ────────
{
  const h = fakeHome();
  process.env.HOME = h;
  const { client } = makeClient();
  const makeCtx = (dir) => ({
    location: { directory: dir },
    provider: { list: async () => [] },
    session: {
      ...client.session,
      hook: () => {},
      context: async () => [],
      instructions: { entry: { put: async () => {}, remove: async () => {} } },
    },
    tool: { hook: () => {}, transform: () => {} },
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise((r) => signal?.addEventListener("abort", r, { once: true }));
        },
      }),
    },
  });
  const modUrl = pathToFileURL(join(ROOT, "plugins/asthenos-autopilot/index.js")).href + `?v=${Date.now()}`;
  const pluginMod = (await import(modUrl)).default;

  // Boot secondary dir first, then Asthenosphere, then reload Desktop, then evict Desktop.
  const stopOther = await pluginMod.setup(makeCtx("/tmp/other_proj"));
  const stopAsth = await pluginMod.setup(makeCtx("/tmp/Asthenosphere"));
  ok("Asthenosphere elected leader over secondary dir",
     globalThis.__asthenosAutopilotHot?.directory === "/tmp/Asthenosphere");

  const firstAsth = globalThis.__asthenosAutopilotHot;
  const stopAsth2 = await pluginMod.setup(makeCtx("/tmp/Asthenosphere"));
  ok("same-dir re-setup disposes prior same-dir instance",
     firstAsth?.disposed === true && globalThis.__asthenosAutopilotHot !== firstAsth && !globalThis.__asthenosAutopilotHot?.disposed);

  const stopDesktop = await pluginMod.setup(makeCtx("/tmp/Desktop"));
  ok("Desktop setup does not steal leadership from live Asthenosphere",
     globalThis.__asthenosAutopilotHot?.directory === "/tmp/Asthenosphere");

  // Evicting Desktop leaves Asthenosphere alive and leader.
  stopDesktop();
  ok("evicting Desktop keeps Asthenosphere leader alive",
     globalThis.__asthenosAutopilotHot?.directory === "/tmp/Asthenosphere" && !globalThis.__asthenosAutopilotHot?.disposed);

  // Evicting Asthenosphere fails over leadership to surviving /tmp/other_proj.
  stopAsth(); // no-op for already-disposed first instance
  ok("disposing superseded same-dir instance does not clobber live leader",
     globalThis.__asthenosAutopilotHot?.directory === "/tmp/Asthenosphere");
  stopAsth2();
  ok("evicting Asthenosphere fails over leadership to remaining dir",
     globalThis.__asthenosAutopilotHot?.directory === "/tmp/other_proj" && !globalThis.__asthenosAutopilotHot?.disposed);

  stopOther();
  ok("final eviction clears leader cleanly", globalThis.__asthenosAutopilotHot === null);
}

console.log(`\n${runs - failures}/${runs} passing${failures ? ` — ${failures} FAILURES` : ""}`);
process.exit(failures ? 1 : 0);
