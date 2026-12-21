/**
 * asthenos-watchdog.js — always-on reply-integrity watchdog v1.4 (2026-10-11).
 *
 * v1.4 — SUBAGENT RESUME + CLOSURE-SCOPE FIX:
 *   - child (task/subagent) sessions are now IN nurse scope: a provider
 *     transport abort hitting a subagent mid-task gets a RESUME push into the
 *     child session (state preserved — continue where it stopped, "do not
 *     restart"), and when the recovery turn lands FINAL the parent session is
 *     handed the recovered final answer (excerpt) with a do-not-redo notice
 *     (child-resume-notified). Caught mid-stream rows excluded (finality gate).
 *   - isChild()/toast() were trapped in the EXPORT closure while nurseSweep
 *     lived module-level → every sweep threw ReferenceError, swallowed by the
 *     fail-open catch: the v1.3 nurse was INERT. Hoisted parentOf()/toast() to
 *     module scope; unit-tested end-to-end (child resume + parent relay).
 * asthenos-watchdog.js — always-on reply-integrity watchdog v1.1 (2026-09-26).
 *
 * v1.3 — TRANSPORT-TIMEOUT NURSE + DESKTOP DELIVERY FIX:
 *   - provider-timeout: a long generation aborted mid-stream by an endpoint
 *     socket timeout lands as finish:"error" + info.error ("The operation was
 *     aborted due to timeout") — degenerateKind never fires on it and the turn
 *     died silently (2026-10-09, ses_f647). transportErrorKind() maps matching
 *     transport errors to a nurse retry (unlimited, same as degenerate);
 *     prompt-validation errors (e.g. the 8-image InvalidPrompt) deliberately
 *     do NOT retry.
 *   - desktop delivery: the nurse used to run ONLY on session.idle, which the
 *     Desktop process never emits — the nurse was dead on Desktop all along.
 *     Added a chat.message path (fires on FINAL assistant rows: error or
 *     completed timestamp) feeding the same nurseSweep(); per-message dedup
 *     (W.lastDegenMid) prevents double-push.
 *   - image cap now also catches part.state.attachments[] (the `read` tool
 *     ships PNGs there — the original top-level-only scan never saw them;
 *     "At most 8 image(s)" kept killing ses_f647 after v1.2).
 * asthenos-watchdog.js — always-on reply-integrity watchdog v1.1 (2026-09-26).
 *
 * Split out of asthenos-autopilot in v3.9: the safety net must NOT pause with
 * the autopilot (operator paused autopilot mid-audit and bangs kept coming).
 * No armed flag, no autonomy knobs — this plugin only REACTS to broken provider
 * replies and context pressure. It never originates work.
 *
 * v1.1 — POISON-LOOP BREAKER (2026-09-26): opencode re-sends persisted
 * reasoning parts to the provider (reasoning_content construction sites in the
 * 1.18.32 bundle), so a stored bang stub is replayed on EVERY later request of
 * that session and seeds the next degeneration (f647: 7 stubs, re-banged 3×
 * overnight with autopilot paused). The scrubber below redacts bang-runs (6+)
 * from ASSISTANT reasoning/text content AND TOOL-RESULT content in the
 * OUTBOUND message copy only — stored history keeps the evidence untouched.
 * Tool results are in scope on purpose: 2026-09-26 showed the recurrence
 * vector can be a session's own recovered transcripts/tool output flowing back
 * into context (f647 "Recover transcripts" re-banged 3× overnight). USER
 * messages are never rewritten (quoting "!!!!!" to discuss the bug must
 * survive verbatim).
 *
 * Failure anatomy (2026-09-25 audit, 7 incidents in one day, opencode.db rows):
 * nvidia/moonshotai/kimi-k3 intermittently returns a DEGENERATE STUB on some
 * cold-cache requests (best-fit cause: replica roulette — a retry minutes later
 * lands healthy):
 *   {"type":"reasoning","text":"!!!!…"}   — exactly 32 reasoning tokens
 *   tokens.output === 0, finish === "stop", cache.read === 0
 * It hits ANY agent/mode (build, plan, even the tool-less compaction summarizer)
 * and ANY input size (41k / 65k / 300k observed) — no context-size correlation
 * (catalog truth: kimi-k3 on nvidia is 1,048,576 ctx; the older "250k clamp"
 * theory was falsified by the 41k-input bang). The v3.8 autopilot-embedded nurse
 * missed ALL 7: it filtered type=text parts, but the degeneracy lives in the
 * REASONING channel with an empty text channel.
 *
 * Duties:
 *   1. NURSE — on session.idle, probe the last assistant message. Degenerate iff
 *      (a) joined text+reasoning matches the bang/loop pattern, or
 *      (b) finish=stop && tokens.output===0 && tokens.reasoning in (0,64] && no
 *          tool parts  (the proven empty-stub signature; 64-token cap guards
 *          against legit long-think/empty-answer turns), or
 *      (c) LEXICAL LOOP — one non-stopword ≥4 chars dominates the output
 *          (observed 2026-10-08: kimi-k3 backend quantization intermittently
 *          collapses into "…finally answered finally answered…" prose with
 *          fused tokens like "verifiedfinallyconfirmed"; NOT context-size
 *          related, fights through on retry).
 *      Action: ONE terse retry prompt per degenerate message (deduped per
 *      message id), ONLY if the turn completed within the last 5 min (never
 *      nurse ancient history). RETRIES ARE UNLIMITED (operator directive
 *      2026-10-08: keep retrying to fight through the quantization
 *      degeneration; no stand-down cap). A healthy turn clears the streak;
 *      operator gets a warning toast at 3 consecutive and every 25 after.
 *   2. SENTINEL — toast as the last turn's token total crosses 85% / 95% of the
 *      SESSION MODEL's own catalog context limit (read from opencode's
 *      ~/.cache/opencode/models.json; conservative 250k fallback when unknown).
 *   3. IMAGE CAP — provider rejects any prompt with >8 images; screenshot-heavy
 *      sessions decay into perma-fail. Outbound copy keeps the 8 newest image
 *      parts, older ones become a text placeholder (history untouched).
 *
 * Files:
 *   ~/.local/share/asthenos/watchdog/watchdog.jsonl   decision log
 *   ~/.local/share/asthenos/watchdog/state.json       strikes/dedup, restart-safe
 * Fail-open everywhere: a watchdog hiccup may skip a retry, never break a turn.
 */
import { readFileSync, appendFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";

const DIR = `${process.env.HOME}/.local/share/asthenos/watchdog`;
const LOG = `${DIR}/watchdog.jsonl`;
const STATE = `${DIR}/state.json`;
const SENTINEL = "[asthenos-watchdog]";
const MODELS_CACHE = `${process.env.HOME}/.cache/opencode/models.json`;

// Load marker — positive proof of initialization (phantom-plugin lesson, 2026-09-25:
// a plugin that fails at module-eval vanishes SILENTLY; absence of this line = absent).
try {
  const f = `${process.env.HOME}/.local/share/asthenos/harness/plugin-loads.jsonl`;
  mkdirSync(dirname(f), { recursive: true });
  appendFileSync(f, JSON.stringify({ ts: new Date().toISOString(), plugin: "asthenos-watchdog", api: "v2", pid: process.pid }) + "\n");
} catch {}

function logEvent(obj) {
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n");
  } catch { /* observability must not break turns */ }
}
const persisted = (() => { try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return {}; } })();
function saveState() {
  try {
    mkdirSync(dirname(STATE), { recursive: true });
    const tmp = `${STATE}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(persisted, null, 1));
    renameSync(tmp, STATE);
  } catch { /* best-effort persistence */ }
}
function sws(sid) {
  if (!persisted[sid]) persisted[sid] = { runs: 0, lastDegenMid: "", band: "ok", stoodDown: false,
                                           timeoutRuns: 0, lastTimeoutAt: 0, lastBackoffMid: "" };
  return persisted[sid];
}

// ── degenerate detection (channel-agnostic) ──────────────────────────────
const DEGEN_BANG_RE = /^[\s!。.！]*[!！]{3,}[\s!。.！]*$/;   // pure bang-run, ascii + fullwidth
const DEGEN_LOOPS_RE = /(\S{1,12})\1{29,}/;               // one token repeated 30+ times
function degenerateText(t) {
  const s = (t ?? "").trim();
  if (!s) return false;
  if (DEGEN_BANG_RE.test(s)) return true;
  const m = s.match(DEGEN_LOOPS_RE);
  return !!m && m[0].length > s.length * 0.8;
}
// Lexical-loop collapse (kimi quantization artifact, 2026-10-08): one content
// word recurs at pathological density ("finally answered finally answered…",
// fused forms "verifiedfinallyconfirmed"). Density, not presence, is the signal
// — a legit reply may say "finally" twice; a collapsed one is >12% one word.
const LOOP_STOP = new Set(["this","that","with","from","then","than","they","them","their",
  "there","here","what","when","where","which","will","would","could","should","have","has",
  "been","were","your","into","about","just","also","some","such","only","very","like",
  "over","more","most","other","these","those","each","does","done","make","made"]);
function lexicalLoopWord(t) {
  const s = (t ?? "").trim();
  if (s.length < 200) return null;
  const words = (s.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  if (words.length < 30) return null;
  const freq = new Map();
  for (const w of words) if (!LOOP_STOP.has(w)) freq.set(w, (freq.get(w) ?? 0) + 1);
  let top = null, topN = 0;
  for (const [w, n] of freq) if (n > topN) { top = w; topN = n; }
  if (top && topN >= 8 && topN / words.length >= 0.12) return top;
  return null;
}
function degenerateKind(info, parts) {
  const txt = (parts ?? [])
    .filter((q) => q?.type === "text" || q?.type === "reasoning")
    .map((q) => q?.text ?? "").join("\n");
  if (degenerateText(txt)) return "bang-run";
  const loopWord = lexicalLoopWord(txt);
  if (loopWord) return `lexical-loop(${loopWord})`;
  const tk = info?.tokens ?? {};
  const hasTool = (parts ?? []).some((q) => q?.type === "tool");
  const reasoning = Number(tk.reasoning ?? 0);
  if (info?.finish === "stop" && Number(tk.output ?? 1) === 0 && reasoning > 0 && reasoning <= 64 && !hasTool)
    return "empty-stub";
  return null;
}
// Transport-abort finals (v1.3): a long generation killed mid-stream by an
// endpoint socket timeout lands as finish:"error" + info.error — none of the
// degenerate detectors above fire (they need finish==="stop" prose or bad
// text), so these turns died silently (2026-10-09, "The operation was aborted
// due to timeout" in ses_f647). Treat matching transport errors as a retryable
// flavor of degenerate; deliberately EXCLUDES prompt-validation errors (e.g.
// the 8-image InvalidPrompt — retrying those unchanged just fails again).
const TRANSPORT_ERR_RE = /timeout|timed ?out|aborted|abort|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|fetch failed|socket hang|network|terminated|overloaded|rate.?limit|too many requests|\b50[0234]\b|service unavailable|bad gateway|upstream connect/i;
function transportErrorKind(info) {
  const err = info?.error;
  if (!err && info?.finish !== "error") return null;
  const parts = [err?.name, err?.message, err?.data?.message, err?.data?.name]
    .filter(Boolean).map(String);
  if (!parts.length) parts.push(String(info?.finish ?? ""));
  if (TRANSPORT_ERR_RE.test(parts.join(" "))) return "provider-timeout";
  return null;
}
async function lastAssistantInfo(client, sid) {
  try {
    const rows = await client.session.messages({ path: { id: sid }, query: { limit: 8 } }).catch(() => null);
    const list = rows?.data ?? rows ?? [];
    let lastRole = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const info = list[i]?.info ?? list[i];
      if (lastRole === null) lastRole = info?.role ?? null;
      if (info?.role !== "assistant") continue;
      return { info, parts: list[i]?.parts ?? [], lastRole };
    }
    return { info: null, parts: [], lastRole };
  } catch {}
  return null;
}

// ── outbound context scrubber (v1.1) ─────────────────────────────────────
// Bang-runs of 6+: never legitimate model prose; below the emphasis threshold
// of human/assistant writing, above the noise of incidental "!!" pairs.
const BANG_RUN = /[!！]{6,}/;
const BANG_RUN_G = /[!！]{6,}/g;
const SCRUB_MARK = "[degenerate stub scrubbed — asthenos-watchdog]";
function scrubField(s) {
  return BANG_RUN.test(s) ? s.replace(BANG_RUN_G, SCRUB_MARK) : null;
}
// Dual-shape scrubber. Verified LIVE 2026-09-26 via transform-hook-live census:
// opencode 1.18.32 hands this hook its INTERNAL representation
// ({ info:{role}, parts:[{type,text|state…}] }), not AI-SDK ModelMessages —
// and the compaction path may hand ModelMessages ({role, content:[…]}).
// Handle both. User-role content is never rewritten in either arm.
function scrubOutbound(messages) {
  let n = 0;
  for (const m of messages ?? []) {
    if (!m || typeof m !== "object") continue;
    const role = m.role ?? m.info?.role;
    // ── internal shape: { info, parts[] } (tool parts carry state.output) ──
    if (Array.isArray(m.parts)) {
      if (role !== "assistant") continue;
      for (const part of m.parts) {
        if (!part) continue;
        if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
          const r = scrubField(part.text); if (r !== null) { part.text = r; n++; }
          continue;
        }
        if (part.type === "tool") {
          // transcript/tool-output re-injection vector: completed results sit in
          // state.output (string); streaming previews in state.metadata.output.
          for (const holder of [part.state, part.state?.metadata]) {
            if (holder && typeof holder.output === "string") {
              const r = scrubField(holder.output); if (r !== null) { holder.output = r; n++; }
            }
          }
        }
      }
      continue;
    }
    // ── model-message shape: { role, content } ──
    if (role !== "assistant" && role !== "tool") continue;
    const c = m.content;
    if (typeof c === "string") {
      const r = scrubField(c); if (r !== null) { m.content = r; n++; }
      continue;
    }
    if (!Array.isArray(c)) continue;
    for (const part of c) {
      if (!part) continue;
      if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
        const r = scrubField(part.text); if (r !== null) { part.text = r; n++; }
      }
      if (part.type === "tool-result" || part.type === "tool_result") {
        const o = part.output;
        if (typeof o === "string") { const r = scrubField(o); if (r !== null) { part.output = r; n++; } }
        else if (o && typeof o === "object") {
          if (typeof o.value === "string") { const r = scrubField(o.value); if (r !== null) { o.value = r; n++; } }
          if (typeof o.text  === "string") { const r = scrubField(o.text);  if (r !== null) { o.text  = r; n++; } }
        }
        if (typeof part.text === "string") { const r = scrubField(part.text); if (r !== null) { part.text = r; n++; } }
      }
    }
  }
  return n;
}

// ── image cap (2026-10-09, operator ask — recurring hard failure) ─────────────
// Providers reject the whole request when a prompt carries more than 8 images
// ("At most 8 image(s) may be provided in one prompt. (parameter=image)").
// Screenshot-heavy sessions (HID bridge / Firefox shots / visual verification)
// accumulate file-parts in context until EVERY turn hard-fails. Structural fix:
// on the OUTBOUND copy only, keep the 8 NEWEST image parts, elide older ones to
// a text placeholder. Stored history keeps every image. Most-recent images are
// the salient ones — screenshots stale fast. Loud, not silent: every elision is
// logged to watchdog.jsonl and the placeholder names the cap.
const IMAGE_CAP = 8;
const IMAGE_ELIDE_MARK = "[image elided — beyond the 8-image-per-prompt provider cap; asthenos-watchdog]";
function isImagePart(p) {
  if (!p || typeof p !== "object") return false;
  if (p.type === "image") return true;
  if (p.type === "file") {
    const mime = String(p.mime ?? p.mediaType ?? "");
    if (mime.startsWith("image/")) return true;
  }
  return false;
}
function capImages(messages, cap = IMAGE_CAP) {
  // collect image part holders newest-first, then elide everything past the cap
  const holders = [];   // {obj, idx, kind: "part"|"attachment"|"model"}
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    // internal shape: { info, parts[] }
    if (Array.isArray(m.parts)) {
      for (let j = m.parts.length - 1; j >= 0; j--) {
        const p = m.parts[j];
        if (isImagePart(p)) holders.push({ obj: m.parts, idx: j, kind: "part" });
        // opencode ships image tool results (the `read` tool on a PNG/JPEG) as
        // attachments NESTED on the tool part: part.state.attachments:
        // [{type:"file", mime:"image/png", url:"data:image/…"}]. The original
        // cap only looked at TOP-level parts and so never saw these — the
        // UBELoER session blew past the provider 8-image limit via read()-ed
        // screenshots (2026-10-09, "At most 8 image(s) may be provided").
        const att = p && p.state && Array.isArray(p.state.attachments) ? p.state.attachments : null;
        if (att) {
          for (let a = att.length - 1; a >= 0; a--) {
            if (isImagePart(att[a])) holders.push({ obj: att, idx: a, kind: "attachment" });
          }
        }
      }
      continue;
    }
    // model-message shape: { role, content[] }
    if (Array.isArray(m.content)) {
      for (let j = m.content.length - 1; j >= 0; j--) {
        const p = m.content[j];
        if (isImagePart(p)) holders.push({ obj: m.content, idx: j, kind: "model" });
      }
    }
  }
  let elided = 0;
  // NESTED attachments MUST be DROPPED, never replaced with a placeholder:
  // opencode's toModelMessages reads part.state.attachments as FileParts and
  // calls isMedia(a.mime) on EVERY element, so injecting a mime-less
  // {type:"text"} throws "Cannot read properties of undefined (reading
  // 'startsWith')" and wedges the whole session (UBELoER ses_…M4K, first crash
  // 2026-10-10T01:07:47, 36ms after this cap fired). Rebuild the arrays
  // index-safely — all holders are collected before any mutation. Top-level
  // parts/content keep the text placeholder (schema-valid there).
  const dropByObj = new Map();   // array -> Set<index>
  for (let k = cap; k < holders.length; k++) {
    const h = holders[k];
    if (h.kind === "attachment") {
      if (!dropByObj.has(h.obj)) dropByObj.set(h.obj, new Set());
      dropByObj.get(h.obj).add(h.idx);
    } else {
      h.obj[h.idx] = { type: "text", text: IMAGE_ELIDE_MARK };
    }
    elided++;
  }
  for (const [obj, idxs] of dropByObj) {
    const kept = obj.filter((_, i) => !idxs.has(i));
    obj.length = 0;
    for (const x of kept) obj.push(x);
  }
  return elided;
}

// ── catalog-driven context bands (no network: opencode's cached catalog) ──
let modelsCache = { at: 0, map: null };
function contextLimitFor(providerID, modelID) {
  try {
    if (!modelsCache.map || Date.now() - modelsCache.at > 10 * 60 * 1000) {
      const d = JSON.parse(readFileSync(MODELS_CACHE, "utf8"));
      modelsCache = { at: Date.now(), map: d };
    }
    const lim = modelsCache.map?.[providerID]?.models?.[modelID]?.limit?.context;
    return Number.isFinite(lim) && lim > 8192 ? lim : 250000;   // conservative fallback
  } catch { return 250000; }
}

// Parentage cache — childSid -> parentID | null (an immutable fact per
// session, so one REST call ever). Module-level since v1.4: nurseSweep lives
// OUTSIDE the export closure (the isChild-inside-closure version made every
// nurseSweep throw ReferenceError, swallowed by the fail-open catch — the
// whole nurse was inert until the loud nurse-poller-error line exposed it).
// Parentage cache — childSid -> parentID | null (an immutable fact per
// session, so one REST call ever). Module-level since v1.4: nurseSweep lives
// OUTSIDE the export closure (the isChild-inside-closure version made every
// nurseSweep throw ReferenceError, swallowed by the fail-open catch — the
// whole nurse was inert until the loud nurse-poller-error line exposed it).
const parentCache = new Map();
async function parentOf(client, sid) {
  if (parentCache.has(sid)) return parentCache.get(sid);
  let v = null;
  try {
    const r = await client.session.get({ path: { id: sid } });
    const info = r?.data ?? r;
    v = info?.parentID ?? null;
  } catch {}
  parentCache.set(sid, v);
  return v;
}

async function toast(client, title, message, variant = "info") {
  try { await client.tui?.showToast?.({ body: { title, message, variant, duration: 9000 } }); } catch {}
}

// ── V2 client adapter ───────────────────────────────────────────────────────
// The V2 plugin context IS a client, but with different call shapes than V1:
// { sessionID } instead of { path: { id } }, and `text` instead of
// { body: { parts } }. Everything below keeps its original logic — only the
// transport changes here. `tui.showToast` has no V2 equivalent in the plugin
// context, so toasts degrade to the watchdog log (UX, never correctness).
function makeClient(ctx) {
  return {
    session: {
      async get({ path: p } = {}) {
        return ctx.session.get({ sessionID: p?.id });
      },
      async list() {
        const res = await ctx.session.list({});
        return res?.data ?? res?.items ?? res ?? [];
      },
      async messages({ path: p } = {}) {
        return ctx.session.context({ sessionID: p?.id });
      },
      async prompt({ path: p, body } = {}) {
        const text = (body?.parts ?? [])
          .filter((q) => q?.type === "text" && typeof q.text === "string")
          .map((q) => q.text)
          .join("\n");
        if (!text) return;
        return ctx.session.prompt({ sessionID: p?.id, text });
      },
    },
    tui: {
      async showToast({ body }) {
        logEvent({ action: "toast", title: body?.title, message: body?.message, variant: body?.variant });
      },
    },
  };
}

export default {
  id: "asthenos-watchdog",

  async setup(ctx) {
    const client = makeClient(ctx);
    let transformSeen = false;      // one-time hook proof-of-life per process

    // ── nurse poller (v1.3) ──────────────────────────────────────────────────
    // CONFIRMED 2026-10-11: in the Desktop process NEITHER the event hook NOR
    // chat.message is delivered — the nurse hooks only ever fire under the TUI.
    // This timer sweeps recently-active sessions into nurseSweep() (autopilot's
    // pollOperatorMessages pattern, proven in Desktop). Cheap: one session.list
    // plus a messages probe per recently-active session per tick; nurseSweep
    // dedups per message (W.lastDegenMid) and ignores history older than 5 min,
    // so a healthy steady-state costs a REST call and logs nothing.
    const NURSE_TICK_MS = 45 * 1000;
    let nurseErrLogged = false;
    const nursePoller = setInterval(async () => {
      try {
        const arr = await client.session.list?.();
        if (!Array.isArray(arr)) return;
        const now = Date.now();
        for (const s of arr) {
          const sid = s?.id;
          const updatedMs = Number(s?.time?.updated ?? s?.updatedAt ?? 0);
          if (!sid || !updatedMs || now - updatedMs > 10 * 60 * 1000) continue;  // session list time is epoch ms
          await nurseSweep(client, sid);
        }
      } catch (e) {
        // loud-sink: ONE log line per process on poller failure, not a stream
        if (!nurseErrLogged) { nurseErrLogged = true; logEvent({ action: "nurse-poller-error", error: String(e).slice(0, 200) }); }
      }
    }, NURSE_TICK_MS);
    nursePoller.unref?.();

    // ── outbound scrubber + image cap ────────────────────────────────────────
    // V1's single `experimental.chat.messages.transform` fired on every LLM
    // call. V2 splits that into per-request-kind hooks, so register every kind
    // that carries `messages`. `context` is the agent loop.
    const scrub = (event) => {
      try {
        const msgs = event?.messages;
        if (!Array.isArray(msgs) || !msgs.length) return;
        // One-time proof-of-life + shape census per process: after a restart
        // this MUST appear in watchdog.jsonl — absence means the hook never
        // fired (silent-plugin lesson). Also answers "do reasoning/tool parts
        // even reach this layer?" with live data.
        if (!transformSeen) {
          transformSeen = true;
          const roles = {}, types = {};
          for (const m of msgs) {
            const r = String(m?.role ?? m?.info?.role ?? "?");
            roles[r] = (roles[r] ?? 0) + 1;
            for (const pt of (Array.isArray(m?.content) ? m.content : Array.isArray(m?.parts) ? m.parts : [])) {
              const k = String(pt?.type ?? "?");
              types[k] = (types[k] ?? 0) + 1;
            }
          }
          logEvent({ action: "transform-hook-live", messages: msgs.length, roles, partTypes: types,
                     sample: JSON.stringify(msgs[msgs.length - 1] ?? msgs[0] ?? null)?.slice(0, 1200) });
        }
        const n = scrubOutbound(msgs);
        if (n) logEvent({ action: "scrubbed-outbound-bangs", parts: n });
        const elided = capImages(msgs);
        if (elided) logEvent({ action: "capped-outbound-images", elided, cap: IMAGE_CAP });
      } catch { /* fail open */ }
    };
    for (const kind of ["context", "compaction", "generate", "title"]) {
      await ctx.session.hook(kind, scrub);
    }

    // ── session.idle (TUI) ───────────────────────────────────────────────────
    // V1 also had a `chat.message` path for assistant final rows, which never
    // fired under the Desktop process anyway (established 2026-10-05). V2 has
    // no assistant-message hook — its `prompt` hook is user-input admission —
    // so the 45s poller above is the primary Desktop trigger.
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ types: ["session.idle"], signal: controller.signal })) {
          if (ev?.type !== "session.idle") continue;
          const props = ev?.properties;
          await nurseSweep(client, props?.sessionID ?? props?.info?.id);
        }
      } catch { /* aborted or transport error — fail open */ }
    })();

    return () => { controller.abort(); clearInterval(nursePoller); };
  },
};

// ── the nurse sweep: context sentinel + degenerate/transport retry ──────────
// Shared by the session.idle path (TUI) and the chat.message path (Desktop);
// both feed the LAST assistant row of the session.
async function nurseSweep(client, sid) {
  try {
    if (!sid) return;
    // v1.4: child (task/subagent) sessions are IN scope. A provider timeout
    // aborts a subagent mid-task exactly like the main session, and the child
    // session's preserved state means a resume-push continues it from where it
    // stopped instead of discarding the work (operator ask 2026-10-11).
    const parentSid = await parentOf(client, sid);
    const probe = await lastAssistantInfo(client, sid);
    // In-flight guard (fix 2, 2026-10-28): when the NEWEST row is a user turn,
    // a request is still running. Retrying now queues a second prompt behind
    // the live one, which reads as a session stuck "working" forever. Leave it
    // to the poller: the retry fires on the first sweep after the turn ends.
    if (probe?.lastRole === "user") return;
    if (!probe?.info) return;
    const { info, parts } = probe;
    const W = sws(sid);

    // ── context sentinel: bands follow the SESSION model's real ceiling ──
    const total = Number(info?.tokens?.total ?? 0);
    if (total > 0) {
      const lim = contextLimitFor(info?.providerID, info?.modelID);
      const band = total >= lim * 0.95 ? "critical" : total >= lim * 0.85 ? "warn" : "ok";
      if (band !== W.band) {
        W.band = band; saveState();
        if (band !== "ok") {
          await toast(client, "Context sentinel",
            `${String(sid).slice(0, 12)}… at ~${total.toLocaleString()} / ~${lim.toLocaleString()} tokens (${info?.modelID ?? "?"}) — ${band === "critical" ? "compact NOW" : "plan a compaction soon"}.`,
            band === "critical" ? "error" : "warning");
          logEvent({ session: sid, action: "context-pressure", band, tokens: total, limit: lim, model: info?.modelID });
        }
      }
    }

    // ── degenerate / transport-abort nurse ──
    const kind = degenerateKind(info, parts) || transportErrorKind(info);
    if (!kind) {
      // healthy last turn clears the streak AND the transport-timeout backoff
      if (W.runs || W.stoodDown || W.timeoutRuns) {
        W.runs = 0; W.stoodDown = false; W.timeoutRuns = 0; W.lastTimeoutAt = 0; W.lastBackoffMid = "";
        saveState();
      }
      // Child-recovery relay: if a previous sweep RESUMED this child after a
      // transport abort and the child has since produced a NEW healthy final
      // row, hand its answer to the parent session so the task isn't re-run
      // (the parent's task-tool call already consumed the aborted/errored
      // result; without this the parent would redo or abandon the work).
      if (W.childResume && info?.id && info.id !== W.childResume.erroredMid
          && (info?.time?.completed || info?.finish)) {   // recovery turn FINAL, not mid-stream
        const erroredMid = W.childResume.erroredMid;
        W.childResume = null; saveState();
        if (parentSid) {
          const finalText = (parts ?? [])
            .filter((q) => q?.type === "text").map((q) => q?.text ?? "").join("\n").trim();
          const excerpt = finalText.length > 1800 ? "…" + finalText.slice(-1800) : finalText;
          await client.session.prompt({ path: { id: parentSid }, body: { parts: [{ type: "text", text:
            `${SENTINEL} Cross-session notice: your subagent (session ${sid}) was aborted mid-work by a provider ` +
            `transport timeout and was automatically RESUMED to completion — you do not need to re-spawn it. ` +
            `Its final answer:\n\n${excerpt || "(subagent produced no final text)"}` +
            `\n\nIf you already re-did that work or no longer need the result, ignore this and continue.` }] } }).catch(() => {});
          logEvent({ session: parentSid, action: "child-resume-notified", child: sid, erroredMid });
        }
      }
      return;
    }
    const completedMs = Number(info?.time?.completed ?? info?.time?.created ?? 0);
    if (completedMs && Date.now() - completedMs > 5 * 60 * 1000) return;   // ancient history
    if (!info?.id || W.lastDegenMid === info.id) return;                   // dedup per message
    // Provider-timeout backoff (fix 2, 2026-10-28): a wedged provider can time
    // out the retry itself in seconds, and pushing again immediately turns the
    // watchdog into a hot retry loop. Defer on a 60s -> 15min exponential
    // ladder; the 45s poller re-enters this sweep, so the retry is delayed,
    // never dropped. Degenerate-stub retries stay unlimited and un-delayed.
    if (kind === "provider-timeout") {
      const attempts = W.timeoutRuns ?? 0;
      if (attempts > 0 && W.lastTimeoutAt) {
        const waitMs = Math.min(60_000 * 2 ** (attempts - 1), 15 * 60 * 1000);
        if (Date.now() - W.lastTimeoutAt < waitMs) {
          if (W.lastBackoffMid !== info.id) {
            W.lastBackoffMid = info.id; saveState();
            logEvent({ session: sid, action: "timeout-backoff-deferred", mid: info.id,
                       attempts, waitMs, model: `${info?.providerID ?? "?"}/${info?.modelID ?? "?"}` });
          }
          return;   // no lastDegenMid write: this row retries once the wait ends
        }
      }
      W.timeoutRuns = attempts + 1;
      W.lastTimeoutAt = Date.now();
    }
    W.lastDegenMid = info.id; W.runs = (W.runs ?? 0) + 1; saveState();
    logEvent({ session: sid, action: "degenerate-detected", kind, mid: info.id, runs: W.runs,
               model: `${info?.providerID ?? "?"}/${info?.modelID ?? "?"}`, tokens: total || null,
               child: Boolean(parentSid) });
    // UNLIMITED retries (operator directive 2026-10-08): the kimi backend
    // quantization degeneration is intermittent — fight through it, never
    // stand down; provider transport timeouts get the same treatment
    // (2026-10-09: long generations aborted mid-stream killed the turn).
    // Toasts throttle to runs===3 then every 25 so a bad hour doesn't spam.
    if (W.runs === 3 || W.runs % 25 === 0) {
      await toast(client, `Watchdog: ${W.runs} failed turns`,
        `${info?.modelID ?? "model"} keeps failing (${kind}). Auto-retry continues (unlimited). If this persists very long, switch provider or compact.`,
        W.runs >= 25 ? "error" : "warning");
      logEvent({ session: sid, action: "nurse-streak-notice", runs: W.runs });
    }
    const why = kind === "provider-timeout"
      ? `the provider aborted the request mid-generation with a transport timeout ("The operation was aborted due to timeout" — a server-side/network artifact, NOT your context or your input; long generations trip it intermittently)`
      : `the provider returned a degenerate reply (${kind} — a server-side backend-quantization artifact this endpoint shows intermittently; NOT your context or your input)`;
    const resumeHint = parentSid
      ? ` You are a subagent mid-task: do NOT restart your assignment from scratch — every tool call and file edit ` +
        `you already made is applied and visible. Check the current state, then continue from exactly where the ` +
        `aborted step stopped.`
      : "";
    await client.session.prompt({ path: { id: sid }, body: { parts: [{ type: "text", text:
      `${SENTINEL} The previous turn failed: ${why}.${resumeHint} ` +
      `Retry your last step now. The watchdog re-issues this retry automatically until a healthy reply lands — just try again.` }] } }).catch(() => {});
    if (parentSid) { W.childResume = { erroredMid: info.id }; saveState(); }
    logEvent({ session: sid, action: "nurse-retry-pushed", runs: W.runs, kind, child: Boolean(parentSid) });
  } catch { /* fail open */ }
}
