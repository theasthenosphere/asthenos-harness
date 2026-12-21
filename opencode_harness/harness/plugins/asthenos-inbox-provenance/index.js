/**
 * asthenos-inbox-provenance.js — point-of-origin provenance for mid-flight
 * user messages (2026-11-16).
 *
 * THE FRICTION IT SOLVES
 *   A message typed while a turn is running is queued and only read at a step
 *   boundary / turn end. When it finally arrives the model has no idea it is
 *   minutes old, no idea what it was doing when the message was written, and no
 *   idea what has been completed since — so it treats a confirmation as a fresh
 *   instruction and re-opens work that is already done.
 *
 * WHAT THIS DOES (P1 + P2, annotate-only)
 *   1. RECORDER — subscribes to the inbox + run-state events and, at the exact
 *      instant of `session.inbox.enqueued` (event.created = send time), snapshots
 *      the point of origin: step, step start, tool in flight (+ its input), and
 *      the tail of the assistant text.
 *   2. INJECTOR — on every `context` hook, while an item is pending or within a
 *      2-minute post-delivery grace, appends ONE system part describing that
 *      item: age, point of origin, what has happened since, the text itself, and
 *      the interpretation rule ("if this confirms work completed after T, treat
 *      it as closed").
 *   3. VISIBILITY — `inbox_peek` lists pending items with full text + provenance,
 *      so the model can read a message mid-run instead of waiting for delivery.
 *   4. ANNOTATE — `inbox_annotate({inboxID, reason})` records that the model has
 *      already handled an item. It NEVER cancels or deletes the message: the
 *      user's input always survives and is still delivered. Annotating only adds
 *      a note to the provenance block ("ANNOTATED as handled — treat as closed")
 *      and appends to the audit log.
 *
 * WHY ANNOTATE AND NOT CANCEL
 *   `DELETE /api/session/{id}/inbox/{inboxID}` exists, but a model mistake would
 *   silently destroy operator input. Annotation is lossless; the cost is that
 *   the model must read the note at delivery.
 *
 * FAIL-OPEN EVERYWHERE: provenance is advisory. A bug here must never break a
 * turn — every handler is try/catch'd and degrades to doing nothing.
 */
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const AUDIT = `${process.env.HOME}/.local/share/asthenos/inbox/audit.jsonl`;
const MARKER = `${process.env.HOME}/.local/share/asthenos/harness/plugin-loads.jsonl`;
const GRACE_MS = 120_000;       // keep the SYSTEM BLOCK this long after delivery
const STAMP_GRACE_MS = 900_000; // keep stamping the MESSAGE itself this long (15m)
const WAIT_MS = 8_000;          // only treat a message as an interrupt if it waited this long
const TEXT_CAP = 500;          // excerpt cap inside the system block
const TAIL_CAP = 300;          // assistant-text tail kept as "what I was saying"

function mark(obj) {
  try {
    mkdirSync(dirname(MARKER), { recursive: true });
    appendFileSync(MARKER, JSON.stringify({ ts: new Date().toISOString(), plugin: "asthenos-inbox-provenance", api: "v2", pid: process.pid, ...obj }) + "\n");
  } catch {}
}

function audit(obj) {
  try {
    // Same directory as the inbox (full conversation excerpts): 0700/0600.
    mkdirSync(dirname(AUDIT), { recursive: true, mode: 0o700 });
    chmodSync(dirname(AUDIT), 0o700);
    appendFileSync(AUDIT, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n", { mode: 0o600 });
    try { chmodSync(AUDIT, 0o600); } catch {}
  } catch {}
}

const hhmmss = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour12: false });

function humanAge(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return r ? `${m}m${r}s` : `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

/** Duration (not a timestamp age): "41s", "2m10s". */
function dur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  return r ? `${m}m${r}s` : `${m}m`;
}

function briefInput(input) {
  try {
    const s = JSON.stringify(input ?? {});
    return s.length > 120 ? s.slice(0, 117) + "…" : s;
  } catch { return "{}"; }
}

export default {
  id: "asthenos-inbox-provenance",

  async setup(ctx) {
    mark({ action: "loaded" });

    /** sessionID -> run state + pending inbox items */
    const sessions = new Map();

    function S(sid) {
      if (!sid) return null;
      let s = sessions.get(sid);
      if (!s) {
        s = {
          step: 0, stepStarted: 0, assistantMessageID: null, agent: null, model: null,
          toolNames: new Map(),          // callId -> tool name
          lastTool: null,                // {id, name, input}
          lastText: "",                  // tail of the last COMPLETED text part
          streamText: "",                // rolling tail of the part currently streaming
          textOrdinal: null,             // ordinal of the part being streamed/emitted
          pending: new Map(),            // inboxID -> record
        };
        sessions.set(sid, s);
        if (sessions.size > 100) sessions.delete(sessions.keys().next().value);
      }
      return s;
    }

    function prune(s) {
      const now = Date.now();
      for (const [id, it] of s.pending) {
        if (it.deliveredAt && now - it.deliveredAt > STAMP_GRACE_MS) s.pending.delete(id);
      }
    }

    // An "interrupt" is a message that actually waited. A message delivered at
    // the very next boundary is ordinary conversation and must not be stamped.
    const waited = (it) => ((it.deliveredAt ?? Date.now()) - it.t) >= WAIT_MS;

    // ── recorder ─────────────────────────────────────────────────────────────
    const controller = new AbortController();

    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({
          types: [
            "session.step.started",
            "session.step.ended",
            "session.text.delta",
            "session.tool.input.started",
            "session.tool.called",
            "session.text.ended",
            "session.inbox.enqueued",
            "session.inbox.delivered",
            "session.inbox.cancelled",
          ],
          signal: controller.signal,
        })) {
          try {
            const d = ev?.data ?? {};
            const s = S(d.sessionID);
            if (!s) continue;

            switch (ev.type) {
              case "session.step.started":
                s.step += 1;
                s.stepStarted = Number(ev.created ?? Date.now());
                s.assistantMessageID = d.assistantMessageID ?? null;
                s.agent = d.agent ?? s.agent;
                s.model = d.model ?? s.model;
                s.streamText = "";
                s.textOrdinal = null;
                break;

              case "session.step.ended":
                // Mark the step the message arrived in as finished — this is the
                // causal link ("the work you were reacting to has completed").
                for (const it of s.pending.values()) {
                  if (it.step === s.step && !it.stepEndedAt) it.stepEndedAt = Number(ev.created ?? Date.now());
                }
                break;

              case "session.tool.input.started":
                if (d.id && d.name) s.toolNames.set(d.id, String(d.name));
                break;

              case "session.tool.called":
                s.lastTool = {
                  id: d.id ?? null,
                  name: s.toolNames.get(d.id) ?? "tool",
                  input: d.input ?? null,
                };
                break;

              case "session.text.delta":
                // Accumulate the part currently streaming: an interrupt usually
                // lands mid-sentence, so a completed-part tail would be stale.
                if (typeof d.delta === "string") {
                  s.streamText = (s.streamText + d.delta).slice(-800);
                  s.textOrdinal = d.ordinal ?? s.textOrdinal;
                }
                break;

              case "session.text.ended":
                if (typeof d.text === "string" && d.text.trim()) {
                  s.lastText = d.text.slice(-TAIL_CAP);
                  s.streamText = "";
                  s.textOrdinal = d.ordinal ?? s.textOrdinal;
                }
                break;

              case "session.inbox.enqueued": {
                const item = d.item ?? {};
                const text = String(item?.payload?.text ?? "");
                // Harness wrappers (shell/tool/task results) arrive through the
                // same inbox. They are NOT operator messages and must never
                // generate provenance — otherwise every shell result would get
                // a "point of origin" block and drown the real ones.
                if (item?.type && item.type !== "user") break;
                if (/^\s*<[a-z][a-z0-9_-]*\s+[^>]*id="/i.test(text)) {
                  audit({ action: "skipped-wrapper", sessionID: d.sessionID, inboxID: d.inboxID, chars: text.length });
                  break;
                }
                s.pending.set(d.inboxID, {
                  id: d.inboxID,
                  text,
                  t: Number(ev.created ?? Date.now()),   // exact send time
                  delivery: item?.delivery ?? null,
                  step: s.step,
                  stepStarted: s.stepStarted,
                  lastTool: s.lastTool,
                  // Prefer the in-flight stream: that is what the operator was
                  // actually looking at when they hit send.
                  lastText: s.streamText || s.lastText,
                  midStream: Boolean(s.streamText),
                  cursor: {
                    assistantMessageID: s.assistantMessageID,
                    ordinal: s.textOrdinal,
                    emittedChars: s.streamText.length || undefined,
                  },
                  agent: s.agent,
                  model: s.model,
                  deliveredAt: null,
                  stepEndedAt: null,
                  annotated: null,
                });
                audit({ action: "enqueued", sessionID: d.sessionID, inboxID: d.inboxID,
                        delivery: item?.delivery ?? null, step: s.step,
                        chars: text.length, text: text.slice(0, 200) });
                break;
              }

              case "session.inbox.delivered": {
                const it = s.pending.get(d.inboxID);
                if (it) it.deliveredAt = Date.now();
                break;
              }

              case "session.inbox.cancelled":
                s.pending.delete(d.inboxID);
                break;
            }
          } catch { /* fail open */ }
        }
      } catch { /* aborted or transport error — fail open */ }
    })();

    // ── injector ─────────────────────────────────────────────────────────────
    function render(s, it) {
      const now = Date.now();
      const origin = [];
      if (it.step) origin.push(`step ${it.step}`);
      if (it.stepStarted) origin.push(`started ${hhmmss(it.stepStarted)}`);
      const where = origin.length ? origin.join(", ") : "before any recorded step";

      const tool = it.lastTool
        ? `tool \`${it.lastTool.name}\` with ${briefInput(it.lastTool.input)}`
        : "no tool in flight";

      const excerpt = it.lastText ? it.lastText.replace(/\s+/g, " ").slice(-160).trim() : "";
      const said = it.lastText
        ? (it.midStream
            ? `you were MID-PART (text still streaming), last emitted "…${excerpt}"`
            : `your last completed text ended "…${excerpt}"`)
        : "no assistant text had been produced yet";

      const state = it.deliveredAt
        ? `delivered ${humanAge(it.deliveredAt)} ago`
        : `STILL PENDING — not yet delivered to you`;

      const lines = [
        `[inbox provenance] Message enqueued ${hhmmss(it.t)} (${humanAge(it.t)} before this request); ${state}.`,
        `  Point of origin: ${where}, while ${tool}; ${said}.`,
      ];

      if (it.cursor?.ordinal != null) {
        lines.push(`  Cursor: part #${it.cursor.ordinal}${it.cursor.emittedChars ? `, ${it.cursor.emittedChars} chars emitted` : ""}.`);
      }
      if (it.stepEndedAt) {
        lines.push(`  That step ended ${dur(it.stepEndedAt - it.t)} AFTER you sent this — the work you were reacting to is finished.`);
      }

      if (it.annotated) {
        lines.push(`  ANNOTATED: you already handled this (${it.annotated.reason}, ${hhmmss(it.annotated.at)}). Treat it as CLOSED — do not re-open or re-answer it.`);
      } else {
        lines.push(`  If this confirms or acknowledges work you completed after ${hhmmss(it.t)}, treat it as closed and do not re-open it as a new task. If it changes requirements, apply it from here forward.`);
      }

      const body = it.text.length > TEXT_CAP ? it.text.slice(0, TEXT_CAP) + "…" : it.text;
      lines.push(`  Text: ${JSON.stringify(body)}`);
      return lines.join("\n");
    }

    // Transient per-message stamp. The system block alone was skimmable — a
    // 400-char part at the tail of a large prompt gets under-weighted. Stamping
    // the user message puts the provenance exactly where the model reads.
    // `event.messages` is the outgoing copy; persisted history is untouched.
    function messageText(m) {
      const c = m?.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) {
        return c.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
      }
      if (Array.isArray(m?.parts)) {
        return m.parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
      }
      return "";
    }

    function stampMessages(messages, s) {
      if (!Array.isArray(messages)) return 0;
      const items = [...s.pending.values()].filter((it) => it.text && waited(it));
      if (!items.length) return 0;
      const used = new Set();
      let n = 0;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (!m) continue;
        const role = m.role ?? m.info?.role;
        if (role !== "user") continue;
        const t = messageText(m);
        if (!t || t.startsWith("[inbox provenance:")) continue;

        // Exact text first; a prefix match is only trusted when it is
        // unambiguous. Each pending item is consumed once, so two prompts with
        // identical text map to two distinct items instead of cross-stamping.
        const exact = t.trim();
        let it = items.find((x) => !used.has(x.id) && x.text.trim() === exact);
        if (!it) {
          const probe = exact.slice(0, 60);
          const cand = items.filter((x) => !used.has(x.id) && x.text.trim().slice(0, 60) === probe);
          if (cand.length === 1) it = cand[0];
        }
        if (!it) continue;
        used.add(it.id);

        const where = it.step ? `step ${it.step}` : "the run";
        const tool = it.lastTool ? ` while \`${it.lastTool.name}\` was running` : "";
        const after = it.stepEndedAt
          ? ` that step ENDED ${dur(it.stepEndedAt - it.t)} later, so the work you were reacting to is finished;`
          : "";
        const stamp = `[inbox provenance: sent ${hhmmss(it.t)} (${humanAge(it.t)} ago), arrived during ${where}${tool};${after} ` +
          `if this confirms work completed after ${hhmmss(it.t)}, treat it as closed — do not re-open it]`;

        const c = m.content;
        if (typeof c === "string") {
          m.content = stamp + "\n" + c; n++;
        } else if (Array.isArray(c)) {
          const p = c.find((x) => x?.type === "text" && typeof x.text === "string");
          if (p) { p.text = stamp + "\n" + p.text; n++; }
        } else if (Array.isArray(m.parts)) {
          const p = m.parts.find((x) => x?.type === "text" && typeof x.text === "string");
          if (p) { p.text = stamp + "\n" + p.text; n++; }
        }
      }
      return n;
    }

    await ctx.session.hook("context", (event) => {
      try {
        const s = sessions.get(event?.sessionID);
        if (!s) return;
        prune(s);
        if (!s.pending.size) return;

        // 1. stamp the messages the model is about to read
        const stamped = stampMessages(event?.messages, s);

        // 2. richer system block, but only while the item is pending or just delivered
        const blocks = [...s.pending.values()]
          .filter((it) => waited(it) && (!it.deliveredAt || (Date.now() - it.deliveredAt) <= GRACE_MS))
          .map((it) => render(s, it));

        const sys = event?.system;
        const shape = Array.isArray(sys) ? `array(${sys.length})` : typeof sys;
        let chars = 0;
        if (blocks.length && Array.isArray(sys)) {
          const text = blocks.join("\n\n");
          sys.push({ type: "text", text });
          chars = text.length;
        }
        audit({ action: chars || stamped ? "injected" : "inject-noop",
                sessionID: event.sessionID, items: s.pending.size, stamped,
                systemShape: shape, chars });
      } catch (e) {
        audit({ action: "inject-error", error: String(e?.message ?? e).slice(0, 200) });
      }
    });

    // ── tools ────────────────────────────────────────────────────────────────
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "inbox_peek",
        description:
          "List user messages that are QUEUED but not yet delivered, with their point-of-origin provenance " +
          "(when they were sent, what you were doing then, and what has happened since). Use this mid-run to read " +
          "a message early instead of waiting for delivery.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_args, context) => {
          try {
            const s = sessions.get(context?.sessionID);
            if (!s) return { content: "no inbox state for this session" };
            prune(s);
            const items = [...s.pending.values()].map((it) => ({
              inboxID: it.id,
              sent: hhmmss(it.t),
              age: humanAge(it.t),
              delivery: it.delivery,
              delivered: Boolean(it.deliveredAt),
              step: it.step,
              tool: it.lastTool ? it.lastTool.name : null,
              toolInput: it.lastTool ? it.lastTool.input : null,
              annotated: it.annotated,
              text: it.text,
            }));
            return { content: JSON.stringify({ count: items.length, items }, null, 2) };
          } catch (e) {
            return { content: "inbox_peek error: " + String(e?.message ?? e) };
          }
        },
      });

      editor.add({
        name: "inbox_annotate",
        description:
          "Record that a queued user message has ALREADY been handled (or is moot), so that when it is finally " +
          "delivered you do not re-open it. This NEVER cancels or deletes the message — the user's input is always " +
          "preserved and still delivered. Requires a concrete reason, which is written to the audit log.",
        input: {
          type: "object",
          properties: {
            inboxID: { type: "string", description: "inboxID from inbox_peek" },
            reason: { type: "string", description: "what you did that satisfies this message (min 12 chars)" },
          },
          required: ["inboxID", "reason"],
          additionalProperties: false,
        },
        execute: async (args, context) => {
          try {
            const sid = context?.sessionID;
            const reason = String(args?.reason ?? "").trim();
            const id = String(args?.inboxID ?? "").trim();
            if (reason.length < 12) return { content: "REJECTED: reason must be at least 12 characters" };
            const s = sessions.get(sid);
            const it = s?.pending.get(id);
            if (!it) return { content: `REJECTED: no pending inbox item '${id}'` };
            it.annotated = { at: Date.now(), reason: reason.slice(0, 300) };
            audit({ action: "annotated", sessionID: sid, inboxID: id, reason: it.annotated.reason,
                    step: it.step, delivered: Boolean(it.deliveredAt) });
            return { content: `ANNOTATED ${id} as handled. It will still be delivered — the provenance block will tell you it is closed.` };
          } catch (e) {
            return { content: "inbox_annotate error: " + String(e?.message ?? e) };
          }
        },
      });
    });

    return () => {
      try { controller.abort(); } catch {}
    };
  },
};
