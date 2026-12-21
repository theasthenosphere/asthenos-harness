/**
 * asthenos-autopilot.js — HOT-RELOAD DISPATCHER for the autopilot core.
 *
 * Originally written 2026-09-27 against the V1 plugin API. Migrated to the
 * OpenCode V2 plugin API 2026-11-15.
 *
 * Why a dispatcher at all: V1 registered plugin hooks once at process start and
 * never reloaded them (the restart-coupling debt — source edits were invisible
 * until an app restart, so "fixed on disk" and "running" silently diverged).
 * This file stays registered and FORWARDS every hook call to the live delegate,
 * dynamically re-imported from ../cores/asthenos-autopilot.core.js whenever that
 * file's mtime changes. Editing the core takes effect on the next watched tick.
 *
 * V2 keeps that mechanism intact: `setup` imports the core with a cache-busting
 * query, exactly as before. What changed is the SHAPE of the calls in and out —
 * handled by the adapters below, so the 1,840-line core is untouched.
 *
 * V1 -> V2 hook mapping:
 *   chat.params                        -> ctx.session.hook("context")
 *   experimental.chat.system.transform  -> ctx.session.hook("context")   (event.system)
 *   chat.message (USER arm only)        -> ctx.session.hook("prompt")    (V2 has no assistant-message hook;
 *                                          v3.9 already moved assistant-final handling onto message.updated)
 *   tool.execute.before/after           -> ctx.tool.hook("execute.before"/"execute.after")
 *   event                               -> ctx.event.subscribe({ types: [...] })
 *   tool map                            -> ctx.tool.transform
 *   config                              -> ctx.provider.list(), applied once at setup
 *   dispose                             -> cleanup returned by setup
 *
 * DELIBERATE CHANGES (decisions recorded 2026-11-15):
 *   * experimental.session.compacting is NO LONGER FORWARDED. The compaction
 *     continuity anchor now lands in `session.instructions.entry` (Path A):
 *     it is not part of history, so compaction cannot summarise it away — which
 *     was the failure mode the V1 hook only ever biased against. Two guards:
 *       (1) only written when the core's own `targetsSession` gate produces an
 *           anchor (an empty anchor means "not targeted" -> entry is REMOVED),
 *       (2) removal on disarm/stand-down, so a stale directive cannot outlive
 *           the arming.
 *   * experimental.compaction.autocontinue is DROPPED. Its only job was to
 *     disable OpenCode's built-in post-compaction "Continue if you have next
 *     steps" driver. That string and the identifier are ABSENT from the 2.3.0
 *     binary (grep: 0 matches for both), so there is no second driver left to
 *     disable. EMPIRICAL TEST STILL OWED after restart: force a compaction via
 *     POST /api/session/{id}/compact, read session.context(), and confirm no
 *     synthetic user turn matches /Continue if you have next steps/. If one
 *     appears, re-add the guard through the `prompt` hook (rewrite/neutralise at
 *     admission — V2 has no `enabled` flag to flip).
 *
 * Safety rules (unchanged):
 *  - a reload that fails to parse/instantiate keeps the OLD delegate running;
 *  - the old delegate's dispose() runs before the swap (no duplicate pollers);
 *  - every (re)load is journaled in plugin-loads.jsonl with the core's sha256;
 *  - the core file lives OUTSIDE the plugin dir on purpose: the plugin dir is
 *    auto-scanned and a second copy would double-instantiate.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, readdirSync, appendFileSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// V2 layout: this file is plugins/<name>/index.js, so the core is two levels up.
const CORE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "cores", "asthenos-autopilot.core.js");
const MARKER = `${process.env.HOME}/.local/share/asthenos/harness/plugin-loads.jsonl`;
const ANCHOR_KEY = "asthenos-autopilot-anchor";
// Module scope: reload() runs at boot, BEFORE setup's later const declarations,
// so anything it touches must already exist (a `const AUTO_DIR` further down
// threw "Cannot access 'AUTO_DIR' before initialization" on every boot reload).
const AUTO_DIR = `${process.env.HOME}/.local/share/asthenos/autopilot`;

function mark(obj) {
  try {
    mkdirSync(dirname(MARKER), { recursive: true });
    appendFileSync(MARKER, JSON.stringify({ ts: new Date().toISOString(), plugin: "asthenos-autopilot", api: "v2", hot: true, pid: process.pid, ...obj }) + "\n");
  } catch {}
}

/**
 * V2 plugin context -> V1-shaped client the core already understands.
 * The core calls client.<domain>.<method>({ path: { id }, body, query }); V2
 * uses { sessionID } and `text`. Methods with no V2 equivalent degrade
 * quietly — every call site in the core is optional-chained or fail-open.
 */
function makeClient(ctx, runState) {
  const session = {
    async get({ path: p } = {}) {
      return ctx.session.get({ sessionID: p?.id });
    },
    async list() {
      const res = await ctx.session.list({});
      return res?.data ?? res?.items ?? res ?? [];
    },
    // V2 returns a discriminated union: {type:"user"|"assistant"|"idle"|…}.
    // The core expects V1's { info:{role,time,tokens,finish,error,…}, parts[] }.
    // Without this translation every message gate read role=undefined and the
    // push deferred forever ("newest message is a user row").
    async messages({ path: p, query: q } = {}) {
      const sid = p?.id;
      const limit = Number(q?.limit ?? 0) || 0;
      const list = await ctx.session.context({ sessionID: sid });
      const arr = Array.isArray(list) ? list : (list?.data ?? []);
      const out = [];
      for (const m of arr) {
        if (!m || typeof m !== "object") continue;
        if (m.type === "assistant") {
          out.push({
            info: {
              id: m.id,
              role: "assistant",
              sessionID: sid,
              time: m.time,
              finish: m.finish,
              tokens: m.tokens,
              error: m.error,
              cost: m.cost,
              modelID: m.model?.id,
              providerID: m.model?.providerID,
            },
            parts: Array.isArray(m.content) ? m.content : [],
          });
        } else if (m.type === "user") {
          out.push({
            info: { id: m.id, role: "user", sessionID: sid, time: m.time },
            parts: [{ type: "text", text: typeof m.text === "string" ? m.text : "" }],
          });
        }
        // idle / agent-switched / model-switched / etc are markers, not messages.
      }
      // Honour the caller's window. Every call site asks for the last 4/8/10/12
      // rows; returning the full history made scanFinals() re-process every
      // historical final on each tick, re-inflating the talk-only counter right
      // after an operator reset and standing the loop down spuriously.
      return limit > 0 ? out.slice(-limit) : out;
    },
    async prompt({ path: p, body } = {}) {
      const text = (body?.parts ?? [])
        .filter((q) => q?.type === "text" && typeof q.text === "string")
        .map((q) => q.text)
        .join("\n");
      if (!text) return;
      return ctx.session.prompt({ sessionID: p?.id, text });
    },
    async summarize({ path: p } = {}) {
      return ctx.session.compact({ sessionID: p?.id });
    },
    // V2 has no session.status(). Report what we actually OBSERVED:
    //   idle — a real session.idle was seen and no busy event since
    //   busy — a busy event within the last 5 minutes
    // Returning `{}` here made the core fall back to its 10-minute
    // "recently-busy" rule, so every turn ended with a ten-minute silence before
    // the next push. Idle must be reported explicitly.
    async status() {
      const out = {};
      const now = Date.now();
      for (const [sid, v] of runState) {
        if (v?.type === "busy") {
          if (now - (v.at ?? 0) < 300_000) out[sid] = { type: "busy" };
        } else if (v?.type === "idle") {
          out[sid] = { type: "idle" };
        }
      }
      return out;
    },
    async todo() {
      return [];
    },
  };
  return { session };
}

export default {
  id: "asthenos-autopilot",

  async setup(ctx) {
    // ── singleton takeover, ALL instances ────────────────────────────────────
    // The plugin array entry, the global auto-scan, and every file save can each
    // evaluate this module. Disposing only the *last* instance left orphans:
    // any setup disposed while still awaiting (its dispose was a no-op then)
    // went on to build a core + poller. Observed 2026-11-16: **309 live pollers**
    // in one process -> 20 pushes in four seconds, mid tool flight.
    // A process-wide registry makes takeover exhaustive and observable.
    const REG = (globalThis.__asthenosAutopilotReg ??= new Set());
    const BY_DIR = (globalThis.__asthenosAutopilotByDir ??= new Map());
    const directory = ctx.location?.directory ?? process.cwd();
    const dirKey = String(directory || "");
    const preferAsthenos = (d) => /(?:^|\/)Asthenosphere(?:\/|$)/.test(String(d || ""));
    const pickLeader = () => {
      const live = [...REG].filter((inst) => inst && !inst.disposed);
      return live.find((inst) => preferAsthenos(inst.directory)) ?? live[live.length - 1] ?? null;
    };

    let reaped = 0;
    const prevSameDir = BY_DIR.get(dirKey);
    if (prevSameDir) {
      try { prevSameDir?.dispose?.(); } catch {}
      try { REG.delete(prevSameDir); } catch {}
      BY_DIR.delete(dirKey);
      reaped++;
    }
    for (const inst of [...REG]) {
      if (inst?.disposed) {
        try { REG.delete(inst); } catch {}
      }
    }

    let delegate = null;          // current hook object from the core
    let coreMtime = 0;
    let loading = false;
    let controller = null;        // event-bus abort handle
    let compactTimer = null;      // store-driven compaction timer
    let coreWatcher = null;       // a setInterval handle (see :310), NOT an FSWatcher — it
                                  // must stay referenced or it can be GC'd and silently stop
                                  // polling for core edits (observed 2026-11-17).

    // Disposal must work from the moment setup starts. It used to be a no-op
    // until the end of setup, so overlapping setups all survived.
    const self = {
      directory: dirKey,
      disposed: false,
      dispose: () => {
        self.disposed = true;
        try { REG.delete(self); } catch {}
        try { if (BY_DIR.get(dirKey) === self) BY_DIR.delete(dirKey); } catch {}
        try { controller?.abort(); } catch {}
        try { if (compactTimer) clearInterval(compactTimer); } catch {}
        // coreWatcher is assigned a setInterval at :310, NOT an FSWatcher, so `.close?.()`
        // was a silent no-op and the interval survived disposal forever (guarded inert by
        // self.disposed). clearInterval is the correct teardown (carbon's catch).
        try { if (coreWatcher) clearInterval(coreWatcher); } catch {}
        try { delegate?.dispose?.(); } catch {}
      },
    };
    REG.add(self);
    BY_DIR.set(dirKey, self);
    const curHot = globalThis.__asthenosAutopilotHot;
    if (!curHot || curHot.disposed || (preferAsthenos(dirKey) && !preferAsthenos(curHot.directory))) {
      globalThis.__asthenosAutopilotHot = self;
    }
    mark({
      action: "takeover-all",
      directory: dirKey,
      reaped,
      live: REG.size,
      leader: globalThis.__asthenosAutopilotHot?.directory ?? null,
    });

    const runState = new Map(); // sid -> {type:"idle"|"busy", at} (feeds client.session.status)
    const client = makeClient(ctx, runState);

    const call = (key) => async (input, output) => {
      const d = delegate;
      const fn = d?.[key];
      if (typeof fn !== "function") return undefined;
      return fn.call(d, input, output);
    };

    async function reload(why) {
      if (loading || self.disposed) return;
      loading = true;
      try {
        const stMtime = existsSync(CORE) ? Number(statSync(CORE).mtimeMs) : 0;
        if (!stMtime || stMtime === coreMtime) return;
        const src = readFileSync(CORE, "utf8");
        const sha = createHash("sha256").update(src).digest("hex").slice(0, 16);
        // The host's ESM loader caches a dynamic import even with a ?t= query:
        // the factory kept running the FIRST-loaded source while this marker
        // reported the new sha (observed 2026-11-17 — a newly added `resetState`
        // hook never appeared in Object.keys(next)). A content-addressed COPY
        // makes a changed core a genuinely new module every time.
        const staged = `${AUTO_DIR}/.core-${sha}.mjs`;
        if (!existsSync(staged)) writeFileSync(staged, src);
        const mod = await import(pathToFileURL(staged).href);
        if (typeof mod?.default !== "function") throw new Error("core has no default factory");
        const next = await mod.default({ client, directory, isActive: () => !self.disposed && globalThis.__asthenosAutopilotHot === self });
        if (!next || typeof next !== "object") throw new Error("core factory returned no hook object");
        // This instance may have been superseded while the import/factory was
        // awaiting. Never install (or leave running) a delegate we no longer own.
        if (self.disposed || BY_DIR.get(dirKey) !== self) { try { next?.dispose?.(); } catch {} return; }
        const prev = delegate;
        delegate = next;
        coreMtime = stMtime;
        try { prev?.dispose?.(); } catch (e) { mark({ action: "dispose-error", reason: String(e).slice(0, 120) }); }
        mark({ action: "hot-load", why, sha, hooks: Object.keys(next).join(",") });
        // Prune superseded staged copies (keep only the one now running).
        try {
          for (const f of readdirSync(AUTO_DIR)) {
            if (f.startsWith(".core-") && f.endsWith(".mjs") && f !== `.core-${sha}.mjs`) {
              try { unlinkSync(`${AUTO_DIR}/${f}`); } catch {}
            }
          }
        } catch { /* pruning is best-effort */ }
        // Operator reset request, applied AFTER the old delegate is gone so a
        // late saveLoop from it cannot resurrect the state we just cleared.
        try {
          const rp = `${AUTO_DIR}/reset-request`;
          if (existsSync(rp)) {
            const raw = readFileSync(rp, "utf8").trim();
            let sid = "";
            try { sid = String(JSON.parse(raw)?.session ?? "") } catch { sid = raw }
            const n = delegate?.resetState?.(sid || "*");
            unlinkSync(rp);
            mark({ action: "reset-applied", sessionID: sid || "*", sessions: n ?? null });
          }
        } catch (e) {
          mark({ action: "reset-request-failed", reason: String(e?.message ?? e).slice(0, 140) });
        }
        await applyProviderPool();
      } catch (e) {
        mark({ action: "hot-load-failed", why, reason: String(e).slice(0, 200) });   // old delegate keeps running
      } finally {
        loading = false;
      }
    }

    // V1 passed the whole config object to the `config` hook; the core only
    // reads Object.keys(cfg.provider). Rebuild that from the live catalog.
    async function applyProviderPool() {
      try {
        const res = await ctx.provider.list();
        const list = res?.data ?? res ?? [];
        const provider = {};
        for (const p of Array.isArray(list) ? list : []) {
          const id = p?.id ?? p?.providerID ?? p?.info?.id;
          if (id) provider[id] = {};
        }
        await call("config")({ provider });
      } catch { /* keep the core's default pool */ }
    }

    await reload("boot");
    if (self.disposed) { try { delegate?.dispose?.(); } catch {} return {}; }

    // Core hot-reload: mtime POLL, not fs.watch. `watch()` never delivered a
    // core edit in this host (verified 2026-11-17: touch changed mtime, no event
    // for minutes, while the plugin's own host reload worked), so a 3 s stat is
    // the reliable primitive. It also self-debounces bursts of saves.
    try {
      coreWatcher = setInterval(() => {
        if (self.disposed) return;
        try {
          const m = Number(statSync(CORE).mtimeMs);
          if (m && m !== coreMtime) reload("mtime-poll").catch(() => {});
        } catch { /* file momentarily missing during a save */ }
      }, 3000);
      coreWatcher.unref?.();
    } catch (e) { mark({ action: "watch-unavailable", reason: String(e).slice(0, 120) }); }

    // ── continuity anchor (Path A) ────────────────────────────────────────────
    // Reuse the core's own anchor builder by calling its V1 compacting hook with
    // a throwaway sink — no core changes, and both guards fall out naturally:
    // the core only emits an anchor for TARGETED sessions, so an empty sink
    // means "not targeted / disarmed" and the entry is removed.
    async function refreshAnchor(sid) {
      try {
        if (!sid) return;
        const d = delegate;
        const fn = d?.["experimental.session.compacting"];
        if (typeof fn !== "function") return;
        const sink = { context: [] };
        await fn.call(d, { sessionID: sid }, sink);
        const value = (sink.context ?? []).filter((s) => typeof s === "string" && s.trim()).join("\n");
        const entry = ctx.session?.instructions?.entry;
        if (!entry?.put || !entry?.remove) return;   // experimental API absent -> no anchor, no crash
        if (value) await entry.put({ sessionID: sid, key: ANCHOR_KEY, value });
        else await entry.remove({ sessionID: sid, key: ANCHOR_KEY });
      } catch { /* fail open: the anchor is advisory, never a safety boundary */ }
    }

    // ── hooks ─────────────────────────────────────────────────────────────────
    await ctx.session.hook("context", async (event) => {
      const model = { providerID: event?.model?.providerID, modelID: event?.model?.id };
      try {
        await call("chat.params")({ sessionID: event?.sessionID, agent: event?.agent, model });
        const sink = { system: [] };
        await call("experimental.chat.system.transform")(
          { sessionID: event?.sessionID, agent: event?.agent, model }, sink);
        for (const line of sink.system ?? []) {
          if (typeof line === "string" && line.trim() && Array.isArray(event.system)) {
            event.system.push({ type: "text", text: line });
          }
        }
      } catch { /* fail open */ }
    });

    await ctx.session.hook("prompt", async (event) => {
      const sid = event?.sessionID;
      const text = event?.prompt?.text ?? "";
      try {
        // USER arm only — the core's assistant arm is dead weight in V2 (no
        // assistant-message hook) and was already superseded by message.updated.
        await call("chat.message")(
          { sessionID: sid, role: "user" },
          { message: { role: "user", sessionID: sid }, parts: [{ type: "text", text }] },
        );
      } catch { /* fail open */ }
      await refreshAnchor(sid);
    });

    await ctx.tool.hook("execute.before", async (event) => {
      try { await call("tool.execute.before")({ sessionID: event?.sessionID, tool: event?.tool }); } catch {}
    });

    await ctx.tool.hook("execute.after", async (event) => {
      try { await call("tool.execute.after")({ sessionID: event?.sessionID, tool: event?.tool }); } catch {}
    });

    // ── custom tools ──────────────────────────────────────────────────────────
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "autopilot_done",
        description:
          "AUTOPILOT PROTOCOL: call when the CURRENT queue item is verifiably complete. " +
          "evidence: what you ran/verified (commands, tests, files) — REQUIRED, min 20 chars with a verification verb or artifact.",
        input: {
          type: "object",
          properties: { evidence: { type: "string", description: "what you ran and verified to complete the item" } },
          required: ["evidence"],
          additionalProperties: false,
        },
        execute: async (args, context) => {
          const d = delegate;
          const r = await d?.tool?.autopilot_done?.execute(args, { sessionID: context?.sessionID });
          return { content: typeof r === "string" ? r : String(r ?? "") };
        },
      });

      editor.add({
        name: "autopilot_blocked",
        description:
          "AUTOPILOT PROTOCOL: call when genuinely blocked on the operator; needs: the concrete input/decision you require.",
        input: {
          type: "object",
          properties: { needs: { type: "string", description: "the concrete need from the operator" } },
          required: ["needs"],
          additionalProperties: false,
        },
        execute: async (args, context) => {
          const d = delegate;
          const r = await d?.tool?.autopilot_blocked?.execute(args, { sessionID: context?.sessionID });
          return { content: typeof r === "string" ? r : String(r ?? "") };
        },
      });

      editor.add({
        name: "autopilot_compact",
        description:
          "AUTOPILOT: compact this session now and continue afterwards. Use it whenever continuing in the current " +
          "context is worse than starting from a summary — context is filling, a clear task boundary arrived, or " +
          "you are about to switch workstreams. Compaction runs at the next step boundary; autopilot resumes the " +
          "loop (pushing the next continuation) once it completes.",
        input: {
          type: "object",
          properties: {
            reason: { type: "string", description: "why a fresh context beats continuing here (optional)" },
          },
          additionalProperties: false,
        },
        execute: async (args, context) => {
          const sid = context?.sessionID
          if (!sid) return { content: "no session context" }
          const reason = String(args?.reason ?? "").slice(0, 200)
          compacting.set(sid, { at: Date.now() })
          mark({ action: "model-requested-compact", sessionID: sid, ratio: Number(pressureRatio(sid).toFixed(3)), reason })
          try {
            await ctx.session.compact({ sessionID: sid })
            return { content: "compaction admitted — autopilot will resume the loop when it completes." }
          } catch (e) {
            compacting.delete(sid)
            return { content: "compact failed: " + String(e?.message ?? e) }
          }
        },
      });

      editor.add({
        name: "autopilot_probe",
        description: "Diagnostic: show what the autopilot adapter returns as the session's messages (roles, order, completion) so push-gate decisions are debuggable.",
        input: {
          type: "object",
          properties: { sessionID: { type: "string" } },
          required: ["sessionID"],
          additionalProperties: false,
        },
        execute: async (args) => {
          const sid = String(args?.sessionID ?? "").trim()
          if (!sid) return { content: "no sessionID" }
          try {
            const list = await ctx.session.context({ sessionID: sid })
            const arr = Array.isArray(list) ? list : (list?.data ?? [])
            const last = arr[arr.length - 1]
            return { content: JSON.stringify({ count: arr.length, keys: last && typeof last === "object" ? Object.keys(last) : null, sample: JSON.stringify(last).slice(0, 1200) }, null, 2) }
          } catch (e) {
            return { content: "probe failed: " + String(e?.message ?? e) }
          }
        },
      });

      editor.add({
        name: "autopilot_recover",
        description:
          "Send a CORRECTION push to an armed session: tells it to discard stale objectives (e.g. another " +
          "workstream's queue that leaked into its pushes) and resume its own scope. Refuses unless the target is " +
          "in the autopilot `enabled` set and has a scope file, so it can only touch sessions the operator armed.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "target session id (must be armed and scoped)" },
            note: { type: "string", description: "optional operator note appended to the correction" },
            compact: { type: "boolean", description: "compact the session after sending, so stale objectives leave the working context" },
          },
          required: ["sessionID"],
          additionalProperties: false,
        },
        execute: async (args) => {
          const sid = String(args?.sessionID ?? "").trim()
          if (!sid) return { content: "no sessionID" }
          if (!armedFor(sid)) {
            return { content: `refused: ${sid} is not in the armed set (see ${AUTO_DIR}/enabled)` }
          }
          const scopePath = `${AUTO_DIR}/scopes/${sid}.md`
          let scope = ""
          try { scope = readFileSync(scopePath, "utf8").trim() } catch {}
          if (!scope) return { content: `refused: no scope file at ${scopePath}` }

          const note = String(args?.note ?? "").trim()
          const text =
            `[autopilot recovery] Correction from the operator's maintenance session.\n\n` +
            `STOP treating the previous autopilot pushes as your assignment. They carried another\n` +
            `workstream's queue because the push builder injected the global queue into a scoped\n` +
            `session. That bug is fixed.\n\n` +
            `Your actual scope is:\n${scope.slice(0, 3000)}\n\n` +
            `Discard any queued objectives from other workstreams (UBELoER / OS / kernel / compiler)\n` +
            `that appeared in earlier pushes. Do not work them. Resume only the scope above. If it is\n` +
            `genuinely blocked, call autopilot_blocked with the concrete need.` +
            (note ? `\n\nOperator note: ${note}` : "")

          mark({ action: "recovery-push", sessionID: sid, scopeChars: scope.length, note: note.slice(0, 120) })
          try {
            await ctx.session.prompt({ sessionID: sid, text })
          } catch (e) {
            return { content: "recovery push failed: " + String(e?.message ?? e) }
          }
          if (args?.compact === true) {
            try {
              compacting.set(sid, { at: Date.now() })
              await ctx.session.compact({ sessionID: sid })
              mark({ action: "recovery-compact", sessionID: sid })
              return { content: `recovery push sent to ${sid} and compaction admitted — the stale context will be summarised away.` }
            } catch (e) {
              compacting.delete(sid)
              return { content: `recovery push sent to ${sid}, but compaction failed: ${String(e?.message ?? e)}` }
            }
          }
          return { content: `recovery push sent to ${sid} (${scope.length} chars of scope carried).` }
        },
      });
    });

    // ── smart compact ─────────────────────────────────────────────────────────
    // Two triggers, one resume path:
    //   auto   — at `session.idle`, if armed and context >= compact_at (0.80)
    //   manual — the model calls autopilot_compact at any level (e.g. 70%) when
    //            it judges a fresh context is better than continuing
    // Either way the push is deferred until `session.compaction.ended`, then the
    // normal idle path resumes the loop.
    const COMPACT_DEFAULT = 0.8
    const COMPACT_STALL_MS = 5 * 60 * 1000
    const compacting = new Map() // sid -> { at }
    const pressure = new Map() // sid -> { tokens, model }


    function readArming() {
      try {
        if (existsSync(`${AUTO_DIR}/paused`)) return null
        if (!existsSync(`${AUTO_DIR}/enabled`)) return null
        const raw = readFileSync(`${AUTO_DIR}/enabled`, "utf8").trim()
        return raw.startsWith("{") ? JSON.parse(raw) : {}
      } catch {
        return null
      }
    }

    function armedFor(sid) {
      const cfg = readArming()
      if (!cfg) return false
      const t = cfg.session
      if (!t) return true
      const arr = Array.isArray(t) ? t : [t]
      return arr.some((p) => p && String(sid).startsWith(String(p)))
    }

    function compactAt() {
      const cfg = readArming()
      const v = Number(cfg?.compact_at)
      // Floor 0.05: a 1M-token model at 10% is already 100k tokens, so 5% is a
      // legitimate operator choice (and the only way to exercise the gate on a
      // large-context model without waiting for a full window).
      return Number.isFinite(v) && v >= 0.05 && v < 1 ? v : COMPACT_DEFAULT
    }

    function contextLimit(providerID, modelID) {
      try {
        const d = JSON.parse(readFileSync(`${process.env.HOME}/.cache/opencode/models.json`, "utf8"))
        const lim = d?.[providerID]?.models?.[modelID]?.limit?.context
        return Number.isFinite(lim) && lim > 8192 ? lim : 0
      } catch {
        return 0
      }
    }

    function pressureRatio(sid) {
      const p = pressure.get(sid)
      if (!p?.tokens) return 0
      const tk = p.tokens
      // V2 TokenUsageInfo = { input, output, reasoning, cache:{read,write} }.
      // `input` EXCLUDES cached prompt tokens, so the real prompt size is
      // input + cache.read (plus this step's output, which joins the history).
      // Using input+output alone understated 71.7k as 12k on a 1M model.
      const used =
        Number(tk.total ?? 0) ||
        Number(tk.input ?? 0) + Number(tk.cache?.read ?? 0) + Number(tk.output ?? 0)
      // Model.Ref may carry `id` or `modelID` depending on the producer.
      const lim = contextLimit(p.model?.providerID, p.model?.id ?? p.model?.modelID)
      if (!lim || !used) return 0
      return used / lim
    }

    async function triggerCompact(sid) {
      const ratio = pressureRatio(sid)
      compacting.set(sid, { at: Date.now() })
      mark({ action: "compact-trigger", sessionID: sid, ratio: Number(ratio.toFixed(3)), at: compactAt() })
      try {
        await ctx.session.compact({ sessionID: sid })
      } catch (e) {
        compacting.delete(sid)
        mark({ action: "compact-trigger-failed", sessionID: sid, error: String(e?.message ?? e).slice(0, 160) })
      }
    }

    // Which event types does this host actually deliver? The core's idle path
    // never fired once in 30 arms ("missed-event idle" every time), so the
    // event vocabulary cannot be assumed. Log once per type per process.
    const seenTypes = new Set()

    // V2 events carry `data` (not `properties`) and use a different vocabulary:
    //   session.execution.failed -> session.error
    //   session.step.ended       -> message.updated (assistant final: finish+tokens)
    //   session.step.failed      -> message.updated (with error)
    //   text/reasoning/tool churn-> message.updated with empty info (stamps busy;
    //                               the core stamps _lastBusyAt before role checks)
    // Translating to the V1 shapes means the core's state machine, push gate and
    // nurse keep working unchanged.
    const BUSY = new Set([
      "session.step.started", "session.step.first-token", "session.step.streamed",
      "session.text.started", "session.text.delta", "session.text.ended",
      "session.reasoning.started", "session.reasoning.delta", "session.reasoning.ended",
      "session.tool.input.started", "session.tool.input.ended",
      "session.tool.called", "session.tool.progress",
    ]);

    function toV1(ev) {
      const d = ev?.data ?? {};
      const t = ev?.type;
      if (t === "session.idle") {
        return { type: "session.idle", properties: { sessionID: d.sessionID } };
      }
      // THE turn-end signal this host actually delivers. `session.idle` has never
      // been observed (0 in the lifecycle log all day) while execution.succeeded
      // arrives every turn. Without this mapping the core's `_lastIdleAt` never
      // advances, every later message.updated bumps `_lastBusyAt`, and the
      // push-ordering gate deadlocks as "busy-after-last-idle" forever
      // (2026-11-17: 22 minutes of silence with two deferred pushes).
      if (t === "session.execution.succeeded") {
        return { type: "session.idle", properties: { sessionID: d.sessionID } };
      }
      if (t === "session.execution.failed") {
        return { type: "session.error", properties: { sessionID: d.sessionID, error: d.error } };
      }
      if (t === "session.step.ended") {
        return { type: "message.updated", properties: { sessionID: d.sessionID, info: {
          id: d.assistantMessageID, role: "assistant", sessionID: d.sessionID,
          finish: d.finish, tokens: d.tokens,
        } } };
      }
      if (t === "session.step.failed") {
        return { type: "message.updated", properties: { sessionID: d.sessionID, info: {
          id: d.assistantMessageID, role: "assistant", sessionID: d.sessionID,
          finish: d.finish ?? "error", error: d.error, tokens: d.tokens,
        } } };
      }
      if (BUSY.has(t)) {
        return { type: "message.updated", properties: { sessionID: d.sessionID, info: {} } };
      }
      return null;
    }

    // Seed armed sessions as idle. After a reload we have no event history, and
    // without an explicit idle the core falls back to its 10-minute wait. Any
    // busy event corrects this immediately, and the probe gates still refuse a
    // push into an in-flight turn.
    try {
      const cfg = readArming();
      const t = cfg?.session;
      const arr = Array.isArray(t) ? t : t ? [t] : [];
      for (const s of arr) {
        if (s && String(s).length >= 20) runState.set(String(s), { type: "idle", at: Date.now() });
      }
    } catch { /* seeding is best-effort */ }

    // ── event bus ─────────────────────────────────────────────────────────────
    controller = new AbortController();
    if (self.disposed) { try { delegate?.dispose?.(); } catch {} return {}; }

    // ── auto-compact, store-driven ───────────────────────────────────────────
    // The original trigger rode `session.idle`, but this host's bus has never
    // been observed to deliver it (30/30 arms came from the core's poller via
    // its "missed-event idle" fallback). A compaction gate that depends on an
    // undelivered event can never fire, so the check also runs on a timer and
    // derives idle from the message store (V2 appends an explicit `idle` row at
    // turn end). Cheap: a context() read every 30 s per armed session.
    const COMPACT_POLL_MS = 30_000;
    const dryLogged = new Set();
    compactTimer = setInterval(async () => {
      try {
        const cfg = readArming();
        if (!cfg) return;
        const t = cfg.session;
        const arr = Array.isArray(t) ? t : t ? [t] : [];
        for (const raw of arr) {
          const sid = String(raw ?? "");
          if (!sid) continue;
          const c = compacting.get(sid);
          if (c) {
            if (Date.now() - (c.at ?? 0) > COMPACT_STALL_MS) compacting.delete(sid);
            else continue; // compaction in flight (or just requested)
          }
          const ratio = pressureRatio(sid);
          if (!globalThis.__apCompactProbe) {
            globalThis.__apCompactProbe = 1;
            const p = pressure.get(sid);
            mark({
              action: "compact-eval",
              sessionID: sid,
              ratio: Number(ratio.toFixed(4)),
              at: compactAt(),
              hasTokens: Boolean(p?.tokens),
              tokenKeys: p?.tokens ? Object.keys(p.tokens).join(",") : "",
              model: p?.model ? `${p.model.providerID}/${p.model.id ?? p.model.modelID}` : "",
            });
          }
          if (!ratio || ratio < compactAt()) { dryLogged.delete(sid); continue; }
          let idle = false;
          try {
            const list = await ctx.session.context({ sessionID: sid });
            const rows = Array.isArray(list) ? list : (list?.data ?? []);
            const last = rows[rows.length - 1];
            idle =
              last?.type === "idle" ||
              (last?.type === "assistant" && !!last?.time?.completed);
          } catch {
            idle = false;
          }
          if (!idle) continue;
          // `compact_dry_run: true` records the decision and does NOT compact —
          // lets the gate be verified without spending a live working context.
          if (cfg.compact_dry_run === true) {
            if (!dryLogged.has(sid)) {
              dryLogged.add(sid);
              mark({
                action: "compact-would-trigger",
                sessionID: sid,
                ratio: Number(ratio.toFixed(3)),
                at: compactAt(),
              });
            }
            continue;
          }
          await triggerCompact(sid);
        }
      } catch { /* fail open — never let the gate break the loop */ }
    }, COMPACT_POLL_MS);
    compactTimer.unref?.();

    const TYPES = [
      "session.idle", "session.execution.started", "session.execution.succeeded",
      "session.execution.failed", "session.step.started", "session.step.ended",
      "session.step.failed", "session.step.first-token", "session.step.streamed",
      "session.text.started", "session.text.delta", "session.text.ended",
      "session.reasoning.started", "session.reasoning.delta", "session.reasoning.ended",
      "session.tool.input.started", "session.tool.input.ended",
      "session.tool.called", "session.tool.progress",
      "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
    ]

    void (async () => {
      let backoff = 1000
      // Re-subscribe forever. A dropped stream used to be swallowed, leaving the
      // dispatcher event-blind — which is precisely the historical condition
      // that let pushes fire into a live generation (on a dead bus a reasoning
      // phase looks identical to an idle session).
      while (!controller.signal.aborted) {
        try {
          for await (const ev of ctx.event.subscribe({ types: TYPES, signal: controller.signal })) {
            backoff = 1000
            const sid = ev?.data?.sessionID
            let defer = false

            if (ev?.type && !seenTypes.has(ev.type)) {
              seenTypes.add(ev.type)
              mark({ action: "event-seen", type: ev.type })
            }
            // Lifecycle events are the ones the loop's correctness hinges on
            // (turn end, compaction bracketing). Log them every time — one line
            // per turn — so "did the bus deliver an idle?" is answerable.
            if (
              ev?.type === "session.idle" ||
              ev?.type === "session.execution.started" ||
              ev?.type === "session.execution.succeeded" ||
              ev?.type === "session.execution.failed" ||
              ev?.type === "session.compaction.started" ||
              ev?.type === "session.compaction.ended" ||
              ev?.type === "session.compaction.failed"
            ) {
              mark({ action: "lifecycle", type: ev.type, sessionID: ev?.data?.sessionID })
            }

            if (sid) {
              if (
                ev.type === "session.idle" ||
                ev.type === "session.execution.succeeded" ||
                ev.type === "session.execution.failed"
              ) {
                runState.set(sid, { type: "idle", at: Date.now() })
              } else if (
                ev.type === "session.execution.started" ||
                ev.type === "session.step.started" ||
                ev.type === "session.step.first-token" ||
                ev.type === "session.step.streamed" ||
                ev.type === "session.text.started" ||
                ev.type === "session.text.delta" ||
                ev.type === "session.reasoning.delta" ||
                ev.type === "session.tool.input.started" ||
                ev.type === "session.tool.called" ||
                ev.type === "session.tool.progress"
              ) {
                runState.set(sid, { type: "busy", at: Date.now() })
              }
            }

            try {
              if (ev.type === "session.step.started" && sid) {
                pressure.set(sid, { ...(pressure.get(sid) || {}), model: ev.data?.model })
              } else if (ev.type === "session.step.ended" && sid) {
                pressure.set(sid, { ...(pressure.get(sid) || {}), tokens: ev.data?.tokens })
              } else if (ev.type === "session.compaction.started" && sid) {
                compacting.set(sid, { at: Date.now() })
                defer = true
              } else if ((ev.type === "session.compaction.ended" || ev.type === "session.compaction.failed") && sid) {
                compacting.delete(sid)
                // Drop the stale pressure reading: until the next step reports
                // tokens, the old (large) value would immediately re-trigger a
                // second compaction on the resume idle.
                pressure.delete(sid)
                // Resume the loop after compaction. On failure we still resume —
                // stalling the loop is worse than continuing in a full context.
                if (armedFor(sid)) {
                  try { await call("event")({ event: { type: "session.idle", properties: { sessionID: sid } } }) } catch {}
                }
                defer = true
              } else if (ev.type === "session.idle" && sid) {
                const stalled = compacting.has(sid) && Date.now() - (compacting.get(sid)?.at ?? 0) > COMPACT_STALL_MS
                if (stalled) compacting.delete(sid)

                if (compacting.has(sid)) {
                  defer = true // compaction in flight or just requested; resume on ended
                } else if (armedFor(sid) && pressureRatio(sid) >= compactAt()) {
                  await triggerCompact(sid)
                  defer = true
                }
              }
            } catch { /* fail open */ }

            if (!defer) {
              const v1 = toV1(ev)
              if (v1) { try { await call("event")({ event: v1 }) } catch { /* fail open */ } }
            }
            if (ev?.type === "session.idle") await refreshAnchor(sid)
          }
        } catch (e) {
          if (controller.signal.aborted) break
          mark({ action: "event-stream-lost", error: String(e?.message ?? e).slice(0, 160), retryMs: backoff })
        }
        if (controller.signal.aborted) break
        await new Promise((r) => setTimeout(r, backoff))
        backoff = Math.min(backoff * 2, 30_000)
      }
    })();

    return () => {
      const wasLeader = globalThis.__asthenosAutopilotHot === self;
      self.dispose();
      if (wasLeader || globalThis.__asthenosAutopilotHot === self) {
        const nextLeader = pickLeader();
        globalThis.__asthenosAutopilotHot = nextLeader;
        if (nextLeader) {
          mark({ action: "leader-failover", from: dirKey, to: nextLeader.directory, live: REG.size });
        }
      }
    };
  },
};
