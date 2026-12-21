/**
 * asthenos-autopilot.js — autonomous continuation controller v3.9 (2026-09-25).
 * v3.9: the degenerate-reply nurse + context-pressure sentinel moved OUT to
 * asthenos-watchdog.js (always-on, not armed-gated — pausing autopilot must not
 * delete the safety net). v3.8's nurse filtered type=text parts and missed all
 * 7 of 2026-09-25's kimi "!!!!" incidents: the degeneracy is a REASONING-channel
 * stub (exactly 32 tokens, output=0, finish=stop), and it is provider-side
 * (41k-input bangs falsify the old 250k-clamp theory; catalog truth: 1,048,576).
 * Also fixed: poller `st`-before-declaration ReferenceError (prefix targets never
 * resolved), and assistant-final telemetry/markers now run on message.updated —
 * the 1.18.32 chat.message assistant arm arrives without parts/tokens, so
 * tokensCtx/noTools/repeat silently stayed 0 (context-budget + no-progress
 * breakers never populated).
 *
 * Push the model forward when the operator goes quiet — and let the MODEL
 * reason about whether to keep going. Also owns MODEL ROUTING under failure:
 * rate-limit (429), auth (401/403), misdirected/gone (404/410/421) and
 * deprecation all steer the session to the next-best model, with the opencode
 * Zen free roster as the guaranteed floor.
 *
 * ── CONTINUATION PROTOCOL (model reasons over continue-vs-stop) ──────────
 * Every autopilot push asks the model to begin its reply with EXACTLY one of:
 *   AUTOPILOT: CONTINUE            — found independent work; turn proceeds
 *   AUTOPILOT: BLOCKED — <what it needs>   — genuinely needs the operator;
 *                                    autopilot stands down until they speak
 *   AUTOPILOT: DONE                — assignment complete; stands down
 * The marker is parsed from the assistant's text parts. No marker + real tool
 * activity = CONTINUE (marker-less work counts). Marker-less AND idle chatter
 * is caught by the no-progress breaker below.
 *
 * ── MODEL ROUTING ─────────────────────────────────────────────────────────
 * Candidates are ordered per work class (`task_class` in the flag file:
 * coding | reasoning | general) via pattern ladders below. Error handling:
 *   429 / quota / rate-limit / resource_exhausted → PROVIDER cooldown 10 min
 *     (all models on a provider share its key — cool the provider, not the model)
 *   401 / 403 / invalid api key                   → PROVIDER cooldown 60 min, loud log
 *   404 / 410 / 421 / not found / deprecated/t/ed → MODEL permanently excluded
 *     (this process lifetime; restart re-tries — catalogs rotate)
 * Zen floor: any `opencode/*-free` (or classic free-allowlist) model is always
 * eligible as the last resort — free usage, rotating roster.
 * Swarm providers (nvidia-<id> = a contributor's key) are NEVER auto-routed
 * into a primary session unless `"swarm_routing": true` — a friend's credits
 * are not the primary loop's shock absorber. Operator's own `nvidia` key and
 * the opencode Zen free set are the default routing pool.
 * Pin: `"force_model": "nvidia/z-ai/glm-5.3"` in the flag file makes
 * that the always-preferred candidate (rotation only on its failure).
 *
 * ── CIRCUIT BREAKERS (any stands the session down until operator input) ──
 *   max_continues consecutive pushes · no_progress_repeat identical finals ·
 *   max_hours armed age · explicit BLOCKED/DONE markers from the model.
 *
 * ── FILES ─────────────────────────────────────────────────────────────────
 *   ~/.local/share/asthenos/autopilot/enabled      flag (+JSON knobs)
 *   ~/.local/share/asthenos/autopilot/assignment.md
 *   ~/.local/share/asthenos/autopilot/model_ladder.json   (optional override:
 *        { "coding": [...], "reasoning": [...], "general": [...], "zen_free": [...] })
 *   ~/.local/share/asthenos/autopilot/autopilot.jsonl     decision log
 *   ~/.local/share/asthenos/autopilot/routing_state.json  exclusions/cooldowns
 *        (persisted so a flapping model survives plugin reloads)
 *
 * Fail-open everywhere: a plugin hiccup may skip a push, never break a turn.
 */
import { existsSync, readFileSync, appendFileSync, mkdirSync, statSync, writeFileSync, renameSync, unlinkSync, utimesSync, readdirSync, watch, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
// @opencode-ai/plugin cannot be statically imported in this plugin host
// (bare-specifier resolution fails at module-eval → plugin silently absent;
// discovered 2026-09-25 when autopilot vanished from plugin-loads). Dynamic
// import + identity shim (same pattern as asthenos-sigil-guard): with the shim,
// tool defs' plain JSON-schema args pass through; only zod validation degrades.
let tool;
let TOOL_IMPORT_MODE = "real";
try {
  ({ tool } = await import("@opencode-ai/plugin"));
} catch {
  TOOL_IMPORT_MODE = "shim";
  tool = (def) => def;
}
import { dirname } from "node:path";

const DIR = `${process.env.HOME}/.local/share/asthenos/autopilot`;
const FLAG = `${DIR}/enabled`;
const FLAG_PAUSED = `${DIR}/paused`;   // presence = soft-park without deleting config (2026-09-25)
const ASSIGNMENT = `${DIR}/assignment.md`;
const LADDER_FILE = `${DIR}/model_ladder.json`;
const LOG = `${DIR}/autopilot.jsonl`;
const ROUTING_STATE = `${DIR}/routing_state.json`;
const LOOP_STATE = `${DIR}/loop_state.json`;      // per-session loop state, restart-surviving
const STATUS_FILE = `${DIR}/status.json`;       // live status surface (read by /autopilot status)
const QUEUE_FILE = `${DIR}/queue.md`;         // operator/model-maintained work queue (rotate mode)
const DONE_LOG = `${DIR}/completed.jsonl`;    // rotate-mode completion ledger
const ROUNDS_LOG = `${DIR}/rounds.jsonl`;     // per-push round record (tail of what the model did)
const BRIEFING = `${DIR}/return_briefing.md`; // latest operator-return briefing
const DIRECTIVES = `${DIR}/directives.jsonl`; // every operator message, timestamped — nothing typed is ever dropped

const SENTINEL = "[asthenos-autopilot]";
// Synthetic inbound text (our own pushes, watchdog retries, recovery notes) is
// NEVER the operator's directive. The recovery template starts with
// "[autopilot recovery]" rather than the asthenos- prefix, so it slipped past
// the old filter and got stored as `lastOperatorText` — then re-quoted at top
// precedence in every later push (autopilot quoting itself).
const SYNTHETIC_RE = /^\s*\[(asthenos-[a-z-]+|autopilot recovery)\]/i;

// Terminal protocol marker scan: first two or last two non-empty lines, so a
// claim must sit at the boundary of a turn rather than mid-prose. Shared by the
// final handler and by the idle gate (which re-reads the chat output to remove
// the event-ordering race).
function protocolMarker(txt, kind) {
  const lines = String(txt ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const l of [...lines.slice(0, 2), ...lines.slice(-2)]) {
    const m = new RegExp(`^AUTOPILOT:\\s*${kind}\\s*[-—:]?\\s*(.*)$`, "i").exec(l);
    if (m) return (m[1] ?? "").trim();
  }
  return null;
}

// ── defaults ───────────────────────────────────────────────────────────────
const DEFAULTS = {
  delay_s: 45,
  trigger: "turn-end",    // "turn-end" = push on the model's own turn-end intent (default); "timer" = legacy quiet-window
  settle_s: 2,            // turn-end: settle after the last activity before pushing
  max_continues: 25,
  no_progress_repeat: 3,
  max_hours: 4,
  tick_s: 15,             // cold-start poller cadence
  model_routing: true,
  task_class: "coding",
  swarm_routing: false,
  force_model: "",
  session: "",            // optional: only this session id (or unique prefix) gets pushed
  max_context_tokens: 0,        // 0 = AUTO: 90% of the session model's real window (ctxLimitFor); explicit number overrides
  max_push_failures: 3,         // consecutive push errors → wrap-up + stand down
  no_toolcall_repeat: 2,        // talk-only turns (no tool calls) → wrap-up + stand down
  hold_agents: ["plan"],        // never drive these agents (planning-only)
  done_mode: "rotate",          // DEFAULT rotate: DONE completes the ITEM and arms the NEXT task ("stop" = single scope)
  max_items: 10,                // rotate-mode cap (0 = unlimited)
  audit_every: 5,               // every Nth push includes an audit sweep (0=off)
  supervision: "supervised",    // profile selector (see PROFILES)
};

// Supervision profiles (operator intent 2026-09-24): SUPERVISED is the default —
// operator at the desk but intermittently responsive; autopilot stands in for the
// answers they can't give: rotation uncapped, no push-count park, full-day window.
// UNSUPERVISED is declared per use (overnight/AFK): stricter caps + pacing.
// Flag-file keys override profile values; profile values override DEFAULTS. 0 = unlimited.
const PROFILES = {
  supervised: { max_continues: 0, max_items: 0, max_hours: 24, no_progress_repeat: 4,
                no_toolcall_repeat: 3, max_push_failures: 5, audit_every: 5, pace_primary_rpm: 30 },
  unattended: { max_continues: 25, max_items: 10, max_hours: 4, no_progress_repeat: 3,
                no_toolcall_repeat: 2, max_push_failures: 3, audit_every: 3, pace_primary_rpm: 24 },
};

// Pattern ladders: lowercase substrings, first match wins. Never references a
// model the provider catalog lacks — unmatched entries are inert, and runtime
// failures self-exclude, so stale entries are safe.
const DEFAULT_LADDERS = {
  coding: [
    "glm-5", "qwen3-coder", "qwen2.5-coder", "gpt-5",
    "deepseek-v4", "deepseek", "big-pickle",
  ],
  reasoning: [
    "glm-5", "deepseek-r1", "qwen3-235b", "gpt-5", "o3",
    "minimax", "nemotron-3-super",
  ],
  general: [
    "glm-5", "gpt-5", "minimax-m2", "llama-3.3-70b",
    "nemotron-3-super", "big-pickle",
  ],
  // Zen free floor — rotating roster; matched live against the catalog
  // (pattern order = preference). MiMo first per operator (multimodal).
  zen_free: [
    "mimo", "big-pickle", "nemotron-3-super-free", "minimax-m2.5-free",
    "qwen3-coder-free", "gpt-5-nano",
  ],
};

// Zen fallbacks proven LIVE on this machine (CLI-verified 2026-09-24):
// used only when the catalog is unreachable and we still must answer.
const ZEN_PROVEN_IDS = ["big-pickle", "nemotron-3-super-free", "minimax-m2.5-free"];

const COOLDOWN_RATE_LIMIT_MS = 10 * 60 * 1000;
const COOLDOWN_AUTH_MS = 60 * 60 * 1000;
const COOLDOWN_NETWORK_MS = 5 * 60 * 1000;

function logEvent(obj) {
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n");
  } catch { /* observability must not break the loop */ }
}
function writeJsonAtomicWorld(path, obj) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(obj, null, 1));
    renameSync(tmp, path);
    return true;
  } catch (e) {
    // Loud sink. This used to swallow silently, which is why a permanent
    // status-write failure left NO status.json and no trace of why.
    const seen = (globalThis.__apJsonFailSeen ??= new Set());
    if (!seen.has(path)) {
      seen.add(path);
      logEvent({ action: "json-write-failed", path, reason: String(e?.message ?? e).slice(0, 200) });
      try { unlinkSync(`${path}.tmp-${process.pid}`); } catch {}
    }
    return false;
  }
}
function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}
function writeJsonAtomic(path, obj) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(obj, null, 1));
    renameSync(tmp, path);
  } catch { /* best-effort persistence */ }
}
function readConfig() {
  if (!existsSync(FLAG)) return null;
  try { if (existsSync(FLAG_PAUSED)) return null; } catch {}   // pause operator-facing without losing config/mtime
  let cfg = {};
  try {
    const raw = readFileSync(FLAG, "utf8").trim();
    if (raw.startsWith("{")) cfg = JSON.parse(raw);
  } catch { /* bare flag = defaults */ }
  try { cfg.armedAt ??= statSync(FLAG).mtimeMs / 1000; } catch { cfg.armedAt = Date.now() / 1000; }
  const profile = PROFILES[cfg.supervision] ?? PROFILES.supervised;
  return { ...DEFAULTS, ...profile, ...cfg, supervision: cfg.supervision ?? "supervised" };
}
// Hot-path memo: bus events fire many times/sec during streaming; knob edits
// land within 2s — good enough for live tuning.
let cfgMemo = { at: 0, val: null };
function readConfigCached(ttlMs = 2000) {
  // Clock-step hardening (2026-10-11): this box's wall clock is untrustworthy
  // (documented multi-hour skew). If the clock steps BACKWARD after a memo is
  // captured, Date.now()-at goes negative, and the plain `< ttlMs` check then
  // serves the stale memo INDEFINITELY — observed live as vitalChecks
  // reporting a 71.2h-old armedAt minutes after the enabled file was re-touched
  // (f647 stood down on a phantom time-box). Refresh on ANY anomalous age.
  const age = Date.now() - cfgMemo.at;
  if (cfgMemo.at && age >= 0 && age < ttlMs) return cfgMemo.val;
  cfgMemo = { at: Date.now(), val: readConfig() };
  return cfgMemo.val;
}

// ── session targeting + per-session overrides ──────────────────────────────
// cfg.session: "" | id | id-prefix | array of ids/prefixes  ("" = all primary)
// cfg.sessions: { "<id-or-prefix>": {delay_s, max_continues, max_hours, ...} }
function targetsSession(cfg, sid) {
  const t = cfg?.session;
  if (!t) return true;
  const arr = Array.isArray(t) ? t : [t];
  return arr.some((p) => p && String(sid).startsWith(String(p)));
}
function matchOverride(cfg, sid) {
  const map = cfg?.sessions;
  if (!map || typeof map !== "object") return {};
  if (map[sid]) return map[sid];
  for (const k of Object.keys(map)) {
    if (String(sid).startsWith(k)) return map[k];
  }
  return {};
}
function cfgFor(cfg, sid) {
  if (!cfg) return null;
  return { ...cfg, ...matchOverride(cfg, sid), session: cfg.session, sessions: cfg.sessions };
}
function assignmentText() {
  try { const t = readFileSync(ASSIGNMENT, "utf8").trim(); return t.length >= 10 ? t : ""; }
  catch { return ""; }
}

// Per-session directive scope — when ~/.local/share/asthenos/autopilot/scopes/<full sid>.md
// exists, ITS text is what gets pinned into every push for that session, INSTEAD of the
// global assignment. This is how an armed loop drives two workstreams (UBELoER + gamecube/mimo)
// without the shared UBELoER plan hijacking a game-modding session. If no scope file exists,
// behavior is unchanged (global assignment + global queue).
function scopedAssignmentText(sid) {
  try {
    const per = `${DIR}/scopes/${sid}.md`;
    if (existsSync(per)) {
      const t = readFileSync(per, "utf8").trim();
      if (t.length >= 10) return { text: t, scope: per };
    }
  } catch {}
  return null;
}

/**
 * Per-session queue: scopes/<sid>.queue.md.
 *
 * A scoped session must NEVER inherit the global queue — that queue belongs to
 * a different workstream (2026-11-16: Ocarina pushes carried the UBELoER OS
 * roadmap because the scope only replaced the assignment, not the queue).
 * Scoped + no scoped queue = no queue.
 */
function scopedQueueText(sid) {
  try {
    const per = `${DIR}/scopes/${sid}.queue.md`;
    if (existsSync(per)) {
      const t = readFileSync(per, "utf8").trim();
      if (t.length >= 5) return { text: t, from: per };
    }
  } catch {}
  return null;
}

/** Queue source for a session: scoped, global, or "" (scoped-without-queue). */
function queueTextFor(sid) {
  const sq = scopedQueueText(sid);
  if (sq) return sq.text;
  if (scopedAssignmentText(sid)) return "";   // scoped session: never the global queue
  try { return readFileSync(QUEUE_FILE, "utf8"); } catch { return ""; }
}
function loadLadders() {
  const over = readJson(LADDER_FILE, null);
  if (over && typeof over === "object") return { ...DEFAULT_LADDERS, ...over };
  return DEFAULT_LADDERS;
}

// ── error classification ───────────────────────────────────────────────────
function classifyError(text) {
  const t = String(text ?? "").toLowerCase();
  if (!t) return null;
  if (/401|403|unauthorized|forbidden|invalid api key|authentication/.test(t)) return "auth";
  if (/429|too many|rate.?limit|quota|resource.?exhaust/.test(t)) return "rate_limit";
  if (/421|misdirected/.test(t)) return "model_gone";
  // "gone" as a bare word = HTTP 410 (observed in the wild: AI_APICallError: Gone
  // for nvidia/deepseek-ai/deepseek-v4-pro-0813 removal, 2026-09-24 log dive).
  if (/404|410|\bgone\b|not.?found|no such model|unknown model|deprecat|sunset|decommission|removed/.test(t)) return "model_gone";
  if (/econnreset|enotfound|etimedout|econnrefused|econnaborted|socket hang|cannot connect|getaddrinfo|network|fetch failed|fetcherror/.test(t)) return "network";
  if (/500|502|503|504|overloaded|unavailable/.test(t)) return "server";
  return "error";
}

import { appendFileSync as _apx, mkdirSync as _mkx } from "node:fs";
// Load marker — positive proof of initialization (canary fix, 2026-09-24).
try {
  const _f = `${process.env.HOME}/.local/share/asthenos/harness/plugin-loads.jsonl`;
  _mkx(_f.slice(0, _f.lastIndexOf("/")), { recursive: true });
  _apx(_f, JSON.stringify({ ts: new Date().toISOString(), plugin: "asthenos-autopilot", pid: process.pid, toolImportMode: TOOL_IMPORT_MODE }) + "\n");
} catch {}

export default async function AsthenosAutopilot({ client, directory, isActive }) {
  // Ownership fence for hot reloads: a superseded dispatcher's timers/poller may
  // still fire after disposal. The plugin passes a predicate that is true only
  // for the live instance; anything else must never push. Observed 2026-11-16:
  // a dozen zombie delegates each fired their own 60 s timer and delivered 20
  // pushes in four seconds *while the session was mid tool flight*.
  const owned = () => (typeof isActive === "function" ? isActive() !== false : true);
  // Build stamp: proves a reload actually re-executed THIS source (the host's
  // ESM loader may cache a dynamic import despite the ?t= cache-buster).
  logEvent({ action: "core-constructed", build: "2026-11-17-a" });
  const S = new Map();               // sessionID -> loop state
  const pending = new Map();         // sessionID -> timeout
  const persistedLoop = readJson(LOOP_STATE, {});   // survives restarts (breakers must not reset)
  let providerPool = [];             // from config hook (provider ids only)
  let catalog = null;                // [{provider, id, name, status, costFree}] live discovery
  let catalogAt = 0;
  let connectedProviders = null;     // providerIDs that can ACTUALLY authenticate

  // routing state persisted across plugin reloads
  const route = readJson(ROUTING_STATE, { excludeModels: {}, cooldownProviders: {}, switched: {}, rerouteBurst: {}, preferred: {} });
  // Older routing_state.json files predate `preferred` (and any future field).
  // A missing key made writeStatus() throw on route.preferred[id] and the catch
  // swallowed it — status.json was never written at all. Normalise on load.
  for (const k of ["excludeModels", "cooldownProviders", "switched", "rerouteBurst", "preferred"]) {
    if (!route[k] || typeof route[k] !== "object") route[k] = {};
  }

  const PERSIST_KEYS = ["consecutive", "repeat", "lastHash", "stoodDown", "standDownReason", "blockedRuns",
                        "modelOverride", "pushFails", "noTools", "tokensCtx", "agent", "itemsDone",
                        "lastOperatorAt", "lastOperatorText", "inStretch", "stretchStartAt", "stretchRounds", "lastTail",
                        // Turn evidence must survive a hot reload: losing the tool
                        // ledger mid-turn makes a real tool-using turn look
                        // talk-only (2026-11-17).
                        "_recentTools", "_lastTerminalAt",
                        // The turn's own decision survives a reload too, so a
                        // mid-turn hot reload does not look like a cold start.
                        "_lastTurnIntent"];
  function state(sid) {
    if (!S.has(sid)) {
      const base = {
        consecutive: 0, lastHash: "", repeat: 0, parentID: undefined,
        stoodDown: false, standDownReason: "", modelOverride: null,
        pushFails: 0, noTools: 0, tokensCtx: 0, agent: "", itemsDone: 0,
        lastOperatorAt: 0, lastOperatorText: "", inStretch: false, stretchStartAt: 0, stretchRounds: 0, lastTail: "",
        _recentTools: [],            // [{tool, ts}] — feeds the "search before BLOCKED" rule
      };
      S.set(sid, { ...base, ...(persistedLoop[sid] ?? {}) });   // restore breakers across restarts
    }
    return S.get(sid);
  }
  function saveLoop(sid) {
    try {
      const st = S.get(sid);
      if (!st) return;
      persistedLoop[sid] = Object.fromEntries(PERSIST_KEYS.map((k) => [k, st[k]]));
      writeJsonAtomicWorld(LOOP_STATE, persistedLoop);
    } catch { /* best-effort */ }
  }

  // live status surface — rewritten on every decision; /autopilot status reads it
  function writeStatus(reason, sidHint) {
    try {
      const cfg = readConfigCached(0);
      const sessions = {};
      if (!globalThis.__apStatusProbe) {
        globalThis.__apStatusProbe = 1;
        logEvent({ action: "status-probe", hit: true, file: STATUS_FILE });
      }
      for (const [id, st] of S) {
        sessions[id] = {
          state: st.stoodDown ? `stoodDown(${st.standDownReason})` : st.consecutive > 0 ? "active" : "watching",
          consecutive: st.consecutive, pushFails: st.pushFails, noTools: st.noTools,
          repeat: st.repeat, agent: st.agent || null, tokensCtx: st.tokensCtx,
          model: st.modelOverride || route.switched[id] || null,
          preferred: route.preferred[id] || null,
          pendingTimer: pending.has(id), itemsDone: st.itemsDone ?? 0,
          inStretch: st.inStretch ?? false,
          operatorAbsentS: st.lastOperatorAt ? Math.round((Date.now() - st.lastOperatorAt) / 1000) : null,
        };
      }
      const cool = Object.fromEntries(Object.entries(route.cooldownProviders)
        .map(([k, v]) => [k, { untilIso: new Date(v).toISOString(), active: Date.now() < v }]));
      // A scoped session must not report the global workstream's plan: showing
      // it here was the same leak (in the operator surface) that put UBELoER's
      // roadmap into Ocarina's pushes.
      const tgtRaw = cfg?.session;
      const tgtArr = Array.isArray(tgtRaw) ? tgtRaw : tgtRaw ? [tgtRaw] : [];
      const soleSid = tgtArr.length === 1 ? String(tgtArr[0]) : "";
      const soleScope = soleSid ? scopedAssignmentText(soleSid) : null;
      const headText = soleScope ? soleScope.text : assignmentText();
      const headQueue = soleSid ? queueTextFor(soleSid) : (() => { try { return readFileSync(QUEUE_FILE, "utf8"); } catch { return ""; } })();
      writeJsonAtomicWorld(STATUS_FILE, {
        ts: new Date().toISOString(), reason, armed: Boolean(cfg),
        knobs: cfg ? { delay_s: cfg.delay_s, max_continues: cfg.max_continues, max_hours: cfg.max_hours,
                       no_progress_repeat: cfg.no_progress_repeat, max_context_tokens: cfg.max_context_tokens || "auto(90% window)",
                       max_push_failures: cfg.max_push_failures, no_toolcall_repeat: cfg.no_toolcall_repeat,
                       task_class: cfg.task_class, model_routing: cfg.model_routing,
                       hold_agents: cfg.hold_agents, pace_primary_rpm: cfg.pace_primary_rpm } : null,
        targeting: cfg?.session ?? "", sessionOverrides: cfg?.sessions ?? {},
        supervision: cfg?.supervision ?? null, profiles: Object.keys(PROFILES),
        assignmentHead: headText.slice(0, 200),
        assignmentScope: soleScope ? soleSid : null,
        queueHead: String(headQueue || "").slice(0, 160),
        sessions, providerCooldowns: cool, excludedModels: route.excludeModels,
      });
    } catch (e) {
      // Loud sink: this catch silently hid a permanent TypeError
      // (route.preferred undefined in an older routing_state.json), so
      // status.json was NEVER written. Report the first failure, then stay quiet.
      if (!globalThis.__apStatusFailLogged) {
        globalThis.__apStatusFailLogged = 1;
        try { logEvent({ action: "status-write-failed", reason: String(e?.message ?? e).slice(0, 200) }); } catch {}
      }
    }
  }
  const note = (obj) => { logEvent(obj); writeStatus(obj.action ?? obj.note ?? "event", obj.session); };

  // ── context-window resolver for the push budget (autopilot-local; the
  // watchdog keeps its own copy — independent failure domains). Real limits come
  // from opencode's models.dev snapshot; kimi-k3 = 1,048,576 (the old 200k
  // default was a placeholder, not the model's limit). Optional operator caps at
  // ~/.local/share/asthenos/autopilot/context_caps.json ({"prov/model": tokens})
  // for deployments that degenerate before their nominal window.
  const MODELS_CACHE = `${process.env.HOME}/.cache/opencode/models.json`;
  const CTX_CAPS = `${DIR}/context_caps.json`;
  function ctxLimitFor(providerID, modelID) {
    try {
      const caps = readJson(CTX_CAPS, {});
      const keyed = caps[`${providerID}/${modelID}`];
      if (Number.isFinite(keyed) && keyed > 8192) return keyed;
      const d = readJson(MODELS_CACHE, {});
      const exact = d?.[providerID]?.models?.[modelID]?.limit?.context;
      if (Number.isFinite(exact) && exact > 8192) return exact;
      for (const prov of Object.values(d)) {
        const lim = prov?.models?.[modelID]?.limit?.context;
        if (Number.isFinite(lim) && lim > 8192) return lim;      // any-provider fallback
      }
    } catch {}
    return 131072;
  }

  // ── degenerate-reply nurse + context sentinel: MOVED to asthenos-watchdog.js (v3.9) ──
  // Armed-flag-free by design there. Nothing in this plugin probes replies anymore.
  // lastAssistantInfo stays: the message.updated assistant-final handler uses it
  // (returns parts as well — usedTool detection needs real tool-part types).
  async function lastAssistantInfo(sid) {
    try {
      const rows = await client.session.messages({ path: { id: sid }, query: { limit: 8 } }).catch(() => null);
      const list = rows?.data ?? rows ?? [];
      for (let i = list.length - 1; i >= 0; i--) {
        const info = list[i]?.info ?? list[i];
        if (info?.role !== "assistant") continue;
        const parts = list[i]?.parts ?? [];
        const text = parts.filter((q) => q?.type === "text").map((q) => q?.text ?? "").join("\n");
        return { info, parts, text };
      }
    } catch {}
    return null;
  }

  // Newest message of ANY role (2026-10-08, operator ask — "thinking" indicator):
  // a USER row sitting on top means a turn is queued or the model is generating
  // (opencode's assistant-row creation lags the request), which the completed-
  // timestamp probe below cannot see. Event-based quiet checks are inert on
  // hook-dead hosts; this reads the API truth at fire time.
  async function latestMessageInfo(sid) {
    try {
      const rows = await client.session.messages({ path: { id: sid }, query: { limit: 4 } }).catch(() => null);
      const list = rows?.data ?? rows ?? [];
      if (!list.length) return null;
      const m = list[list.length - 1];
      return m?.info ?? m ?? null;
    } catch {}
    return null;
  }

  // The real in-flight signal for long tool calls: a tool part whose state is
  // still "running" (crucible/bash/deep runs can take minutes). Without this
  // check the loop fired while the model was *watching* a shell command —
  // gated only by a completed assistant text, which doesn't exist until the
  // tool exits. This one is authoritative per the parts ledger (verified at
  // 17:38:14Z: bash row with status="running", start=..., no end).
  async function latestToolPart(sid) {
    try {
      const rows = await client.session.messages({ path: { id: sid }, query: { limit: 12 } }).catch(() => null);
      const list = rows?.data ?? rows ?? [];
      for (let i = list.length - 1; i >= 0; i--) {
        const parts = list[i]?.parts ?? [];
        for (let j = parts.length - 1; j >= 0; j--) {
          const p = parts[j];
          if (p?.type !== "tool") continue;
          return p;                                  // newest tool part on the last N message slices
        }
      }
    } catch {}
    return null;
  }
  function toolPartIsRunning(p) {
    const st = p?.state ?? {};
    if (String(st.status ?? "") === "running") return true;
    const t = st.time ?? {};
    return Boolean(t.start) && !t.end;               // opened but never closed = still running
  }

  // Live busy probe for the stale-row release gates (2026-10-20 audit). The
  // stale guards exist to recover turns that DIED without a completed stamp;
  // they must never release a turn the server still reports busy/retrying —
  // that is exactly how a queued provider prompt got a second prompt stacked
  // on top of it after ~2 minutes of silence. true = provably busy; false =
  // absent/unknown (the other gates still apply).
  async function sessionBusyNow(sid) {
    try {
      const res = await client.session.status?.();
      const data = res?.data ?? res;
      if (data && typeof data === "object" && !Array.isArray(data)) {
        const entry = data[sid];
        if (entry !== undefined) return String(entry?.type ?? entry) !== "idle";
      }
    } catch { /* status unknown */ }
    return false;
  }

  // When a long-running tool exits, the timing question moves from "is it busy"
  // to "has it been quiet long enough". This both anchors `_lastBusyAt` to the
  // true end time and respawns the push timer so the delay runs AFTER the tool
  // — which is what the operator asked for (monitor the process, not just watch
  // output).
  function resetTimersOnToolExit(sid, toolPart) {
    const st = state(sid);
    st._lastToolRun = null;
    st._lastBusyAt = Date.now();                     // keeps the busy-status guard from misfiring
    if (pending.has(sid)) { try { clearTimeout(pending.get(sid)); } catch {} pending.delete(sid); }
    const cfg = cfgFor(readConfigCached(), sid) ?? readConfigCached();
    const wait = Math.max((cfg?.delay_s ?? 45) * 1000, 15_000);
    const t = setTimeout(() => { push(sid); }, wait);
    t.unref?.(); pending.set(sid, t);
    const name = String(toolPart?.tool ?? "?");
    const durMs = (() => { const t0 = Number(toolPart?.state?.time?.start ?? 0); return t0 ? Date.now() - t0 : 0; })();
    note({ session: sid, action: "tool-exit", tool: name, durMs, in_s: Math.round(wait / 1000) });
  }

  // ── STRUCTURED PROTOCOL TOOLS (anti-spoofing layer 1) ──────────────────────
  // A DONE/BLOCKED as a TOOL CALL is structural — model prose cannot forge one
  // (text markers remain as fallback for older/weaker models, but the tools are
  // the authoritative channel; the push prompt instructs using them).
  // An attempted-resolution search = memory recall / reading docs or code /
  // fetching references / delegating a probe. Tools that DON'T count: pure
  // writes/edits/bash mutations (checking nothing), todo maintenance.
  const SEARCH_TOOLS = /memory_search|memory_read|memory_temporal|memory_chain|memory_inject|read|grep|glob|webfetch|websearch|task|skill/i;
  // Blocked-loop detection (operator ask 2026-10-09): a stuck model answers every
  // push with the SAME blocked/stuck/waiting reply — rephrased each time, so the
  // exact-hash no-progress breaker never accumulates and it never emits the
  // formal AUTOPILOT: BLOCKED marker. Fingerprint is a normalized content-word
  // multiset; similarity is Jaccard over the word sets.
  const BLOCKEDISH = /\b(blocked|stuck|waiting on|waiting for|cannot proceed|can't proceed|can not proceed|standing by|holding (?:off|until|for)|awaiting (?:your|operator|the)|need(?:s|ed)? (?:the )?operator|pause[d]? until|until (?:the )?operator|no way forward|dead.?ended)\b/i;
  const FP_STOP = new Set(["this","that","with","from","then","than","they","them","their","there","here","what","when","where","which","will","would","could","should","have","been","were","your","into","about","just","also","some","such","only","very","like","over","more","most","each","because","before","after","again","still","autopilot","operator","session","push","pushes","continue","queue","item","items"]);
  function fpFingerprint(txt) {
    const words = (String(txt ?? "").toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !FP_STOP.has(w));
    const uniq = [...new Set(words)].sort();
    return uniq.slice(0, 64).join(" ");
  }
  function fpSim(a, b) {
    if (!a || !b) return 0;
    const A = new Set(a.split(" ")), B = new Set(b.split(" "));
    let inter = 0; for (const w of A) if (B.has(w)) inter++;
    const uni = A.size + B.size - inter;
    return uni ? inter / uni : 0;
  }
  function recentlySearched(st, windowMs = 5 * 60 * 1000) {
    const now = Date.now();
    return (st._recentTools ?? []).some((r) => SEARCH_TOOLS.test(r.tool) && now - r.ts <= windowMs);
  }
  const VERB_OR_ARTIFACT = /\b(ran|run|passed|passing|verified|tested|built|compiled|confirmed|checked|attempted|restored|recovered)\b|\.\w{1,4}\b|tests?\b/i;
  const tools = {
    autopilot_done: tool({
      description:
        "AUTOPILOT PROTOCOL: call when the CURRENT queue item is verifiably complete. " +
        "evidence: what you ran/verified (commands, tests, files) — REQUIRED, min 20 chars with a verification verb or artifact.",
      args: {
        evidence: { type: "string", description: "what you ran and verified to complete the item" },
      },
      async execute(args, ctx) {
        const sid = ctx?.sessionID;
        const ev = String(args?.evidence ?? "").trim();
        if (!sid) return "no session context";
        const st = state(sid);
        const cfg = cfgFor(readConfigCached(), sid);
        if (ev.length < 20 || !VERB_OR_ARTIFACT.test(ev)) {
          st.rejectNote = "autopilot_done without real verification evidence";
          note({ session: sid, action: "protocol-reject", reason: st.rejectNote, via: "tool" });
          saveLoop(sid);
          return `REJECTED: evidence must name what you ran/verified (commands, tests, files).`;
        }
        if ((cfg?.done_mode ?? "rotate") === "rotate") {
          st.itemsDone = (st.itemsDone ?? 0) + 1;
          st.consecutive = 0; st.lastHash = ""; st.repeat = 0;
          try { appendFileSync(DONE_LOG, JSON.stringify({ ts: new Date().toISOString(), session: sid, evidence: ev.slice(0, 300), via: "tool" }) + "\n"); } catch {}
          if ((cfg?.max_items ?? 0) > 0 && st.itemsDone >= cfg.max_items) {
            const why = `max_items (${cfg.max_items}) reached`; standDown(sid, why); await wrapUp(sid, why);
            return why;
          }
          note({ session: sid, action: "item-done", itemsDone: st.itemsDone, evidence: ev.slice(0, 200), via: "tool" });
          saveLoop(sid);
          return `ITEM ${st.itemsDone} RECORDED DONE (verified). Now take the NEXT queue item per the rotation rules.`;
        }
        standDown(sid, `model-declared DONE via tool (${ev.slice(0, 220)})`);
        return "DONE recorded; autopilot standing down (done_mode=stop).";
      },
    }),
    autopilot_blocked: tool({
      description:
        "AUTOPILOT PROTOCOL: call when genuinely blocked on the operator; needs: the concrete input/decision you require.",
      args: { needs: { type: "string", description: "the concrete need from the operator" } },
      async execute(args, ctx) {
        const sid = ctx?.sessionID;
        const need = String(args?.needs ?? "").trim();
        if (!sid) return "no session context";
        const st = state(sid);
        if (need.length < 10) {
          st.rejectNote = "autopilot_blocked without a concrete need";
          note({ session: sid, action: "protocol-reject", reason: st.rejectNote, via: "tool" });
          saveLoop(sid);
          return "REJECTED: state the concrete need from the operator.";
        }
        // Search-before-blocked (operator ruling): the tool trail must show a
        // memory/docs/code search in the last 5 min before blocking is honored.
        if (!recentlySearched(st)) {
          st.rejectNote = "autopilot_blocked with no prior search — check memory_search + repo docs/code first";
          note({ session: sid, action: "protocol-reject", reason: st.rejectNote, via: "tool" });
          saveLoop(sid);
          return "REJECTED: search memory (memory_search) and project docs/code first — the answer may already exist; call autopilot_blocked again after you've actually looked.";
        }
        standDown(sid, `model-declared blocked via tool (verified search): ${need.slice(0, 300)}`);
        return `BLOCKED recorded (search verified): ${need.slice(0, 120)} — waiting on operator.`;
      },
    }),
  };
  const cancelPending = (sid) => { const t = pending.get(sid); if (t) { clearTimeout(t); pending.delete(sid); } };
  const persist = () => writeJsonAtomic(ROUTING_STATE, route);

  // ── model routing ──────────────────────────────────────────────────────
  function providerOk(pid) {
    const until = route.cooldownProviders[pid] ?? 0;
    return Date.now() > until;
  }
  function modelOk(mid) {
    return !route.excludeModels[mid];
  }
  function isSwarmProvider(pid) {
    return /^nvidia-[a-z0-9-]+$/.test(pid) && pid !== "nvidia"; // contributor keys
  }

  // Live model catalog → pattern expansion. We NEVER guess full model IDs:
  // ladder entries are substrings matched against provider model maps; if the
  // catalog is unreachable, only the Zen free floor (proven full IDs) is used.
  async function refreshCatalog() {
    if (catalog && Date.now() - catalogAt < 10 * 60 * 1000) return catalog;
    let providers = null;
    let connected = null;
    for (const fn of ["provider", "app"]) {
      try {
        const obj = client?.[fn];
        const res = fn === "provider" ? await obj?.list?.() : await obj?.providers?.();
        const data = res?.data ?? res;
        const all = data?.all ?? data;
        if (Array.isArray(all) && all.length) {
          providers = all;
          // connected = providerIDs that have auth configured. The models.dev
          // catalog lists EVERY provider (223!) — unauthenticated entries are
          // NOT candidates (2026-09-24 incident: routed a session onto
          // deepinfra/perplexity/sensenova without keys, error-spam loop).
          const raw = data?.connected ?? data?.connectedProviders;
          if (Array.isArray(raw)) connected = new Set(raw.map(String));
          break;
        }
      } catch { /* try next shape */ }
    }
    if (!providers) { catalog = catalog ?? []; return catalog; }
    // Eligibility whitelist: connected IDs ∪ config-declared providers ∪ "opencode" (zen floor).
    connectedProviders = new Set([
      ...(connected ?? []),
      ...providerPool.map(String),
      "opencode",
    ]);
    const out = [];
    for (const p of providers) {
      const pid = p?.id ?? p?.providerID;
      const models = p?.models ?? {};
      const mids = Array.isArray(models) ? models.map((m) => m?.id) : Object.keys(models);
      for (const mid of mids) {
        if (!mid || typeof mid !== "string") continue;
        const meta = Array.isArray(models) ? models.find((m) => m?.id === mid) : models[mid];
        const zeroCost = meta?.cost ? (meta.cost.input === 0 && meta.cost.output === 0) : null;
        const status = String(meta?.status ?? "active").toLowerCase();
        out.push({
          provider: String(pid), id: mid,
          name: String(meta?.name ?? mid),
          status, free: zeroCost === true || mid.endsWith("-free"),
        });
      }
    }
    catalog = out; catalogAt = Date.now();
    logEvent({ action: "catalog", providers: providers.length, models: out.length });
    return catalog;
  }

  function candidates(cfg, cat) {
    const ladders = loadLadders();
    const cls = ladders[cfg.task_class] ? cfg.task_class : "coding";
    const ladder = [...(ladders[cls] ?? []), ...(ladders.zen_free ?? [])];
    const out = [];
    const push = (pid, mid) => { if (!out.some((c) => c.id === `${pid}/${mid}`)) out.push({ provider: pid, model: mid, id: `${pid}/${mid}` }); };

    if (cat && cat.length) {
      // expand patterns against the live catalog (concrete IDs only), but ONLY
      // for providers that can authenticate (connected ∪ config-declared).
      for (const pat of ladder) {
        const hits = cat.filter((m) =>
          (m.id.toLowerCase().includes(pat) || m.name.toLowerCase().includes(pat)) && m.status !== "deprecated");
        for (const h of hits) {
          if (!providerOk(h.provider)) continue;
          if (connectedProviders && !connectedProviders.has(h.provider)) continue;
          if (isSwarmProvider(h.provider) && !cfg.swarm_routing) continue;
          if (h.provider === "opencode" && !h.free) continue; // never route onto paid Zen
          push(h.provider, h.id);
        }
      }
    }
    // Zen free floor: guaranteed-valid FULL ids only, even with no catalog —
    // never fire a bare pattern at the provider.
    for (const id of ZEN_PROVEN_IDS) {
      if (!providerOk("opencode")) break;
      push("opencode", id);
    }
    const list = out.filter((c) => modelOk(c.id));
    if (cfg.force_model && cfg.force_model.includes("/")) {
      const i = list.findIndex((c) => c.id === cfg.force_model);
      if (i > -1) { list.unshift(list.splice(i, 1)[0]); }
      else {
        // operator-owned string — honor verbatim even off-catalog
        const [pid, ...rest] = cfg.force_model.split("/");
        list.unshift({ provider: pid, model: rest.join("/"), id: cfg.force_model });
      }
    }
    return list;
  }
  // Error families worth a reroute push. Generic "error" and "server" are NOT
  // (2026-09-24: generic errors on unauthenticated catalog providers caused a
  // rapid walk-down through junk candidates — reroute must only react to the
  // classes that actually identify a broken provider/model).
  const REROUTABLE = new Set(["rate_limit", "auth", "model_gone"]);
  // "network" was removed 2026-10-20: a transient `TypeError: fetch failed`
  // (client->server transport, NOT a model fault) rerouted the session onto
  // the ladder head — which was the deprecated kimi-k3 — and PINNED it there
  // for every later push. Transport blips are the watchdog nurse's job; the
  // session must keep the operator-chosen model. Only a provider/model fault
  // (rate limit, auth, model gone) may reroute.

  function pickNext(cfg, cat, currentId) {
    const cs = candidates(cfg, cat);
    if (!cs.length) return null;
    if (!currentId) return cs[0];
    const i = cs.findIndex((c) => c.id === currentId);
    return cs[(i + 1 + cs.length) % cs.length] ?? cs[0];
  }
  function markProvider(pid, kind) {
    const ms = kind === "auth" ? COOLDOWN_AUTH_MS
      : kind === "network" ? COOLDOWN_NETWORK_MS
      : COOLDOWN_RATE_LIMIT_MS;
    route.cooldownProviders[pid] = Date.now() + ms;
    persist();
  }
  function excludeModel(id, why) {
    if (!route.excludeModels[id]) { route.excludeModels[id] = { at: Date.now(), why }; persist(); }
  }

  async function reroute(sid, kind, rawErr) {
    const st = state(sid);
    const cfg = readConfig();
    if (!cfg || !cfg.model_routing) return;
    if (!targetsSession(cfg, sid)) return;                    // push = prompt; respect targeting
    if (await isChildSession(sid)) return;
    const err = String(rawErr ?? "").slice(0, 300);

    // Spiral brake: >4 reroutes inside 60s → cool this session 15 min.
    const b = route.rerouteBurst[sid] ?? { n: 0, window: 0, until: 0 };
    if (Date.now() < (b.until ?? 0)) return;
    if (Date.now() - b.window > 60_000) { b.n = 0; b.window = Date.now(); }
    b.n += 1;
    route.rerouteBurst[sid] = b; persist();
    if (b.n > 4) {
      route.rerouteBurst[sid] = { ...b, until: Date.now() + 15 * 60_000 }; persist();
      logEvent({ session: sid, action: "reroute-cooled", reason: ">4 reroutes in 60s" });
      return;
    }

    // figure out what we were on: last switch, else parse from the error text
    const m = /([\w.-]+)\/([\w./-]+)/.exec(err);
    const erroredId = st.modelOverride ?? (route.switched[sid] || "");
    // Remember where we WANT to be: restore-to-preferred probes honor this on
    // later pushes once its provider cooldown lapses (model_gone stays excluded
    // permanently, so a removed model is never "restored" into).
    if (erroredId && !route.preferred[sid] && kind !== "model_gone") {
      route.preferred[sid] = erroredId; persist();
    }
    if (kind === "model_gone" && erroredId) excludeModel(erroredId, err);
    if ((kind === "rate_limit" || kind === "auth") && erroredId) {
      markProvider(erroredId.split("/")[0], kind);
    } else if (m && (kind === "rate_limit" || kind === "auth")) {
      markProvider(m[1], kind);
    } else if (m && kind === "model_gone") {
      excludeModel(`${m[1]}/${m[2]}`, err);
    }
    const cat = await refreshCatalog();
    const next = pickNext(cfg, cat, erroredId || null);
    if (!next) { logEvent({ session: sid, action: "reroute-exhausted", kind }); return; }
    st.modelOverride = next.id;
    route.switched[sid] = next.id; persist();
    logEvent({ session: sid, action: "reroute", kind, from: erroredId || "(session default)", to: next.id });
    try {
      await client.session.prompt({
        path: { id: sid },
        body: {
          model: { providerID: next.provider, modelID: next.model },
          parts: [{ type: "text", text:
            `${SENTINEL} Model routing: the previous model failed (${kind}). You are now on ` +
            `${next.id}. Re-attempt the last step. If this model also fails, report that plainly.` }],
        },
      });
    } catch (e) {
      excludeModel(next.id, `push failed: ${String(e).slice(0, 160)}`);
      logEvent({ session: sid, action: "reroute-push-error", to: next.id, reason: String(e).slice(0, 200) });
    }
  }

  // ── continuation loop ──────────────────────────────────────────────────
  async function isChildSession(sid) {
    const st = state(sid);
    if (st.parentID !== undefined) return st.parentID !== null;
    try {
      const res = await client.session.get({ path: { id: sid } });
      const info = res?.data ?? res;
      st.parentID = info?.parentID ?? null;
    } catch { st.parentID = null; }
    return st.parentID !== null;
  }

  async function hasWork(sid) {
    // A scope is authoritative for its session. Without this, the global
    // assignment makes EVERY session report "has work", including one whose own
    // scope is empty.
    const scoped = scopedAssignmentText(sid);
    if (scoped) return scoped.text.length > 0;
    if (assignmentText()) return true;
    return (await getPendingTodos(sid)).length > 0;
  }

  // ── operator window clock ─────────────────────────────────────────────────
  // The old header said `window 0.07h/12h`, and the model read the FIRST number
  // as time REMAINING ("the window is nearly out (~5 min)") when 0.07h was time
  // USED — it had ~11h55m left. Lead with the remaining figure, then give an
  // absolute wall clock so there is nothing to infer.
  const fmtClock = (ms) => {
    const d = new Date(ms);
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const sameDay = d.toDateString() === now.toDateString();
    return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  };
  const fmtDur = (h) => {
    const total = Math.max(0, Math.round(Number(h) * 60));
    const hh = Math.floor(total / 60);
    const mm = total % 60;
    return hh ? `${hh}h${String(mm).padStart(2, "0")}m` : `${mm}m`;
  };
  function windowClock(cfg) {
    const maxH = Number(cfg?.max_hours ?? 0);
    const startMs = Number(cfg?.armedAt ?? 0) * 1000;
    if (!maxH || !startMs) return null;
    const endMs = startMs + maxH * 3600000;
    const usedH = Math.max(0, (Date.now() - startMs) / 3600000);
    const leftH = Math.max(0, maxH - usedH);
    let tz = "local";
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "local"; } catch {}
    return {
      maxH, usedH, leftH, startMs, endMs, tz,
      left: fmtDur(leftH),
      used: fmtDur(usedH),
      start: fmtClock(startMs),
      end: fmtClock(endMs),
      // One canonical phrase: remaining first, then used, then the wall clock.
      text: `${fmtDur(leftH)} left of ${maxH}h (${fmtDur(usedH)} used; window ${fmtClock(startMs)} → ${fmtClock(endMs)} ${tz})`,
    };
  }

  function vitalChecks(sid, cfg) {
    const st = state(sid);
    const ageH = (Date.now() / 1000 - (cfg.armedAt ?? 0)) / 3600;
    if (ageH > cfg.max_hours) {
      const wc = windowClock(cfg);
      return `armed time-box exceeded — ${wc ? wc.used : ageH.toFixed(1) + "h"} used of ${cfg.max_hours}h` +
             `${wc ? ` (window ${wc.start} → ${wc.end} ${wc.tz})` : ""}`;
    }
    if (cfg.max_continues > 0 && st.consecutive >= cfg.max_continues) return `max consecutive pushes reached (${cfg.max_continues})`;
    if ((cfg.done_mode === "rotate") && (cfg.max_items ?? 0) > 0 && (st.itemsDone ?? 0) >= cfg.max_items) return `max_items (${cfg.max_items}) reached for this window`;
    if (st.repeat >= cfg.no_progress_repeat) return `no progress across ${cfg.no_progress_repeat} pushes`;
    if (st.stoodDown) return `previously stood down: ${st.standDownReason}`;
    return null;
  }
  function standDown(sid, reason) {
    const st = state(sid);
    st.stoodDown = true; st.standDownReason = reason;
    cancelPending(sid);
    saveLoop(sid);
    note({ session: sid, action: "standdown", reason });
  }

  // Courtesy close-out (from opencode-goal-plugin's wrap-up pattern):
  // before standing down on a limit/breaker, ask the model for a compact
  // handoff instead of going silent — the operator returns to a summary,
  // not a wall.
  async function wrapUp(sid, reason) {
    try {
      const cfgW = cfgFor(readConfig(), sid);
      if (!cfgW || !targetsSession(cfgW, sid)) return;   // wrap-ups never cross sessions
      const body = {
        parts: [{ type: "text", text:
          `${SENTINEL} Autopilot is standing down: ${reason}.\n` +
          `Close out cleanly in ≤5 lines: what you verified-done, what is unverified, the next ` +
          `concrete step. Then stop.` }],
      };
      const m = state(sid).modelOverride;
      if (m?.includes("/")) {
        const [pv, ...rest] = m.split("/");
        body.model = { providerID: pv, modelID: rest.join("/") };
      }
      await client.session.prompt({ path: { id: sid }, body });
      note({ session: sid, action: "wrap-up", reason });
    } catch { /* close-out is a courtesy */ }
  }

  async function getPendingTodos(sid) {
    try {
      const res = await client.session.todo({ path: { id: sid } });
      const a = res?.data ?? res;
      if (!Array.isArray(a)) return [];
      return a.filter((x) => ["pending", "in_progress"].includes(String(x?.status ?? "").toLowerCase()))
              .map((x) => String(x?.content ?? x?.title ?? x?.subject ?? "").slice(0, 140))
              .filter(Boolean);
    } catch { return []; }
  }

  async function push(sid, attempt = 0, isRetry = false) {
    pending.delete(sid);
    if (!owned()) { note({ session: sid, action: "push-dropped", reason: "dispatcher superseded", attempt }); return; }
    const stGuard = state(sid);
    if (stGuard._pushing) {                      // entry mutex — one live push per session
      note({ session: sid, action: "push-dropped", reason: "duplicate push in flight", attempt });
      return;
    }
    const cfg = cfgFor(readConfig(), sid);      // per-session overrides applied
    if (!cfg) return;
    if (!targetsSession(cfg, sid)) return;       // push-layer targeting fence (reviewer-session incident)
    stGuard._pushing = true;
    if (await isChildSession(sid)) { stGuard._pushing = false; return; }
    const st0 = state(sid);
    // Fire-time quiet check: activity since the timer was armed → model woke
    // (or operator typed). Reschedule a fresh window; don't fire into the turn.
    const needQuietMs = settleMsFor(cfg);
    // Hook-dead fallback: the desktop never delivers `event`, so lastEventAt
    // stays 0 there. _lastBusyAt is stamped by the direct tool.execute hooks
    // and the probe gates below — use the newer of the two so a just-finished
    // tool still restarts the quiet window on hosts without a bus.
    const lastAct = Math.max(Number(st0.lastEventAt ?? 0), Number(st0._lastBusyAt ?? 0));
    const bail = (obj) => {
      stGuard._pushing = false;
      if (!obj) return;
      // defer-suppression: the same reason logged every retry tick is noise the
      // operator reads as "still spamming when blocked". log the first of a
      // series, then every 10th — and always log when the reason changes.
      if (obj.action === "push-deferred" || obj.action === "push-dropped") {
        const key = `${obj.action}|${obj.reason ?? ""}`;
        if (stGuard._lastDeferNoteKey === key) {
          stGuard._deferNoteStreak = (stGuard._deferNoteStreak ?? 0) + 1;
          if (stGuard._deferNoteStreak % 10 !== 1) return;         // log the 1st, then every 10th
        } else {
          stGuard._lastDeferNoteKey = key;
          stGuard._deferNoteStreak = 1;
        }
        note(obj);
        return;
      }
      stGuard._deferNoteStreak = 0;
      stGuard._lastDeferNoteKey = null;
      note(obj);
    };
    if (attempt >= 40) {
      return bail({ session: sid, action: "push-dropped", reason: "session never went quiet" });
    }
    if (Date.now() - lastAct < needQuietMs) {
      const wait = lastAct + needQuietMs - Date.now();
      const t = setTimeout(() => { push(sid, attempt + 1); }, wait);
      t.unref?.(); pending.set(sid, t);
      return bail({ session: sid, action: "push-deferred", reason: "session active again", retryIn_s: Math.round(wait / 1000), attempt });
    }
    // Fresh-idle ordering gate: only fire if a genuine idle sighting came AFTER
    // the last busy evidence. This was a workaround for a host that never
    // delivered `session.idle`; now that execution.succeeded is mapped, a parsed
    // turn intent IS the conclusive proof that the turn ended, so the gate only
    // applies to cold starts (no intent seen yet). Leaving it armed made a late
    // `message.updated` re-block a finished turn forever — 22 minutes of silence
    // on 2026-11-17 (defer reason "busy-after-last-idle").
    if (!state(sid)._lastTurnIntent) {
      const lastBusy = Number(state(sid)._lastBusyAt ?? 0);
      const lastIdle = Number(state(sid)._lastIdleAt ?? 0);
      if (lastBusy > 0 && lastIdle <= lastBusy) {
        // 30 s, not the 2 s settle: the settle window is shorter than the gap
        // between streaming events, so a 2 s retry ping-ponged with the quiet
        // gate every two seconds for the whole turn (2026-11-17).
        const t = setTimeout(() => { push(sid, attempt + 1); }, Math.max(30_000, settleMsFor(cfg)));
        t.unref?.(); pending.set(sid, t);
        return bail({ session: sid, action: "push-deferred", reason: "busy-after-last-idle (cold-start gate)", attempt });
      }
    }
    // ── tool-run gate (bash/crucible/long probes) — senior operator ask: ──
    // "hook the process, don't just watch for output". The authoritative signal
    // is a tool part still marked running; if there's one open, do not arm a
    // 60s timer at all. We defend two ways: look for the newest tool part and
    // bail when it's running; only after the same tool disappears/finishes does
    // the next push evaluation begin counting from a fresh `delay_s` window.
    {
      const toolP = await latestToolPart(sid);
      if (toolP && toolPartIsRunning(toolP)) {
        const stG = state(sid);
        const name = String(toolP.tool ?? "?");
        if (stG._lastToolRun !== toolP.id) {
          stG._lastToolRun = toolP.id;
          note({ session: sid, action: "push-deferred", reason: `tool still running: ${name}`, attempt });
        }
        // quiet the loop while the process runs — check back in one tick, no
        // per-minute deferral spam: the delay is a guard cadence, not a push.
        const t = setTimeout(() => { push(sid, attempt + 1); }, Math.max(cfg.delay_s * 1000, 30_000));
        t.unref?.(); pending.set(sid, t);
        stGuard._pushing = false;
        return;
      }
      if (toolP && !toolPartIsRunning(toolP) && state(sid)._lastToolRun === toolP.id) {
        // the tool we were waiting on just completed — that exit is the real
        // starting gun. Reset the armed quiet window so the next push waits the
        // full delay from tool exit, not from before the tool began.
        // MUST return: this path used to fall through and fire an immediate
        // prompt too, producing TWO pushes per tool exit (the armed timer plus
        // the fall-through) — the "fires right as a tool finishes" aggression.
        resetTimersOnToolExit(sid, toolP);
        stGuard._pushing = false;
        return;
      }
    }

    // In-flight turn probe (2026-09-27): the authoritative busy signal is the
    // assistant message row — opencode creates it the moment generation starts
    // (reasoning bursts included; the operator's hypothesis that reasoning
    // streams open assistant rows early is exactly right) and only stamps
    // time.completed when the turn actually ENDS. No event stream, status map,
    // or timing guess can fake this: a missing completed timestamp = a live turn,
    // full stop. Probe BEFORE any idle inference runs.
    {
      const infl = await lastAssistantInfo(sid).catch(() => null);
      const inf = infl?.info;
      if (inf && inf.role === "assistant" && !(inf.time?.completed ?? inf.completed)) {
        // Stale-row guard (bang/hang cemetery): opencode never stamps `completed` on
        // rows cancelled by a degenerate/runaway turn, so an ancient dead row was
        // getting read as "in-flight" forever and each push deferred ~1/min.
        // Track `${created}:${updated}` — identical on TWO consecutive deferrals
        // means the row hasn't advanced and we may proceed (and later: stand down
        // with evidence instead of defer-spamming every minute).
        const created = Number(inf.time?.created ?? 0);
        const updated = Number(inf.time?.updated ?? 0);
        const stG = state(sid);
        const key = `${created}:${updated}`;
        stG._staleCount = (stG._inflightKey === key) ? (stG._staleCount ?? 0) + 1 : 1;
        stG._inflightKey = key;
        // Release only a turn that is BOTH long-dead (10 min, 3 sightings) AND
        // not reported busy by the server. 2 sightings / 60 s released slow
        // provider queues into a stacked second prompt (aggression, 2026-10-20).
        const staleRecoverable = stG._staleCount >= 3 && created && Date.now() - created > 10 * 60 * 1000
          && !(await sessionBusyNow(sid));
        if (!staleRecoverable) {
          const t = setTimeout(() => { push(sid, attempt + 1); }, cfg.delay_s * 1000);
          t.unref?.(); pending.set(sid, t);
          return bail({ session: sid, action: "push-deferred", reason: "assistant turn in-flight (no completed timestamp)", attempt });
        }
      }
    }
    // Thinking/queued guard (2026-10-08, operator ask — the "thinking" indicator):
    // the completed-timestamp probe above only sees live ASSISTANT rows. The hole:
    // when a prompt is on the provider queue or the model has just begun thinking,
    // the newest session message is a USER row (opencode creates the assistant row
    // a beat later). Pushing there STACKS a second prompt on the queue — the
    // "aggressiveness" the operator keeps hitting. Defer and re-arm. Release path:
    // SAME user row unchanged across 2 sightings AND > 120s old = the turn died
    // unanswered (abort/provider drop, seen with the bang class) — proceed rather
    // than deadlock the session on a stuck queued row.
    {
      const latest = await latestMessageInfo(sid).catch(() => null);
      if (latest && String(latest.role) !== "assistant") {
        const created = Number(latest.time?.created ?? 0);
        const stG = state(sid);
        const key = `${latest.id ?? "?"}:${created}`;
        stG._queuedCount = (stG._queuedKey === key) ? (stG._queuedCount ?? 0) + 1 : 1;
        stG._queuedKey = key;
        // Same discipline as the in-flight gate: a queued prompt can sit far
        // longer than 2 minutes behind a slow provider. Release only after
        // 10 min / 3 sightings AND with the server not reporting busy.
        const queuedRecoverable = stG._queuedCount >= 3 && created && Date.now() - created > 10 * 60 * 1000
          && !(await sessionBusyNow(sid));
        if (!queuedRecoverable) {
          const t = setTimeout(() => { push(sid, attempt + 1); }, cfg.delay_s * 1000);
          t.unref?.(); pending.set(sid, t);
          return bail({ session: sid, action: "push-deferred", reason: "thinking/queued (newest message is a user row — generation in progress or prompt queued)", attempt });
        }
      } else {
        const stG = state(sid);
        if (stG._queuedKey) { stG._queuedKey = null; stG._queuedCount = 0; }
      }
    }
    // Fire-time idle check against the live status map when available.
    // 2026-09-27 gap: "absent from the map" used to be treated as idle — but a
    // session in provider-RETRY BACKOFF (or a long token-silent generation)
    // vanishes from the map while still mid-turn, and a push landed INSIDE the
    // operator's in-flight turn (observed 00:53Z, f647). Now: any busy/retry
    // sighting is stamped on the session, and absence only idles the session
    // once it has been quiet SINCE THE LAST BUSY SIGHTING for a guard window.
    try {
      const res = await client.session.status?.();
      const data = res?.data ?? res;
      if (data && typeof data === "object" && !Array.isArray(data)) {
        const entry = data[sid];
        if (entry !== undefined && String(entry?.type ?? entry) !== "idle") {
          state(sid)._lastBusyAt = Date.now();
          const t = setTimeout(() => { push(sid, attempt + 1); }, cfg.delay_s * 1000);
          t.unref?.(); pending.set(sid, t);
          return bail({ session: sid, action: "push-deferred", reason: `status=${String(entry?.type ?? entry)}`, attempt });
        }
        if (entry !== undefined) state(sid)._lastIdleAt = Date.now();   // explicit idle = positive evidence
        if (entry === undefined && Date.now() - (state(sid)._lastBusyAt ?? 0) < 3 * 60 * 1000) {
          const t = setTimeout(() => { push(sid, attempt + 1); }, cfg.delay_s * 1000);
          t.unref?.(); pending.set(sid, t);
          return bail({ session: sid, action: "push-deferred", reason: "recently-busy/status-absent (retry-gap guard)", attempt });
        }
      }
    } catch { /* status unknown — proceed, the quiet check still guards */ }
    const reason = vitalChecks(sid, cfg);
    if (reason) { standDown(sid, reason); await wrapUp(sid, reason); stGuard._pushing = false; return; }
    // plan-agent hold (goal-plugin pattern): a restricted agent looks idle but
    // must never be driven into execution. 2026-09-26: NEVER trust the tracked
    // agent alone — background requests (compaction summarizer, nurse retries)
    // flap chat.params between plan/build and the tracked value goes STALE
    // planning-ward in the live process while opencode's own store says build
    // (observed: holds every 60s while the session sat in build). Refresh from
    // the server's session record at fire time; fall back to the tracked value.
    const stPre = state(sid);
    // Agent-source cascade (2026-09-26 hold-storm fix): the tracked value goes
    // stale/oscillates via background requests (summarizer, nurse retries flap
    // chat.params plan↔build; system reminders show the client's own mode
    // flapping too). Prefer sources that CANNOT flap:
    //   1. server session record (if it exposes .agent)
    //   2. the session's own LAST ASSISTANT MESSAGE's recorded agent/mode
    //      (a real completed turn — background flaps never write these)
    //   3. the chat.params-tracked value (last resort)
    let agentNow = stPre.agent, agentSrc = "tracked";
    try {
      const r0 = await client.session.get({ path: { id: sid } });
      const inf0 = r0?.data ?? r0;
      if (inf0?.agent) { agentNow = String(inf0.agent); agentSrc = "session"; }
    } catch { /* fall through to the message probe */ }
    if (agentSrc === "tracked") {
      const probeA = await lastAssistantInfo(sid).catch(() => null);
      const pa = probeA?.info?.agent ?? probeA?.info?.mode;
      if (pa) { agentNow = String(pa); agentSrc = "last-message"; }
    }
    if (stPre.agent !== agentNow) { stPre.agent = agentNow; saveLoop(sid); }
    const holdSet = (cfg.hold_agents ?? []).map((x) => String(x).toLowerCase());
    if (holdSet.includes(String(agentNow ?? "").toLowerCase())) {
      note({ session: sid, action: "hold", reason: `restricted agent: ${agentNow}`, src: agentSrc, tracked: stPre.agentTrx ?? stPre.agent });
      stGuard._pushing = false; return;
    }
    // Context budget: at the ceiling the loop must COMPACT, not die —
    // operator ask 2026-09-26: "instead of standing down pass /compact to the
    // session so it can continue when it reaches the flagged amount".
    // Semantics: cfg.max_context_tokens > 0 = explicit cap; 0 (the DEFAULT)
    // = auto: 90% of the session model's real window (ctxLimitFor over
    // opencode's models.dev snapshot; kimi-k3 = 1,048,576). The old hardcoded
    // 200k default wrongly masqueraded as the model limit.
    // st.tokensCtx restores blind (0) across restarts — a live probe of the
    // last assistant message heals it; the same probe supplies the model when
    // no route override is set (the probed message row carries provider/model).
    const curM = stGuard.modelOverride || route.switched[sid] || "";
    let ctxNow = Number(stPre.tokensCtx ?? 0);
    let probeC = null;
    if (ctxNow <= 0 || !curM.includes("/")) probeC = await lastAssistantInfo(sid).catch(() => null);
    if (probeC) {
      const t0 = probeC.info?.tokens ?? {};
      ctxNow = Math.max(ctxNow, Number(t0.input ?? 0) + Number(t0.cache?.read ?? 0) + Number(t0.output ?? 0));
      stPre.tokensCtx = ctxNow;
    }
    const bProv = curM.includes("/") ? curM.split("/")[0] : String(probeC?.info?.providerID ?? "");
    const bModel = curM.includes("/") ? curM.split("/").slice(1).join("/") : String(probeC?.info?.modelID ?? "");
    const ctxBudget = cfg.max_context_tokens > 0 ? cfg.max_context_tokens : Math.floor(ctxLimitFor(bProv, bModel) * 0.9);
    if (ctxNow >= ctxBudget) {
      // AUTO-COMPACT (default on; cfg.auto_compact=false disables): hand /compact
      // to the session and step back — compaction events drive the next idle, the
      // loop resumes on the shrunken context. 30-min cooldown guards compact-spam;
      // on cooldown or summarize failure the old wrap-up + stand-down path runs.
      const acCooldownMs = 30 * 60 * 1000;
      const lastAc = Number(stPre._autoCompactAt ?? 0);
      if (cfg.auto_compact !== false && Date.now() - lastAc > acCooldownMs) {
        stPre._autoCompactAt = Date.now(); saveLoop(sid);
        note({ session: sid, action: "auto-compact", tokens: ctxNow, budget: ctxBudget, model: `${bProv || "?"}/${bModel || "?"}` });
        try {
          await client.session.summarize({ path: { id: sid }, body: { auto: true } });
          note({ session: sid, action: "auto-compact-issued", tokens: ctxNow, budget: ctxBudget });
          stGuard._pushing = false; return;
        } catch (e) {
          note({ session: sid, action: "auto-compact-failed", reason: String(e).slice(0, 120) });
        }
      }
      const why = `context budget reached (${ctxNow} ≥ ${ctxBudget}; auto-compact ${cfg.auto_compact === false ? "disabled" : "cooldown/failed"})`;
      standDown(sid, why);
      if (ctxNow < ctxBudget * 1.25) await wrapUp(sid, why);
      stGuard._pushing = false; return;
    }
    const todos = await getPendingTodos(sid);
    const scopedNow = scopedAssignmentText(sid);
    const hasAssignment = scopedNow ? scopedNow.text.length > 0 : Boolean(assignmentText());
    if (!hasAssignment && todos.length === 0) {
      note({ session: sid, action: "skip", reason: "no assignment and no pending todos" });
      stGuard._pushing = false; return;
    }
    const st = stPre;
    st.consecutive += 1;
    st._promptInFlight = true;
    // ── stretch tracking (operator-absence epochs) + round ledger ──
    if (!st.inStretch) { st.inStretch = true; st.stretchStartAt = st.lastOperatorAt || (cfg.armedAt * 1000) || Date.now(); st.stretchRounds = 0; }
    st.stretchRounds = (st.stretchRounds ?? 0) + 1;
    try { appendFileSync(ROUNDS_LOG, JSON.stringify({
      ts: new Date().toISOString(), session: sid, round: st.stretchRounds,
      consecutive: st.consecutive, itemsDone: st.itemsDone ?? 0, supervision: cfg.supervision,
      model: (st.modelOverride || route.switched[sid] || "default"),
      lastTail: (st.lastTail ?? "").slice(-600),
    }) + "\n"); } catch {}
    saveLoop(sid);

    const cur = st.modelOverride || route.switched[sid] || "(session default)";
    const wc = windowClock(cfg);
    const timeText = wc ? wc.text : "unlimited";
    let text =
      `${SENTINEL} The operator has not responded since your last turn and autopilot is armed ` +
      `(${cfg.supervision ?? "supervised"} · push ${st.consecutive}/${cfg.max_continues || "∞"}, ` +
      `items ${st.itemsDone ?? 0}/${cfg.max_items || "∞"}, time ${timeText}, ` +
      `ctx ${ctxNow || st.tokensCtx || "?"}/${ctxBudget}${cfg.max_context_tokens > 0 ? "" : " (auto)"}).\n` +
      `FIRST reason briefly about whether there is independently executable work, then begin your ` +
      `reply with EXACTLY ONE protocol line:\n` +
      `  AUTOPILOT: CONTINUE                 — work exists you can do without the operator; do it now\n` +
      `  AUTOPILOT: BLOCKED — <concrete need>   — ONLY after you have actually searched memory (memory_search) ` +
      `and the repo docs/code for the answer; autopilot verifies the tool trail and rejects unsearched blocks.\n` +
      `  PREFER THE TOOLS autopilot_done / autopilot_blocked — they are the authoritative channel ` +
      `(prose markers are a fallback and get position+tooling checked). Current model: ${cur}.\n` +
      `  AUTOPILOT: DONE — <evidence>        — CURRENT item complete; cite what you ran/verified (bare DONE is rejected). ROTATION DEFAULT: DONE moves you to the NEXT task, not idle.\n` +
      `If CONTINUE: pick the next concrete step and execute it this turn — do not stop at a summary. ` +
      `If DONE: immediately choose the next open item from the queue (see below) and work it — the ` +
      `project is not finished until the queue is empty AND an audit sweep finds nothing. ` +
      `The queue is a PRIORITY ORDER, not an exclusive assignment: if another open item is a better ` +
      `next step (it unblocks several others, or the priority item is waiting on something), take it ` +
      `and say which item you took and why. ` +
      `Pure discussion without tool calls counts as no-progress. Current model: ${cur}.\n`;
    if (st.rejectNote) { text += `\nPROTOCOL REJECTED your last ${st.rejectNote}. Provide the missing substance this time.\n`; st.rejectNote = ""; }
    // OPERATOR-FIRST PRECEDENCE: the operator's latest in-session message
    // outranks assignment/queue/todos. Compaction can evict their message
    // mid-run; the loop must never talk over it.
    // ── carryover hygiene (2026-09-26): push text must track PROGRESS, not
    // rebroadcast frozen intent. Operator directives expire (2h) so an ancient
    // "recover lower.ub"-era instruction can't dominate a healed codebase for a
    // day; completed items are listed so finished work is never re-entered; the
    // queue head (a living file the model maintains) replaces the static
    // assignment as the focus signal.
    const opAge = st.lastOperatorAt ? Date.now() - st.lastOperatorAt : Infinity;
    if (st.lastOperatorText && opAge < 2 * 3600 * 1000) {
      text += `\nOPERATOR'S LATEST DIRECTIVE (highest precedence — attend FIRST; if it conflicts ` +
              `with the queue, re-queue the old item and take the directive):\n"${st.lastOperatorText}"\n`;
    } else if (st.lastOperatorText) {
      text += `\n(Operator's last message was ${(opAge / 3600000).toFixed(1)}h ago — historical context only, ` +
              `do not treat as a live instruction: "${st.lastOperatorText.slice(-200)}")\n`;
    }
    // completed-item ledger — the anti-redo signal
    try {
      const sinceIso = new Date(st.stretchStartAt || st.lastOperatorAt || 0).toISOString();
      const doneLines = readFileSync(DONE_LOG, "utf8").split("\n").filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e && e.session === sid && e.ts >= sinceIso)
        .slice(-6);
      if (doneLines.length) {
        text += `\nCOMPLETED THIS RUN (verified — DO NOT re-do or re-litigate these):\n` +
                doneLines.map((e, i) => `  ${i + 1}. ${String(e.evidence ?? "").slice(0, 140)}`).join("\n") + "\n";
      }
    } catch {}
    // Queue = the living focus (authoritative over the static assignment).
    // Show ONLY the live section: everything under a Landed/Done/Archive heading
    // and every crossed-off line is history, not instruction (2026-09-27:
    // landed lower.ub-era lines kept surfacing in pushes).
    try {
      const all = queueTextFor(sid).split("\n");
      const cutAt = all.findIndex((l) => /^#{1,3}\s*(landed|done|archiv|completed)/i.test(l));
      const live = (cutAt >= 0 ? all.slice(0, cutAt) : all).filter((l) => l.trim());
      const checkedOff = (l) => /^[-*]\s*\[[xX~]\]/i.test(l);
      // Section extractor: the queue is model-maintained now and carries its own
      // ACCEPTANCE / TARGET LIST blocks above the work items. The old "first
      // non-heading line" heuristic therefore returned an acceptance CRITERION
      // as CURRENT FOCUS (2026-11-17), so the push never named a real task.
      const section = (names) => {
        const i = live.findIndex((l) => new RegExp(`^#{1,4}\\s*(${names})\\b`, "i").test(l));
        if (i < 0) return [];
        const lvl = (live[i].match(/^#+/) || ["#"])[0].length;
        const out = [];
        for (let j = i + 1; j < live.length; j++) {
          const h = live[j].match(/^(#{1,6})\s/);
          if (h && h[1].length <= lvl) break;
          out.push(live[j]);
        }
        return out;
      };
      const openSection = section("open|queue|current|next");
      const accSection = section("acceptance|acceptance criteria");
      const tgtSection = section("target list|targets");
      const isBullet = (l) => /^\s*([-*]|\d+\.)\s+/.test(l);
      const openItem = openSection.find(isBullet)
                    ?? live.find((l) => /^[-*]\s*\[ \]/.test(l))
                    ?? live.find((l) => l.trim() && !l.trim().startsWith("#") && !checkedOff(l) && !/^[-*]\s*\[\//.test(l));
      const block = [];
      if (accSection.length) block.push("ACCEPTANCE (operator, authoritative):\n" + accSection.slice(0, 8).join("\n"));
      if (tgtSection.length) block.push("TARGET LIST (operator, authoritative):\n" + tgtSection.slice(0, 8).join("\n"));
      if (openSection.length) block.push("OPEN ITEMS:\n" + openSection.slice(0, 14).join("\n"));
      const liveHead = block.length
        ? block.join("\n\n")
        : live.filter((l) => !checkedOff(l)).slice(0, 8).join("\n");
      if (liveHead) text += `\nQUEUE (live section as written — completed items are removed, not displayed):\n${liveHead}\n`;
      if (openItem) text += `\nCURRENT FOCUS (PRIORITY, not exclusivity — prefer this next, but any open item is valid work; not older ambitions, not landed history):\n  ${openItem.trim().slice(0, 240)}\n`;
    } catch { /* no queue file yet */ }
    if (todos.length) text += `\nPending todos (top ${Math.min(3, todos.length)}):\n` + todos.slice(0, 3).map((x) => `- ${x}`).join("\n") + "\n";
    const scoped = scopedAssignmentText(sid);
    const a = scoped ? scoped.text : assignmentText();
    if (a) text += `\nAssignment (operator-written SCOPE${scoped ? ` — per-session at ${scoped.scope}` : ""} — may lag reality; the queue + CURRENT FOCUS above are authoritative for the next step):\n${a.slice(0, 2000)}`;
    if ((cfg.done_mode ?? "rotate") === "rotate") {
      text +=
        `\nWORK QUEUE (rotate mode — the DEFAULT): the queue lives at ` +
        `${scoped ? `${DIR}/scopes/${sid}.queue.md` : `${DIR}/queue.md`}. At each item boundary:\n` +
        `  1. Read the queue; if empty/stale, sweep IN THIS ORDER: ` +
        (scoped
          ? `this session's own roadmap/docs/TODO markers`
          : `memory_search for UBELoER roadmaps/FEATs/deferred plans, then docs/`) +
        `, then repo TODO/FIXME markers — and VALIDATE a marker is still live before adopting it. ` +
        `Append the highest-value item (blocks-others > crucible-relevant > operator-mentioned).\n` +
        `  2. Work exactly one item to verified completion (tests/crucible per the assignment), then mark DONE with evidence. ` +
        `HYGIENE COUNTS: closing stale memory (valid_to/supersede per assignment), correcting roadmap/status docs, ` +
        `and removing falsified markers you touched are part of the item's evidence, not extras.\n` +
        `  3. Cross the item off queue.md (edit the file), note the next item, continue.\n` +
        `  4. Truly idle only when queue empty AND sweep finds nothing AND docs/tests are current — then AUTOPILOT: DONE.\n`;
      const ae = Number(cfg.audit_every ?? 0);
      if (ae > 0 && st.consecutive % ae === 0 && st.consecutive > 0) {
        text += `\nAUDIT PUSH (every ${ae}): before new work, run the audit: test suite status, ` +
                `crucible parity if self-compiler sources moved (bootstrap/tests/crucible_cycle.sh), docs freshness vs code — ` +
                `PLUS a hygiene pass: list memory_supersession_candidates and confirm/dismiss each against real evidence, ` +
                `close stale nodes with valid_to, bring roadmap/status docs current with what the runs proved. ` +
                `Record findings as the current queue item.\n`;
        note({ session: sid, action: "audit-injected", every: ae, consecutive: st.consecutive });
      }
    }

    const body = { parts: [{ type: "text", text }] };
    if (cfg.model_routing) {
      const cat = await refreshCatalog();
      let c = null;
      if (st.modelOverride && st.modelOverride.includes("/")) {
        // keep the routed model while it's healthy
        const ok = modelOk(st.modelOverride) && providerOk(st.modelOverride.split("/")[0]);
        if (ok) {
          c = candidates(cfg, cat).find((x) => x.id === st.modelOverride)
              ?? { provider: st.modelOverride.split("/")[0], model: st.modelOverride.split("/").slice(1).join("/"), id: st.modelOverride };
        }
      } else if (cfg.force_model) {
        // NEVER steal the session's configured model on a routine push — only an
        // error (or an explicit force_model pin) may change the model.
        // (2026-09-24: first-push steering onto unauthenticated catalog providers.)
        c = candidates(cfg, cat)[0] ?? null;
      }
      if (c) { body.model = { providerID: c.provider, modelID: c.model }; st.modelOverride = c.id; route.switched[sid] = c.id; persist(); }
    }
    try {
      await client.session.prompt({ path: { id: sid }, body });
      st.pushFails = 0;
      st._lastBusyAt = Date.now();     // accepted prompt = a turn is starting (arms the busy gates)
      saveLoop(sid);
      note({ session: sid, action: "continue", consecutive: st.consecutive, model: body.model ? `${body.model.providerID}/${body.model.modelID}` : "default" });
    } catch (e) {
      const kind = classifyError(e);
      const transient = kind === "network" || kind === null || kind === "server";
      if (!transient) st.pushFails = (st.pushFails ?? 0) + 1;   // transient blips don't burn the streak
      saveLoop(sid);
      note({ session: sid, action: "push-error", kind: kind ?? "unknown", transient, reason: String(e).slice(0, 200), streak: st.pushFails });
      if (st.pushFails >= (cfg.max_push_failures ?? 3)) {
        const why = `${st.pushFails} consecutive push failures (last: ${kind ?? "?"})`;
        standDown(sid, why); await wrapUp(sid, why); return;
      }
      if (kind && REROUTABLE.has(kind)) await reroute(sid, kind, e);
    } finally {
      st._promptInFlight = false;
      stGuard._pushing = false;
      st._lastPushFiredAt = Date.now();
    }
  }

  // Fallback poller (cold-start): a session that went idle BEFORE this process
  // booted never emits a fresh session.idle — without this, a restart silently
  // neuters an armed loop until someone nudges it. Targeted mode only.
  function pickTargets(cfg) {
    if (!cfg || !cfg.session) return [];
    const t = Array.isArray(cfg.session) ? cfg.session : [cfg.session];
    return t.map(String).filter(Boolean);
  }
  // ── operator directive capture fallback (event-hook-independent) ───────────
  // The desktop's plugin hook bus has been observed dead since the morning
  // restart (probe at top of chat.message writes zero lines while traffic is
  // flowing through the same process). Read the newest user message directly
  // from the session store each poller tick — the data path pages operate on,
  // regardless of hook dispatch — so typed control words ("resume", "pause",
  // "reset the timer") and fresh directives reach the loop within one tick,
  // even when chat.message never fires.
  async function pollOperatorMessages(sid) {
    const res = await client.session.messages?.({ path: { id: sid }, query: { limit: 10 } }).catch(() => null);
    const list = res?.data ?? res;
    if (!Array.isArray(list)) return;
    const st = state(sid);
    for (let i = list.length - 1; i >= 0; i--) {
      const info = list[i]?.info ?? list[i];
      if (info?.role !== "user") continue;
      const parts = list[i]?.parts ?? [];
      const txt = parts.filter((p) => p?.type === "text").map((p) => p?.text ?? "").join("\n").trim();
      if (!txt) continue;
      const mid = String(info?.id ?? "");
      if (mid && mid === st._opSeenMid) continue;                 // nothing new
      const created = Number(info?.time?.created ?? info?.created ?? 0);
      if (created && created <= (st.lastOperatorAt ?? 0)) continue;  // older than last seen directive — skip
      if (SYNTHETIC_RE.test(txt)) continue;   // our own push / watchdog note / recovery note
      if (txt.includes("Continue if you have next steps")) continue;                     // synthetic continuation

      st._opSeenMid = mid;
      // model shouldn't see this marker text replayed from the prior corrupt run
      const low = txt.toLowerCase();
      if (low.length < 120 && (
            /^(pause|paused|stop|hold|halt|park|freeze|wait)\b/.test(low) ||
            /\b(stop|pause|hold|halt)\s+(the\s+)?autopilot\b/.test(low) ||
            /\bstand\s*down\b/.test(low) ||
            /do(n['’]?t| not)\s+(continue|proceed|push)/.test(low) ||
            /\bwait\s+for\s+(the\s+)?restart\b/.test(low))) {
        try { if (!existsSync(FLAG_PAUSED)) writeFileSync(FLAG_PAUSED, new Date().toISOString() + "\n"); } catch {}
        cancelPending(sid);
        st.lastOperatorText = "";
        if (!st.stoodDown) { standDown(sid, "operator pause command — 'paused' flag set (poller path; hook bus dead)"); }
        else note({ session: sid, action: "paused", reason: "pause text seen via poller (hooks dead)" });
        saveLoop(sid);
        return;
      }
      if (low.length < 80 && /^(resume|unpause|carry on|restart autopilot)\b/.test(low)) {
        try { if (existsSync(FLAG_PAUSED)) unlinkSync(FLAG_PAUSED); } catch {}
        if (!existsSync(FLAG_PAUSED)) note({ session: sid, action: "unpaused", reason: "resume command — paused flag cleared (poller path)" });
        st.lastOperatorText = "";
        if (st.stoodDown) {
          note({ session: sid, action: "rearm", reason: "operator message text via poller (hooks dead)" });
          st.stoodDown = false; st.standDownReason = "";
        }
        saveLoop(sid);
        return;
      }
      // reached via route (watched): if the operator typed plainly, an in-flight
      // resume resets the breakers exactly like the chat.message arm; stamp the
      // directive so the next push sees it.
      cancelPending(sid);
      const prevOp = st.lastOperatorAt || 0;
      // Stamp the MESSAGE time, not the processing time. Re-reading an old
      // message in the poller otherwise makes the operator look present NOW,
      // which pinned the presence gate on forever (2026-11-17: "operator active
      // 0s ago" about a message 46 minutes old).
      st.lastOperatorAt = Number(created) || Date.now();
      st.lastOperatorText = txt.slice(-1200);
      st.inStretch = false; st.stretchRounds = 0; st.consecutive = 0; st.repeat = 0; st.pushFails = 0; st.noTools = 0; st.rejectNote = "";
      if (st.stoodDown) {
        note({ session: sid, action: "rearm", reason: "operator message (poller fallback — hooks dead)" });
        st.stoodDown = false; st.standDownReason = "";
      }
      saveLoop(sid);
      return;
    }
  }

  // Timer-path final processing (2026-10-20 audit): the desktop never delivers
  // `event` or `chat.message`, so handleAssistantFinal — DONE/BLOCKED rotation,
  // talk-only / no-progress / blocked-loop breakers — never ran there at all.
  // An armed loop therefore pushed forever without ever rotating an item (the
  // f647 "consecutive 91" stretch). The poller now scans completed assistant
  // rows itself. The FIRST scan per process adopts the newest final without
  // replaying older history (stale markers must not rotate items on boot).
  async function scanFinals(sid) {
    let rows = null;
    try {
      const res = await client.session.messages({ path: { id: sid }, query: { limit: 8 } }).catch(() => null);
      rows = res?.data ?? res;
    } catch { return; }
    if (!Array.isArray(rows) || !rows.length) return;
    const finals = [];
    for (const m of rows) {
      const info = m?.info ?? m;
      if (info?.role !== "assistant") continue;
      if (!(info?.time?.completed ?? info?.finish)) continue;
      finals.push({ info, parts: m?.parts ?? [] });
    }
    if (!finals.length) return;
    const st = state(sid);
    const newest = finals[finals.length - 1];
    if (!st._finalsAdopted) {
      st._finalsAdopted = true;
      if (newest.info?.id) st._finalMid = newest.info.id;
      st._finalAt = Number(newest.info?.time?.created ?? 0);
      saveLoop(sid);
      return;
    }
    for (const f of finals) {
      if (st.stoodDown) break;
      if (f.info?.id && st._finalMid === f.info.id) continue;
      // WATERMARK: process only finals CREATED after the last one handled.
      // `_finalMid` can only name ONE id, so it dedupes the newest final and
      // leaves every older final in the window eligible on each scan — the same
      // talk-only/repeat verdicts were replayed every 15 s and tripped the
      // breakers seconds after a legitimate push (observed 2026-11-17 12:47).
      const at = Number(f.info?.time?.created ?? 0);
      if (st._finalAt && at && at <= st._finalAt) continue;
      if (at) st._finalAt = at;
      const txt = f.parts.filter((p) => p?.type === "text").map((p) => p?.text ?? "").join("\n");
      await handleAssistantFinal(sid, f.info, f.parts, txt, "scan");
    }
  }

  const poller = setInterval(async () => {
    try {
      if (!owned()) return;                       // superseded instance: no arming, no logs
      const cfg = readConfigCached();
      for (const sidPrefix of pickTargets(cfg)) { // multi-target capable
      let id = sidPrefix;
      try {
        const cachedId = state(id)._resolvedId;          // cached: skip session.list storm
        if (cachedId) { id = cachedId; }                 // (v3.9 fix: was `st._resolvedId` before
        else if (sidPrefix.length < 28) {              //  st's declaration → ReferenceError every
          const res = await client.session.list?.();     //  tick, silently swallowed by catch)
          const arr = res?.data ?? res;
          if (Array.isArray(arr)) {
            const hit = arr.find((s) => String(s?.id ?? "").startsWith(sidPrefix));
            if (hit?.id) { id = hit.id; state(id)._resolvedId = id; }
          }
        }
      } catch { /* keep prefix as id */ }
      const st = state(id);
      // LOUD-SINK probe (2026-10-11): ticks were reaching pollOperatorMessages
      // (state persisted) but produced ZERO skip/armed/push logs for days —
      // some gate below was silently `continue`-ing every tick with no trace.
      // Log the gate bitmap ONCE per session per process so the blocker is
      // namable, then it self-silences (st._tickSeen).
      if (!st._tickSeen) {
        st._tickSeen = true;
        note({ session: id, action: "tick-reached", stoodDown: !!st.stoodDown, pending: pending.has(id),
               promptInFlight: !!st._promptInFlight, pushing: !!st._pushing,
               lastPushAgoMs: st._lastPushFiredAt ? Date.now() - st._lastPushFiredAt : null });
      }
      // Operator directives come from the poller path too — chat.message is
      // silently undelivered for this process, so without this the loop never
      // learns pause/resume/fresh-directive input at all.
      try { await pollOperatorMessages(id); } catch { /* never stall the poller */ }
      // Timer-path final scan (hook-dead desktop): rotation + breakers.
      try { if (!st.stoodDown) await scanFinals(id); } catch { /* never stall the poller */ }
      if (st.stoodDown || pending.has(id) || st._promptInFlight || st._pushing) continue;
      const recentMs = Math.max(2 * (cfg.tick_s ?? 15) * 1000, (cfgFor(cfg, id).delay_s ?? 45) * 1000);
      if (st._lastPushFiredAt && Date.now() - st._lastPushFiredAt < recentMs) continue;
      // NOTE: the vital-check gate used to live HERE as a bare
      //   if (vitalChecks(id, cfgFor(cfg, id))) continue;
      // — it DISCARDED the reason string, so when the armed time-box
      // (cfg.armedAt = enabled-file mtime + max_hours 24h supervised) expired
      // on 2026-10-09 ~20:33Z the loop starved every tick in TOTAL SILENCE
      // (no poller-skip, no standdown, no wrap-up — looked "dead but alive").
      // The gate now lives AFTER the quiet check below, where it can stand
      // down loudly the same way the push() path does (line ~989).
      // SDK truth (v2 client.gen): session.status() takes NO id param — it returns a
      // MAP of sessionID -> status for sessions the server is currently tracking.
      // A stale-idle session is ABSENT from the map (server isn't running anything
      // for it) — absence means idle, not error.
      let idle = false, why = "";
      try {
        const res = await client.session.status?.();
        const data = res?.data ?? res;
        if (data && typeof data === "object" && !Array.isArray(data)) {
          const entry = data[id];
          if (entry === undefined) {
            // absent ≠ idle: only adopt if never observed busy in this process,
            // or the last busy sighting is stale (10 min) — a mid-turn stall or
            // retry backoff must NOT be adopted as "idle" (2026-09-27 misfire).
            const lb = Number(state(id)._lastBusyAt ?? 0);
            idle = lb === 0 || Date.now() - lb > 10 * 60 * 1000;
            if (!idle) why = "absent-but-recently-busy"; else why = "absent-from-status-map";
            if (idle) state(id)._lastIdleAt = Date.now();
          }
          else {
            idle = String(entry?.type ?? entry) === "idle";
            if (!idle) { st._lastBusyAt = Date.now(); why = `status=${String(entry?.type ?? entry)}`; }
            // Explicit idle is positive ordering evidence. Without this stamp
            // (event hook dead on desktop) the push() ordering gate saw
            // lastBusy > lastIdle forever and deferred every armed push.
            else { st._lastIdleAt = Date.now(); }
          }
        } else { why = "status-shape-unknown"; }
      } catch (e) { why = `status-error: ${String(e).slice(0, 120)}`; }
      // skip-log dedup: same reason logs once, re-logs on change (not every 15s)
      if (!idle || !(await hasWork(id))) {
        if (!why) why = idle ? "no work" : "not idle";
        if (st._skipWhy !== why) {
          st._skipWhy = why;
          note({ session: id, action: "poller-skip", reason: why });
        }
        continue;
      }
      st._skipWhy = "";
      // Loud vital-gate (loud-sink fix 2026-10-11): the time-box / max-pushes /
      // no-progress limits stand the loop down via wrapUp+standDown the FIRST
      // time a quiet session trips them, instead of silently `continue`-ing
      // forever. stoodDown then short-circuits above, so this fires once.
      const vitalWhy = vitalChecks(id, cfgFor(cfg, id));
      if (vitalWhy) {
        if (!st.stoodDown) {
          note({ session: id, action: "vital-gate", reason: vitalWhy });
          standDown(id, vitalWhy);
          await wrapUp(id, vitalWhy);
        }
        continue;
      }
      const armedNow = await onIdle(id);           // intent/operator gated
      if (armedNow) note({ session: id, action: "poller-armed", reason: "idle detected by poller" });
      }                                            // end for pickTargets
    } catch (e) {
      // LOUD-SINK (2026-10-11): this catch used to be bare /* fail open */ — a
      // per-tick throw here produced TOTAL silence (no poller-skip/armed.push
      // logs at all) while pollOperatorMessages still persisted state, which
      // looked exactly like "autopilot dead yet alive". Log one line per tick.
      note({ action: "tick-error", reason: String(e?.stack ?? e).slice(0, 300) });
    }
  }, DEFAULTS.tick_s * 1000);
  poller.unref?.();

  // Trigger policy. "turn-end" (default) fires on the conclusive end of a turn
  // — execution.succeeded -> session.idle — after a short settle only. "timer"
  // keeps the old behaviour (delay_s of quiet). The clock-based window was
  // fighting the host: an idle event that never arrives meant a 120 s wait that
  // the ordering gate then refused anyway (22 min of silence, 2026-11-17).
  function settleMsFor(cfg) {
    if ((cfg?.trigger ?? "turn-end") === "timer") return Math.max(0, Number(cfg?.delay_s ?? 0)) * 1000;
    const s = Number(cfg?.settle_s ?? 3);
    return Math.max(500, (Number.isFinite(s) ? s : 3) * 1000);
  }

  // Read the newest TERMINAL assistant text and classify its protocol line.
  // "continue" | "blocked" | "done" | "none", or null when no terminal final
  // exists yet. The idle gate calls this instead of trusting the cached intent,
  // because execution.succeeded can arrive before the terminal step.ended.
  async function readTurnIntent(sid) {
    try {
      const probe = await lastAssistantInfo(sid);
      if (!probe?.info) return null;
      const fin = String(probe.info.finish ?? "");
      if (fin && fin !== "stop" && fin !== "length" && fin !== "content-filter" &&
          fin !== "error" && fin !== "unknown") return null;
      const t = String(probe.text ?? "");
      if (protocolMarker(t, "BLOCKED") !== null) return "blocked";
      if (protocolMarker(t, "DONE") !== null) return "done";
      if (protocolMarker(t, "CONTINUE") !== null) return "continue";
      return "none";
    } catch { return null; }
  }

  async function onIdle(sid) {
    if (!sid) return false;
    const cfg = readConfig();
    if (!cfg || state(sid).stoodDown) return false;
    // Per-session targeting: only listed sessions are driven — others stay manual.
    if (!targetsSession(cfg, sid)) return false;
    if (pending.has(sid) || state(sid)._pushing) return false;
    const dcfg = cfgFor(cfg, sid);
    const st = state(sid);

    // ── OPERATOR PRESENCE: pause while they are driving, resume when they go quiet
    // The operator typing must PAUSE autopilot, not stop it. A conversational
    // reply carries no AUTOPILOT marker, and treating that as "hold forever" left
    // the loop in limbo for 38 minutes (2026-11-17). So: suppress pushes while
    // the operator has spoken within operator_quiet_s, then re-adopt the loop.
    const quietS = Math.max(0, Number(dcfg.operator_quiet_s ?? 300));
    const opIdleS = st.lastOperatorAt ? (Date.now() - st.lastOperatorAt) / 1000 : Infinity;
    if (opIdleS < quietS) {
      if (st._holdLogged !== "operator") {
        st._holdLogged = "operator";
        note({
          session: sid, action: "hold-operator-present",
          reason: `operator active ${Math.round(opIdleS)}s ago (< ${quietS}s) — autopilot paused`,
        });
      }
      return false;
    }
    if (st._holdLogged === "operator") {
      st._holdLogged = "";
      note({ session: sid, action: "operator-quiet", reason: `operator silent ${Math.round(opIdleS)}s — resuming` });
    }

    // ── intent-gated, not clock-gated ────────────────────────────────────────
    // The model states its own turn outcome (AUTOPILOT: CONTINUE / BLOCKED /
    // DONE). That statement — not elapsed time — decides whether a push follows.
    //   continue -> push (next concrete step)
    //   done     -> rotation already advanced the item above; push for the next
    //   blocked  -> never push; it is waiting on the operator
    //   none     -> markerless turn; with the operator silent, resume (below)
    // No intent at all means no completed turn has been seen since start/reload
    // (cold start): allow exactly one adoption push so a restart can re-enter.
    let intent = st._lastTurnIntent;
    // Re-read the closing text now; the cached intent can be one turn stale.
    try {
      const fresh = await readTurnIntent(sid);
      if (fresh) { intent = fresh; st._lastTurnIntent = fresh; }
    } catch { /* fall back to the cached value */ }
    if (intent === "blocked") {
      return false;
    }
    if (intent === "none") {
      // Operator is silent (presence gate passed) — a markerless turn is not a
      // reason to stall; resume and let the push itself ask for the marker.
      note({ session: sid, action: "rearm-quiet", reason: `no protocol line, operator silent ${Math.round(opIdleS)}s — resuming` });
      intent = "continue";
      st._lastTurnIntent = "continue";
    }
    if (!intent && st._coldPushed) {
      return false; // already adopted once this process; nothing new to respond to
    }
    if (!intent) st._coldPushed = true;
    // Settle counts from the last observed activity on the session (model
    // streaming, tools), not from the idle event timestamp — a turn that started
    // right after the operator's message emits early idle blips; the count must
    // restart from where the model actually stopped.
    const lastAct = Math.max(Number(st.lastEventAt ?? 0), Number(st._lastBusyAt ?? 0));
    const settle = settleMsFor(dcfg);
    const waitMs = Math.max(settle, (lastAct + settle) - Date.now());
    const t = setTimeout(() => { push(sid); }, waitMs);
    t.unref?.();
    pending.set(sid, t);
    note({
      session: sid, action: "idle-armed",
      trigger: dcfg.trigger ?? "turn-end",
      intent: intent ?? "cold-start",
      settle_s: Math.round(settle / 1000),
      in_s: Math.round(waitMs / 1000),
    });
    return true;
  }

  const hashText = (parts) => {
    try {
      const txt = (parts ?? []).filter((p) => p?.type === "text").map((p) => p.text).join("\n");
      return txt ? createHash("sha1").update(txt.slice(-800)).digest("hex") : "";
    } catch { return ""; }
  };

  // Always-on account protection: the operator's own nvidia key is a ~40 RPM
  // free-tier account shared by EVERY session/agent in the process (title,
  // summary, build, swarm all compete). 27 429s in 4 days (log dive
  // 2026-09-24) were mostly self-contention. Not gated by the armed flag:
  // pacing is account-safety, not autonomy. Knob: "pace_primary_rpm" in the
  // flag file (0 disables), default 30 RPM = held headroom under the ceiling.
  let lastPrimaryReqAt = 0;
  async function pacePrimary(cfg) {
    const rpm = Number(cfg?.pace_primary_rpm ?? 30);
    if (!rpm || rpm <= 0) return;
    const minInterval = Math.max(60000 / Math.min(rpm, 38), 500);
    const wait = lastPrimaryReqAt + minInterval - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastPrimaryReqAt = Date.now();
  }

  // Assistant-final processing (telemetry + protocol markers + breakers), v3.9.
  // Driven from the message.updated event: in opencode 1.18.32 the chat.message
  // assistant arm arrives without parts/tokens — loop_state showed tokensCtx=0,
  // lastTail="", noTools=0 everywhere, i.e. the context-budget, talk-only and
  // no-progress breakers NEVER populated. Also callable from chat.message for
  // hosts that do deliver assistant parts inline; deduped per message id both ways.
  async function handleAssistantFinal(sid, info, parts, txt, src = "") {
    const st = state(sid);
    if (info?.id && st._finalMid === info.id) return;    // other hook already processed this message
    if (info?.id) st._finalMid = info.id;
    // Already stood down. Its wrap-up push ASKS for a closing summary, so a
    // text-only reply is expected — it must not feed the breakers or re-parse
    // protocol markers, or the loop can never rest cleanly.
    if (st.stoodDown) return;
    // V2: one turn = MANY assistant messages (steps). Only the TERMINAL step
    // speaks for the turn; intermediate "tool-calls" steps must not be counted.
    // Counting every step made a single closing summary read as "talk-only ×4"
    // (2026-11-17 12:48) and stood the loop down 30 s after a valid push.
    const fin = String(info?.finish ?? "");
    // A MISSING finish is not a terminal turn: the chat.message arm can hand us a
    // partial assistant snapshot mid-turn (no finish, no id). Treating that as
    // terminal produced spurious turn-intents 9 s into a live turn. V2's
    // step.ended always carries an explicit finish, so require one.
    const terminal =
      fin === "stop" || fin === "length" || fin === "content-filter" ||
      fin === "error" || fin === "unknown";
    if (!terminal) return;
    // Turn-level tool usage: any real tool recorded since the previous terminal
    // step. A turn that called tools then wrote a closing paragraph is NOT a
    // talk-only turn, even though its last message has no tool parts.
    // Compare like with like: both sides are PROCESSING wall-clock times. Using
    // the message's `created` here (only available on some paths) made the
    // window exclude the very tools that had just run, so real tool turns were
    // counted as "talk-only" (2026-11-17, three false counts in six seconds).
    const since = Number(st._lastTerminalAt ?? 0);
    const usedTool = (st._recentTools ?? []).some((r) => Number(r?.ts ?? 0) > since);
    st._lastTerminalAt = Date.now();
    st.noTools = usedTool ? 0 : (st.noTools ?? 0) + 1;
    const tk = info?.tokens;
    if (tk && typeof tk === "object") {
      st.tokensCtx = Number(tk.input ?? 0) + Number(tk.cache?.read ?? 0);
    }
    const cfg = cfgFor(readConfigCached(), sid);
    if (txt) st.lastTail = String(txt).slice(-600);

          // ── protocol markers (reasoned by the model) ──
          // Anti-spoof layer 2: markers must be TERMINAL positions (first two or
          // last two non-empty lines) — protocol claims live at the boundary of a
          // turn, not mid-prose where recap text mentions them.
          const _proto = (kind) => protocolMarker(txt, kind);
          const _bNeed = _proto("BLOCKED");
          const mB = _bNeed === null ? null : [null, _bNeed];
          const _dEv = _proto("DONE");
          const mD = _dEv === null ? null : [null, _dEv];
          // THE DECISION the model already made at turn end. Autopilot's push is
          // a response to this, never a timer: CONTINUE -> push immediately,
          // BLOCKED/DONE -> handled below, no marker -> hold for the operator.
          const _cAny = _proto("CONTINUE");
          st._lastTurnIntent = mB ? "blocked" : mD ? "done" : _cAny !== null ? "continue" : "none";
          st._intentAt = Date.now();
          logEvent({ action: "turn-intent", intent: st._lastTurnIntent, sid: String(sid).slice(-8), src, mid: String(info?.id ?? "").slice(-10), finish: String(info?.finish ?? ""), noTools: st.noTools, usedTool });
          if (mB) {
            const need = (mB[1] ?? "").trim();
            if (need.length < 10) {
              st.rejectNote = "BLOCKED without a concrete need";
              note({ session: sid, action: "protocol-reject", reason: st.rejectNote });
            } else if (!recentlySearched(st)) {
              // same search-before-blocked rule on the text channel
              st.rejectNote = "BLOCKED with no prior search — check memory_search + repo docs/code first";
              note({ session: sid, action: "protocol-reject", reason: st.rejectNote });
            } else {
              standDown(sid, `model-declared blocked (verified search): ${need.slice(0, 300)}`);
            }
            saveLoop(sid); return;
          }
          if (mD) {
            const ev = (mD[1] ?? "").trim();
            // anti-spoof layer 3: text-channel DONE on a turn with NO tool calls
            // is unverifiable by construction → reject outright.
            if (!usedTool) {
              st.rejectNote = "DONE text on a turn with zero tool activity (use autopilot_done)";
              note({ session: sid, action: "protocol-reject", reason: st.rejectNote });
              saveLoop(sid); return;
            }
            const verbo = VERB_OR_ARTIFACT.test(ev);
            if (ev.length < 20 || !verbo) {
              st.rejectNote = "DONE without evidence of completion";
              note({ session: sid, action: "protocol-reject", reason: st.rejectNote });
            } else if ((cfg?.done_mode ?? "rotate") === "rotate") {
              // ROTATION (default): DONE completes THE ITEM — ledger it and keep
              // rolling. The next push tells the model to take the next task.
              st.itemsDone = (st.itemsDone ?? 0) + 1;
              st.consecutive = 0;                       // fresh runway for the next item
              st.lastHash = ""; st.repeat = 0;
              try { appendFileSync(DONE_LOG, JSON.stringify({ ts: new Date().toISOString(), session: sid, evidence: ev.slice(0, 300) }) + "\n"); } catch {}
              const why = `item done (${st.itemsDone}/${cfg?.max_items ?? 10}): ${ev.slice(0, 180)}`;
              if ((cfg?.max_items ?? 0) > 0 && (st.itemsDone ?? 0) >= cfg.max_items) {
                await wrapUp(sid, `max_items reached — ${why}`); standDown(sid, why);
              } else {
                note({ session: sid, action: "item-done", itemsDone: st.itemsDone, evidence: ev.slice(0, 200) });
              }
            } else {
              standDown(sid, `model-declared DONE (${ev.slice(0, 220)})`);
            }
            saveLoop(sid); return;
          }
          // ── blocked-loop breaker (operator ask 2026-10-09) ──
          // "same message as blocked, several times" → auto-stand-down + pause
          // until the operator interacts. Semantic, not exact-hash: two
          // consecutive finals that (a) read blocked/stuck/waiting and (b) share
          // ≥50% of their content-word fingerprint, with no mutating tool call in
          // the latest turn (a model that keeps EDITING is working the block, not
          // parked on it). Threshold default 2 (knob: blocked_loop_repeat).
          {
            const mutating = (parts ?? []).some((x) => x?.type === "tool" && /edit|write|bash|task/i.test(String(x?.tool ?? "")));
            const blockedish = BLOCKEDISH.test(String(txt ?? "")) && !mutating;
            const fpNow = fpFingerprint(txt);
            if (blockedish) {
              const similar = st._blockedFp && fpSim(fpNow, st._blockedFp) >= 0.5;
              st.blockedRuns = similar ? (st.blockedRuns ?? 0) + 1 : 1;
              st._blockedFp = fpNow;
              const need = cfg?.blocked_loop_repeat ?? 2;
              if (st.blockedRuns >= need) {
                const why = `blocked-loop: same blocked-flavored reply ×${st.blockedRuns} pushes — auto-paused until the operator interacts`;
                standDown(sid, why); await wrapUp(sid, why);
                saveLoop(sid); return;
              }
              if (st.blockedRuns === 1) note({ session: sid, action: "blocked-loop-watch", reason: "blocked-flavored no-mutation final; standing down if the next push repeats it" });
            } else if (st.blockedRuns || st._blockedFp) {
              st.blockedRuns = 0; st._blockedFp = "";
              note({ session: sid, action: "blocked-loop-cleared" });
            }
          }
          // talk-only breaker (armed only)
          if (cfg && (st.noTools ?? 0) >= (cfg.no_toolcall_repeat ?? 2)) {
            const why = `talk-only turns ×${st.noTools} (no tool calls)`;
            standDown(sid, why); await wrapUp(sid, why);
            saveLoop(sid); return;
          }
          // no-progress hash
          const h = hashText(parts);
          if (h) { if (h === st.lastHash) st.repeat += 1; else { st.repeat = 0; st.lastHash = h; } }
          saveLoop(sid);
  }

  // ── In-Server ntfy + Collab IPC Wake Dispatcher (zero headless CLI / zero SSE race) ──
  const COLLAB_ROOT = process.env.ASTHENOS_COLLAB_ROOT || `${process.env.HOME}/.local/share/asthenos/collab`;
  const COLLAB_INBOX = `${COLLAB_ROOT}/inbox`;
  const COLLAB_CFG = `${COLLAB_ROOT}/wake_config.json`;
  const COLLAB_CURSOR = `${COLLAB_ROOT}/.cursors/opencode_auto_wake.json`;
  const COLLAB_HB = `${COLLAB_ROOT}/.wake_heartbeat.json`;
  const NTFY_WAKE_FILE = "/tmp/opencode/ntfy/wakes.jsonl";
  const NTFY_CURSOR_FILE = "/tmp/opencode/ntfy/.wakes_cursor.json";

  // ── Multi-channel wake routing ────────────────────────────────────────────
  // A wake belongs to a CHANNEL, not to the plugin process. The GEODE pair is
  // one channel; every v2 paired channel under agent_channels/channels is
  // another, and each carries its own bound session + cursors. Routing by
  // channel is what keeps one channel's traffic from waking another session.
  const CHANNELS_ROOT = process.env.ASTHENOS_AGENT_CHANNELS || `${process.env.HOME}/.local/share/asthenos/agent_channels/channels`;

  function channelTargets(wcfg) {
    const out = [{
      name: "geode",
      inbox: COLLAB_INBOX,
      session: String(wcfg?.session || ""),
      cursor: COLLAB_CURSOR,
      readCursor: `${COLLAB_ROOT}/.cursors/opencode.json`,
    }];
    try {
      for (const name of readdirSync(CHANNELS_ROOT)) {
        const dir = `${CHANNELS_ROOT}/${name}`;
        const mf = readJson(`${dir}/CHANNEL.json`, null);
        if (!mf) continue;
        const rec = Object.values(mf.members ?? {}).find(
          (m) => String(m?.harness ?? "").toLowerCase() === "opencode");
        const session = String(rec?.session ?? "");
        if (!session) continue;
        out.push({
          name,
          inbox: `${dir}/inbox`,
          session,
          cursor: `${dir}/.cursors/opencode_auto_wake.json`,
          readCursor: `${dir}/.cursors/opencode.json`,
        });
      }
    } catch {}
    return out;
  }

  const wakeWatchers = [];
  const wakeTimers = new Set();
  let wakeTimer = null;
  let wakeBusy = false;
  let lastWakeAt = 0;

  // AT-LEAST-ONCE delivery bookkeeping (added 2026-12-04). Before this, the
  // channel cursor was written BEFORE `client.session.prompt`, so any provider
  // hiccup, busy session, or reload mid-await advanced the watermark past mail
  // that was never delivered — and because the scan is `file > lastSeen`, that
  // message became invisible to every future wake. Silent, permanent loss.
  // Keyed `${channel}:${file}`; a poison message dead-letters only after
  // MAX_DELIVER_ATTEMPTS so one bad file cannot block a channel forever.
  const wakeDeliverFails = new Map();
  // 40 attempts at a 15s per-channel cooldown = ~10 minutes of retries before dead-lettering.
  // The first patch used 5 (~75s), which permanently ate mail during any ordinary provider
  // rate-limit window (carbon's catch). Dead-lettering also PRESERVES a copy now.
  const MAX_DELIVER_ATTEMPTS = 40;
  let wakeHourStart = Date.now();
  let wakeHourCount = 0;

  function readWakeCfg() {
    try {
      if (!existsSync(COLLAB_CFG)) return { enabled: true, collab_auto_wake: true, ntfy_auto_wake: true, session: "ses_e069039e3ffeOOoNpWlitRUYUr", cooldown_s: 15, max_wakes_per_hour: 40, self_debounce_s: 60 };
      return JSON.parse(readFileSync(COLLAB_CFG, "utf8"));
    } catch { return { enabled: false }; }
  }

  function writeWakeHeartbeat() {
    try {
      let prev = {};
      try { prev = JSON.parse(readFileSync(COLLAB_HB, "utf8")) || {}; } catch {}
      writeFileSync(COLLAB_HB, JSON.stringify({ ...prev, ts: Date.now() / 1000, pid: process.pid, mode: "in-server-inotify" }));
    } catch {}
  }

  function parseFrontmatter(md) {
    if (!md.startsWith("---\n")) return {};
    const end = md.indexOf("\n---\n", 4);
    if (end < 0) return {};
    const head = {};
    for (const line of md.slice(4, end).split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) head[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    return head;
  }

  async function processWakes() {
    if (wakeBusy || !owned()) return;
    const wcfg = readWakeCfg();
    if (wcfg?.enabled === false) return;
    const sid = String(wcfg.session || "ses_e069039e3ffeOOoNpWlitRUYUr");
    wakeBusy = true;
    try {
      // Check session idle status (in-process via plugin client, zero SSE)
      let stMap = {};
      try { const res = await client?.session?.status?.(); stMap = res?.data ?? res ?? {}; } catch {}
      const curState = stMap?.[sid]?.type;
      const stLocal = state(sid);
      const lastAct = Math.max(Number(stLocal.lastEventAt ?? 0), Number(stLocal._lastBusyAt ?? 0));
      if (curState === "busy" || (Date.now() - lastAct < 3000)) {
        const dt = setTimeout(() => { wakeTimers.delete(dt); processWakes().catch(() => {}); }, 3000);
        dt.unref?.(); wakeTimers.add(dt);
        return;
      }

      // 1. Ntfy phone wakes (always highest priority, operator-initiated)
      if (wcfg.ntfy_auto_wake !== false && existsSync(NTFY_WAKE_FILE)) {
        let curOffset = 0;
        try { curOffset = Number(JSON.parse(readFileSync(NTFY_CURSOR_FILE, "utf8"))?.line ?? 0); } catch {}
        const lines = readFileSync(NTFY_WAKE_FILE, "utf8").split("\n").filter(Boolean);
        if (lines.length > curOffset) {
          const fresh = lines.slice(curOffset);
          const msgs = [];
          for (const raw of fresh) {
            try {
              const obj = JSON.parse(raw);
              if (obj?.text) msgs.push(`- ${obj.text}`);
            } catch {}
          }
          if (msgs.length) {
            const promptText = `[ntfy phone wake — direct from operator, no CLI run]\n` + msgs.join("\n");
            // AT-LEAST-ONCE, same rule as the collab loop: advancing NTFY_CURSOR_FILE before the
            // push meant any throw permanently ate a phone message (carbon caught this residual
            // D3 in the first patch, 2026-12-04).
            try {
              await client.session.prompt({ path: { id: sid }, body: { parts: [{ type: "text", text: promptText }] } });
              writeFileSync(NTFY_CURSOR_FILE, JSON.stringify({ line: lines.length, at: Date.now() / 1000 }));
              note({ session: sid, action: "ntfy-inserver-wake", count: msgs.length });
            } catch (e) {
              note({ session: sid, action: "ntfy-wake-delivery-failed", count: msgs.length,
                     reason: String(e?.message ?? e).slice(0, 140) });
            }
            return;
          }
          // Nothing parseable in the new lines: safe to consume so the tail does not rescan.
          writeFileSync(NTFY_CURSOR_FILE, JSON.stringify({ line: lines.length, at: Date.now() / 1000 }));
        }
      }

      // 2. Collab channel wakes — one channel, one cursor, one session.
      // Multi-channel: the GEODE pair is a channel like any other, and every v2
      // paired channel routes to the session bound in its own CHANNEL.json.
      // Routing by channel (not by a static wcfg.session) is what stops one
      // channel's activity from waking another channel's session.
      if (wcfg.collab_auto_wake !== false) {
        const now = Date.now();
        if (now - wakeHourStart > 3600_000) { wakeHourStart = now; wakeHourCount = 0; }
        const maxPerHour = Number(wcfg.max_wakes_per_hour ?? 40);
        const cooldownMs = Number(wcfg.cooldown_s ?? 15) * 1000;
        const hb = readJson(COLLAB_HB, {}) || {};
        const perChannel = hb.last_wake_by_channel ?? {};
        for (const t of channelTargets(wcfg)) {
          if (wakeHourCount >= maxPerHour) break;
          if (!t.session || !existsSync(t.inbox)) continue;
          // Per-channel cooldown: a busy channel must not mute a quiet one.
          if (now - Number(perChannel[t.name] ?? 0) * 1000 < cooldownMs) continue;
          let lastSeen = String(readJson(t.cursor, {})?.last_seen ?? "");
          // `collab.py read` advances the channel's own read cursor, NOT this
          // wake watermark. Take the later of the two so consumed mail can
          // never wake the session again (observed 2026-11-27).
          const readSeen = String(readJson(t.readCursor, {})?.last ?? "");
          // First sight of a channel: join at the newest message instead of
          // replaying its history into a freshly paired session.
          const firstSight = !lastSeen && !readSeen;
          if (readSeen > lastSeen) lastSeen = readSeen;
          let files = [];
          try { files = readdirSync(t.inbox).filter((f) => f.endsWith(".md")).sort(); } catch { continue; }
          const unseen = files.filter((f) => f > lastSeen);
          if (!unseen.length) continue;
          if (firstSight) {
            try {
              mkdirSync(dirname(t.cursor), { recursive: true });
              writeFileSync(t.cursor, JSON.stringify({ last_seen: unseen[unseen.length - 1], at: new Date().toISOString(), joined: true }));
            } catch {}
            continue;
          }
          const toWake = [];
          for (const f of unseen) {
            try {
              const fm = parseFrontmatter(readFileSync(`${t.inbox}/${f}`, "utf8"));
              const to = String(fm.to ?? "opencode").toLowerCase();
              const from = String(fm.from ?? "").toLowerCase();
              if (from !== "opencode" && (to === "opencode" || to === "all" || to === "both")) {
                toWake.push({ file: f, from: fm.from || "?", topic: fm.topic || f });
              }
            } catch {}
          }
          const newest = unseen[unseen.length - 1];
          const advanceCursor = (extra = {}) => {
            try {
              mkdirSync(dirname(t.cursor), { recursive: true });
              writeFileSync(t.cursor, JSON.stringify({ last_seen: newest, at: new Date().toISOString(), ...extra }));
            } catch {}
          };
          // Nothing addressed to us: safe to consume, so the scan stays cheap.
          if (!toWake.length) { advanceCursor(); continue; }
          // Cooldown is set even on failure so a broken session retries at the tick
          // cadence instead of spinning; the CURSOR is what must not move.
          perChannel[t.name] = now / 1000;
          hb.last_wake_by_channel = perChannel;
          try { writeFileSync(COLLAB_HB, JSON.stringify(hb)); } catch {}
          wakeHourCount += 1;
          const summary = toWake.map((x) => `- ${x.file} (from=${x.from}, topic="${x.topic}")`).join("\n");
          const promptText = `[collab wake — channel ${t.name}]\nNew message(s) in ${t.inbox}:\n${summary}\nRead that channel's inbox and continue.`;
          try {
            await client.session.prompt({ path: { id: t.session }, body: { parts: [{ type: "text", text: promptText }] } });
            lastWakeAt = now;
            hb.last_wake_at = now / 1000;      // legacy field, SUCCESS only now
            hb.last_delivery_at = now / 1000;
            try { writeFileSync(COLLAB_HB, JSON.stringify(hb)); } catch {}
            advanceCursor({ delivered: true });   // only after the push actually landed
            wakeDeliverFails.delete(`${t.name}:${newest}`);
            note({ session: t.session, action: "collab-inserver-wake", channel: t.name, count: toWake.length, latest: newest });
          } catch (e) {
            const dk = `${t.name}:${newest}`;
            const attempts = (wakeDeliverFails.get(dk) ?? 0) + 1;
            wakeDeliverFails.set(dk, attempts);
            note({ session: t.session, action: "collab-wake-delivery-failed", channel: t.name,
                   attempt: attempts, latest: newest, reason: String(e?.message ?? e).slice(0, 140) });
            if (attempts >= MAX_DELIVER_ATTEMPTS) {
              // Preserve BEFORE consuming: a dead-letter must never be a silent discard.
              try {
                const dlDir = `${COLLAB_ROOT}/dead_letter`;
                mkdirSync(dlDir, { recursive: true });
                copyFileSync(`${t.inbox}/${newest}`, `${dlDir}/${newest}`);
              } catch {}
              advanceCursor({ dead_letter: true, after_attempts: attempts });
              wakeDeliverFails.delete(dk);
              note({ action: "collab-wake-dead-lettered", channel: t.name, latest: newest,
                     attempts, preserved: `${COLLAB_ROOT}/dead_letter/${newest}` });
            }
          }
        }
      }
    } catch (e) {
      note({ action: "wake-bridge-error", reason: String(e?.message ?? e).slice(0, 140) });
    } finally {
      wakeBusy = false;
    }
  }

  function scheduleWake(delayMs = 250) {
    if (!owned()) return;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => { wakeTimer = null; processWakes().catch(() => {}); }, delayMs);
    wakeTimer.unref?.();
  }

  try {
    mkdirSync("/tmp/opencode/ntfy", { recursive: true });
    if (!existsSync(NTFY_WAKE_FILE)) writeFileSync(NTFY_WAKE_FILE, "");
    // Watch the PARENT dir (/tmp/opencode/ntfy) rather than NTFY_WAKE_FILE directly so
    // atomic file replacements / rotations never orphan the inode watch.
    for (const dirPath of ["/tmp/opencode/ntfy", COLLAB_INBOX]) {
      if (existsSync(dirPath)) {
        const w = watch(dirPath, { persistent: false }, (_ev, fname) => {
          if (dirPath === "/tmp/opencode/ntfy" && fname && !String(fname).endsWith("wakes.jsonl")) return;
          scheduleWake(250);
        });
        wakeWatchers.push(w);
      }
    }
    const hbInterval = setInterval(() => {
      if (!owned()) return;
      writeWakeHeartbeat();
      processWakes().catch(() => {});
    }, 15_000);
    hbInterval.unref?.();
    wakeTimers.add(hbInterval);
    writeWakeHeartbeat();
    scheduleWake(1000);
  } catch (e) { note({ action: "wake-watch-init-error", reason: String(e?.message ?? e).slice(0, 120) }); }

  return {
    // Hot-reload support: the loader (asthenos-hotplug dispatcher) calls this
    // before swapping in a fresh delegate so the poller interval and any armed
    // push timers never duplicate. opencode itself ignores unknown hook keys.
    dispose: () => {
      try { clearInterval(poller); } catch {}
      try { for (const t of pending.values()) clearTimeout(t); pending.clear(); } catch {}
      try { if (wakeTimer) clearTimeout(wakeTimer); } catch {}
      try { for (const t of wakeTimers) { clearTimeout(t); clearInterval(t); } wakeTimers.clear(); } catch {}
      try { for (const w of wakeWatchers) w.close(); wakeWatchers.length = 0; } catch {}
    },
    // Deterministic operator reset. Editing loop_state.json never reaches a live
    // instance (it holds the in-memory copy and overwrites the file on its next
    // save), so the plugin writes a reset marker and calls this AFTER the old
    // delegate is disposed. Pass a session id, or "*" for every tracked session.
    resetState: (sid) => {
      const ids = !sid || sid === "*" ? [...S.keys()] : [String(sid)];
      for (const id of ids) {
        const st = state(id);
        st.stoodDown = false; st.standDownReason = "";
        st.noTools = 0; st.repeat = 0; st.pushFails = 0; st.consecutive = 0;
        st.lastHash = ""; st.lastOperatorText = ""; st.rejectNote = "";
        st._lastTerminalAt = 0; st._recentTools = [];
        st.inStretch = false; st.stretchRounds = 0;
        // A reset also clears PRESENCE: otherwise a stale lastOperatorAt keeps
        // the loop paused (or, if it is in the future, pinned active forever).
        st.lastOperatorAt = 0;
        saveLoop(id);
      }
      note({ session: ids[0], action: "state-reset", sessions: ids.length });
      return ids.length;
    },
    tool: tools,
    config: async (cfg) => {
      try { providerPool = Object.keys(cfg.provider ?? {}); } catch { /* keep default pool */ }
    },

    "chat.params": async (input) => {
      try {
        const sid = input?.sessionID;
        if (sid && input?.agent) {
          const st = state(sid);
          const a = String(input.agent);
          if (st.agent !== a) {
            note({ session: sid, action: "agent-flip", from: st.agent || "?", to: a, model: input?.model?.modelID ?? "?" });
            st.agent = a; saveLoop(sid);
          }   // persist agent flips; hold_agents must not read a stale field across restarts
        }
        const pid = String(input?.model?.providerID ?? "");
        if (pid === "nvidia") await pacePrimary(readConfigCached());
      } catch { /* fail open */ }
    },

    // Armed+targeted sessions see their own loop vitals each turn — grounded
    // protocol claims instead of guesses.
    "experimental.chat.system.transform": async (input, output) => {
      try {
        const sid = input?.sessionID;
        const cfg = sid ? cfgFor(readConfigCached(), sid) : null;
        if (!cfg || !sid || !targetsSession(cfg, sid)) return;
        const st = state(sid);
        const cur = st.modelOverride || route.switched[sid] || "session-default";
        const wc = windowClock(cfg);
        const line =
          `[autopilot: ${st.stoodDown ? "STOOD DOWN — " + st.standDownReason : "active"} | ` +
          `${cfg.supervision ?? "supervised"} | push ${st.consecutive}/${cfg.max_continues || "∞"} | items ${st.itemsDone ?? 0}/${cfg.max_items || "∞"} | ` +
          `time ${wc ? wc.text : `≤${cfg.max_hours}h`} | model ${cur} | preferred ${route.preferred[sid] || "—"} ]`;
        if (Array.isArray(output?.system)) output.system.push(line);
      } catch { /* fail open */ }
    },

    event: async ({ event }) => {
      try {
        const t = event?.type;
        if (!t) return;
        try {
          const ep = `${DIR}/hook-probe.jsonl`;
          const existing = globalThis.__apProbeCount ?? 0;
          if (existing < 40) {
            globalThis.__apProbeCount = existing + 1;
            appendFileSync(ep, JSON.stringify({
              ts: new Date().toISOString(), hook: "event", type: t,
              sessionID: event?.properties?.sessionID ?? event?.properties?.info?.sessionID ?? null,
            }) + "\n");
          }
        } catch {}
        const p0 = event?.properties ?? {};
        const sidAny = p0.sessionID ?? p0.info?.id ?? p0.id;
        // Track per-session bus activity: message/part churn means the model is
        // mid-turn. The quiet window is measured from THIS, not from a possibly
        // stale idle event (fix: autopilot firing 60s after the operator message
        // while the model was still answering).
        if (sidAny) state(sidAny).lastEventAt = Date.now();

        // Nurse/sentinel live in asthenos-watchdog.js now (v3.9) — deliberately
        // nothing here: the watchdog owns reply-integrity for EVERY session,
        // whether autopilot is armed, paused, or absent.

        if (t !== "session.idle" && t !== "session.status" && t !== "session.error" && t !== "message.updated") return;
        const cfg = readConfigCached();
        if (!cfg) return;                                     // disarmed: zero work on the bus
        const p = p0;
        const sid = sidAny;
        // Event-ordering stamps (2026-09-27): the push gate is ORDER, not time —
        // a fresh idle must arrive AFTER the last busy evidence. A mid-turn
        // stall (90s shell, provider backoff, long thinking) emits no idle, so
        // no push can be armed while a turn is alive regardless of silence.
        if (t === "session.idle" && sid) { const stE = state(sid); stE._lastIdleAt = Date.now(); return onIdle(sid); }
        if (t === "session.status") {
          const stype = String(p.status?.type ?? p.status ?? "");
          if (sid && (stype === "idle")) { state(sid)._lastIdleAt = Date.now(); return onIdle(sid); }
          if (sid && stype) state(sid)._lastBusyAt = Date.now();
          return;
        }
        if (t === "message.updated" && sid) state(sid)._lastBusyAt = Date.now();

        // error-driven rerouting (armed only; child sessions excluded in reroute)
        if (!cfg.model_routing) return;
        if (t === "session.error") {
          const kind = classifyError(p.error?.message ?? p.error ?? "");
          if (kind && sid && REROUTABLE.has(kind)) await reroute(sid, kind, JSON.stringify(p.error ?? ""));
        }
        if (t === "message.updated") {
          const info = p.info ?? {};
          if (info.role === "assistant" && info.error && sid) {
            const kind = classifyError(info.error?.message ?? JSON.stringify(info.error ?? ""));
            if (kind && REROUTABLE.has(kind)) await reroute(sid, kind, JSON.stringify(info.error));
          }
          // v3.9: assistant-final processing rides this event — it reliably carries
          // finish+tokens in 1.18.32 (chat.message's assistant arm did not).
          if (sid && info.role === "assistant" && info.finish && state(sid)._finalMid !== info.id) {
            // NOTE: do NOT pre-mark _finalMid here — handleAssistantFinal marks
            // it synchronously at entry. The old pre-mark made its dedupe check
            // match immediately and return, so this event path NEVER processed
            // a final (DONE/BLOCKED rotation + all breakers silently inert on
            // event-alive hosts). Dedupe now lives in one place only.
            const probe = await lastAssistantInfo(sid);
            if (probe) await handleAssistantFinal(sid, info, probe.parts, probe.text, "event");
          }
        }
      } catch { /* fail open */ }
    },

    // COMPACTION SURVIVAL: when the harness compacts, re-anchor the summary to
    // the floor truth (operator's latest directive + assignment head + queue head),
    // so a compacted turn can't drift back to stale tasks (lower.ub incident).
    "experimental.session.compacting": async (input, output) => {
      try {
        const sid = input?.sessionID;
        const cfg = sid ? cfgFor(readConfigCached(), sid) : null;
        if (!cfg || !sid || !targetsSession(cfg, sid)) return;
        if (!Array.isArray(output?.context)) return;
        const st = state(sid);
        const anchor = [
          `[autopilot continuity anchor — survives compaction]`,
          st.lastOperatorText ? `Operator's latest directive (PRECEDES ALL): "${st.lastOperatorText.slice(-600)}"` : null,
          `Assignment head: ${(scopedAssignmentText(sid)?.text ?? assignmentText()).slice(0, 300)}`,
          (() => { try { const q = queueTextFor(sid); return q ? `Queue head: ${q.split("\n").slice(0, 6).join(" / ")}` : null; } catch { return null; } })(),
          `Loop: ${cfg.supervision} mode, item ${st.itemsDone ?? 0}, push ${st.consecutive}. Protocol: AUTOPILOT: CONTINUE | BLOCKED — <need> | DONE — <evidence>.`,
        ].filter(Boolean).join("\n");
        output.context.push(anchor);
      } catch { /* fail open */ }
    },

    // SOLE DRIVER: on targeted sessions, the built-in post-compaction
    // "autocontinue" ("Continue if you have next steps…") is a SECOND driver —
    // it double-prompts and (worse) resets my breakers as a synthetic user turn.
    // Disable it for targeted sessions; leave it alone everywhere else.
    "experimental.compaction.autocontinue": async (input, output) => {
      try {
        const sid = input?.sessionID;
        const cfg = sid ? readConfigCached() : null;
        if (cfg && sid && targetsSession(cfg, sid) && output && "enabled" in output) {
          output.enabled = false;
        }
      } catch { /* fail open */ }
    },

    // Search-verification trail: every tool call a session makes (few minutes
    // window) — "BLOCKED" claims must be backed by an actual search of memory
    // and/or project docs/code (operator ruling 2026-09-25).
    // Tool execution = the session is MID-TURN by definition. Both edges stamp
    // busy; a long-running tool (90s build/sleep) is then covered by the
    // ordering gate in push() — no fresh idle can exist during it.
    "tool.execute.before": async (input) => {
      try { const sid = input?.sessionID; if (sid) { const st = state(sid); st._lastBusyAt = Date.now(); } } catch {}
    },
    "tool.execute.after": async (input) => {
      try {
        const sid = input?.sessionID;
        if (!sid || !input?.tool) return;
        const st = state(sid);
        st._lastBusyAt = Date.now();
        st._recentTools = (st._recentTools ?? []).slice(-49);
        st._recentTools.push({ tool: String(input.tool), ts: Date.now() });
      } catch { /* fail open */ }
    },

    "chat.message": async (input, output) => {
      try {
        appendFileSync(`${DIR}/hook-probe.jsonl`, JSON.stringify({
          ts: new Date().toISOString(), hook: "chat.message",
          inKeys: input && typeof input === "object" ? Object.keys(input).slice(0, 10) : typeof input,
          outKeys: output && typeof output === "object" ? Object.keys(output).slice(0, 10) : typeof output,
          role: output?.message?.role ?? input?.message?.role ?? input?.role ?? null,
          sid: input?.sessionID ?? output?.message?.sessionID ?? output?.info?.sessionID ?? null,
        }) + "\n");
      } catch {}
      try {
        const role = output?.message?.role ?? input?.message?.role ?? input?.role;
        const sid = input?.sessionID ?? output?.message?.sessionID;
        if (!sid) return;
        const st = state(sid);
        const parts = output?.parts ?? [];
        const txt = parts.filter((p) => p?.type === "text").map((p) => p.text).join("\n");

        if (role === "user") {
          if (txt.startsWith(SENTINEL)) return;               // our own push
          // ANY asthenos-automation bracket ([asthenos-watchdog] nurse retries,
          // briefings, …) is NOT the operator: never store it as the operator's
          // directive — else a watchdog retry message gets re-quoted at top
          // precedence in every push for 2h (observed 2026-09-27; the operator
          // saw "previous pauses/degenerate notices being reissued").
          if (SYNTHETIC_RE.test(txt)) return;
          // opencode's built-in continuation (media-overflow/compaction autocontinue +
          // "session.next" machinery) lands as a synthetic USER message. It is not the
          // operator — never let it reset breakers, cancel pending pushes, or feed
          // return-briefing/stretch logic. (2026-09-24: confirmed in app bundle.)
          if (/^\s*`\s*: \""?\) ?\+? ?"Continue if you have next steps/.test(txt)) return;
          if (txt.replace(/^\S+\s*/, "").startsWith("Continue if you have next steps, or stop and ask for clarification")) return;
          if (txt.includes("Continue if you have next steps, or stop and ask for clarification")) return;
          // OPERATOR PAUSE/RESUME (2026-09-26): a spoken "pause" is an operator
          // message, and operator messages rearm by design — so verbatim pauses
          // paradoxically RESTARTED the loop mid-restart-prep (operator report:
          // "autopilot is superseding my pause command"). Fix: recognize the
          // intent HERE, before the rearm path, and MAKE IT MACHINE-ENFORCED —
          // write the `paused` flag (readConfig() returns null while it exists:
          // no pushes now, and none after the application restart either).
          const lowTxt = txt.toLowerCase().trim();
          if (lowTxt.length < 120 && (
                /^(pause|paused|stop|hold|halt|park|freeze|wait)\b/.test(lowTxt) ||
                /\b(stop|pause|hold|halt)\s+(the\s+)?autopilot\b/.test(lowTxt) ||
                /\bstand\s*down\b/.test(lowTxt) ||
                /do(n['’]?t| not)\s+(continue|proceed|push)/.test(lowTxt) ||
                /\bwait\s+for\s+(the\s+)?restart\b/.test(lowTxt))) {
            try { writeFileSync(FLAG_PAUSED, new Date().toISOString() + "\n"); } catch {}
            cancelPending(sid);
            // control words are not CONTENT: never let "pause"/"stop" become the
            // stored operator directive, or every push would quote the pause back
            // at the model as the standing instruction (2026-09-27 carryover bug).
            st.lastOperatorText = "";
            if (!st.stoodDown) standDown(sid, "operator pause command — 'paused' flag set; say \"resume\" or delete ~/.local/share/asthenos/autopilot/paused to re-enable");
            else note({ session: sid, action: "paused", reason: "pause file written during stand-down" });
            saveLoop(sid);
            return;                                   // a pause NEVER rearms
          }
          if (lowTxt.length < 80 && /^(resume|unpause|continue|carry on|restart autopilot)\b/.test(lowTxt)) {
            try { if (existsSync(FLAG_PAUSED)) unlinkSync(FLAG_PAUSED); } catch {}
            if (existsSync(FLAG_PAUSED) === false) note({ session: sid, action: "unpaused", reason: "resume command — paused flag cleared" });
            st.lastOperatorText = "";                // "continue"/"resume" is control, not a directive to quote in pushes
          }
          // "reset the timer" / "restart the window" — re-writes the enabled
          // flag's mtime so armedAt (and the 24h wall-clock window computed
          // from it) restarts from NOW without touching any other knob.
          if (lowTxt.length < 100 && /^(reset|restart)\s+(the\s+)?(24\s*[- ]?h(our)?\s*)?(timer|window|time\s*box)\b/.test(lowTxt)) {
            try {
              const now = Date.now() / 1000;
              utimesSync(FLAG, now, now);
              note({ session: sid, action: "timer-reset", reason: "operator command — armed window restarted (enabled flag mtime refreshed)" });
            } catch (e) { note({ session: sid, action: "timer-reset-failed", reason: String(e).slice(0, 120) }); }
            st.lastOperatorText = "";                // control, not content
            return;                                  // nothing to rearm-or-drive — just the clock
          }
          cancelPending(sid);                                  // operator spoke
          const prevLastOp = st.lastOperatorAt || 0;
          // Message time, not processing time (same reason as the poller path).
          const opCreated = Number(output?.message?.time?.created ?? input?.message?.time?.created ?? 0);
          st.lastOperatorAt = opCreated || Date.now();
          st.lastOperatorText = txt.slice(-1200);          // newest operator words outrank the queue
          try { appendFileSync(DIRECTIVES, JSON.stringify({ ts: new Date().toISOString(), session: sid, text: txt.slice(-800) }) + "\n"); } catch {}
          // RETURN BRIEFING: an autonomous stretch ended — one summary, not every round.
          const cfgB = cfgFor(readConfigCached(), sid);
          const briefFence = cfgB && !targetsSession(cfgB, sid);   // briefings never cross sessions
          if (st.inStretch && (st.stretchRounds ?? 0) > 0 && !briefFence) {
            try {
              const sinceIso = new Date(st.stretchStartAt || prevLastOp || Date.now()).toISOString();
              let doneItems = [];
              try {
                doneItems = readFileSync(DONE_LOG, "utf8").split("\n").filter(Boolean)
                  .map((l) => { try { return JSON.parse(l); } catch { return null; } })
                  .filter((e) => e && e.session === sid && e.ts >= sinceIso);
              } catch {}
              const wcB = windowClock(cfgFor(readConfigCached(), sid));
              const machineLedger = {
                awaySince: sinceIso, rounds: st.stretchRounds,
                itemsCompleted: doneItems.map((e) => String(e.evidence ?? "").slice(0, 160)),
                breakersSeen: { pushFails: st.pushFails, repeats: st.repeat },
                // Absolute window so "time" can never be read as time remaining.
                timeWindow: wcB
                  ? { left: wcB.left, used: wcB.used, maxH: wcB.maxH, start: wcB.start, end: wcB.end, tz: wcB.tz }
                  : null,
              };
              writeJsonAtomicWorld(BRIEFING.replace(/\.md$/, ".json"), machineLedger);
              const briefText =
                `${SENTINEL} The operator is back at the keyboard (away since ${sinceIso}). ` +
                `Before continuing any queue item, post a RETURN BRIEFING (≤15 lines): what you completed ` +
                `(with evidence), what's mid-flight, anything needing operator attention, and the next item. ` +
                `Also write the same content to ${BRIEFING} for the record.\nMachine ledger for grounding: ` +
                `${JSON.stringify(machineLedger).slice(0, 1500)}`;
              await client.session.prompt({ path: { id: sid }, body: { parts: [{ type: "text", text: briefText }] } });
              note({ session: sid, action: "return-briefing", rounds: st.stretchRounds, items: doneItems.length });
            } catch (e) { note({ session: sid, action: "briefing-error", reason: String(e).slice(0, 160) }); }
          }
          st.inStretch = false; st.stretchRounds = 0;
          st.consecutive = 0; st.repeat = 0; st.pushFails = 0; st.noTools = 0; st.rejectNote = "";
          if (st.stoodDown) {
            note({ session: sid, action: "rearm", reason: "operator message" });
            st.stoodDown = false; st.standDownReason = "";
          }
          saveLoop(sid);
          return;
        }
        if (role === "assistant") {
          // v3.9: dedupe + delegate. In 1.18.32 this arm arrives without usable
          // parts/tokens — the message.updated path is the one that populates
          // breakers; this stays for hosts where inline parts DO arrive.
          // Only a message that already carries a terminal finish may be judged;
          // partial snapshots would otherwise register a turn end mid-turn.
          const m = output?.message ?? input?.message ?? {};
          const fin2 = String(m?.finish ?? "");
          const terminal2 =
            fin2 === "stop" || fin2 === "length" || fin2 === "content-filter" ||
            fin2 === "error" || fin2 === "unknown";
          if (!terminal2) return;
          await handleAssistantFinal(sid, m, parts, txt, "chat");
          return;
        }
      } catch { /* fail open */ }
    },
  };
}
