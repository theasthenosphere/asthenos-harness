/**
 * asthenos-user-inbox.js — an out-of-band inbox for the human (2026-11-16).
 *
 * THE GRIND IT SOLVES
 *   Reasoning and prose share one scrolling stream. During a long autonomous
 *   run the model emits hundreds of reasoning parts, and the few text parts
 *   that matter — a conclusion, a small status update, a "done, here's what
 *   changed" — scroll away and are gone by morning.
 *
 * WHAT THIS DOES
 *   Captures the TEXT channel only (never reasoning, never tool output) and
 *   appends it to a per-day file the operator can read outside the app:
 *
 *     ~/.local/share/asthenos/inbox/inbox-YYYY-MM-DD.md     human-readable
 *     ~/.local/share/asthenos/inbox/inbox-YYYY-MM-DD.jsonl  machine-readable
 *
 *   Each entry carries wall-clock time, session ID, session title, step and
 *   character count. Operator prompts are included as context so a morning
 *   review reads as a conversation rather than a pile of outputs.
 *
 *   Turn boundaries (`session.idle`) and failures are written as separators,
 *   so it is obvious which outputs belong to the same burst.
 *
 * READER: the `inbox` command (harness/bin/inbox, on PATH via
 *   ~/.config/opencode/bin). `inbox` = today, `inbox --new` = since last look,
 *   `inbox 2026-11-15` = a specific day, `inbox --list` = available days.
 *
 * Kill switch: ASTHENOS_USER_INBOX=0.
 * Fail-open: a bug here must never break a turn.
 */
import {
  appendFileSync, chmodSync, closeSync, mkdirSync, openSync, readFileSync,
  readdirSync, readSync, existsSync, writeFileSync, renameSync, rmdirSync,
  statSync, unlinkSync,
} from "node:fs";

// Loaded dynamically inside setup: see the note there. A missing dependency
// must never take the recorder down with it.

const DIR = `${process.env.HOME}/.local/share/asthenos/inbox`;
const TITLES = `${DIR}/titles.json`;
const MARKER = `${process.env.HOME}/.local/share/asthenos/harness/plugin-loads.jsonl`;
const MD_CAP = 4000;          // per-entry cap in the markdown view
const WRAPPER_RE = /^\s*<[a-z][a-z0-9_-]*\s+[^>]*id="/i;
const INTERNAL_RE = /^\s*\[asthenos-[a-z-]+\]/i;
const RETENTION_DAYS = 90;

/** Set once the RPC is registered; the recorder emits through it. */
let rpcEvents = null;
let rpcReg = null;
let InboxRpc = null;

function mark(obj) {
  try {
    mkdirSync(`${process.env.HOME}/.local/share/asthenos/harness`, { recursive: true });
    appendFileSync(MARKER, JSON.stringify({ ts: new Date().toISOString(), plugin: "asthenos-user-inbox", api: "v2", pid: process.pid, ...obj }) + "\n");
  } catch {}
}

const day = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const hhmmss = (d = new Date()) => d.toLocaleTimeString("en-GB", { hour12: false });

function dayOf(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function listDays() {
  try {
    return readdirSync(DIR)
      .filter((f) => /^inbox-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .map((f) => f.slice(6, 16))
      .sort();
  } catch { return []; }
}

function readTitles() {
  try { return JSON.parse(readFileSync(TITLES, "utf8")); } catch { return {}; }
}

function writeTitles(obj) {
  try {
    mkdirSync(DIR, { recursive: true, mode: 0o700 });
    // Atomic: a crash mid-write must never leave a truncated titles.json.
    const tmp = `${TITLES}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600 });
    renameSync(tmp, TITLES);
  } catch { /* titles are cosmetic */ }
}

/** Drop day files older than RETENTION_DAYS. Runs at most once per day. */
function retention() {
  try {
    const cutoff = Date.now() - RETENTION_DAYS * 86400_000;
    for (const f of readdirSync(DIR)) {
      const m = f.match(/^inbox-(\d{4}-\d{2}-\d{2})\.(md|jsonl)$/);
      if (!m) continue;
      const t = Date.parse(`${m[1]}T00:00:00`);
      if (Number.isFinite(t) && t < cutoff) {
        try { unlinkSync(`${DIR}/${f}`); } catch {}
      }
    }
  } catch { /* retention is housekeeping */ }
}

let lastRetentionDay = "";
function maybeRetention() {
  const d = dayOf();
  if (d === lastRetentionDay) return;
  lastRetentionDay = d;
  retention();
}

/**
 * The inbox holds full conversation text. Lock it down: directory 0700, files
 * 0600. Runs at load so files created before this existed are corrected too.
 */
function lockdown() {
  try { mkdirSync(DIR, { recursive: true, mode: 0o700 }); } catch {}
  try { chmodSync(DIR, 0o700); } catch {}
  try {
    for (const f of readdirSync(DIR)) {
      if (f.startsWith("inbox-") || f === "titles.json" || f === ".last-read" || f === "audit.jsonl") {
        try { chmodSync(`${DIR}/${f}`, 0o600); } catch {}
      }
    }
  } catch {}
}
lockdown();
maybeRetention();

// ── duplicate suppression ────────────────────────────────────────────────────
//
// THE BUG THIS KILLS
//   The host can deliver the same session event to more than one plugin-host
//   instance (observed: a hot reload / reconnect replays `session.inbox.enqueued`
//   with the same inboxID, and both the old and the new recorder append it).
//   Two recorders therefore wrote the same message twice, with different step
//   counters. The per-process `seen` set cannot catch that: each recorder has
//   its own memory.
//
// THE FIX
//   1. Every user record carries `messageID` (the inboxID is a Session.Message.ID)
//      and every assistant record carries `messageID` + `ordinal`. Those are
//      stable across hosts, unlike the wall-clock timestamp.
//   2. `write()` takes a cross-process lock (mkdir is atomic) and checks the
//      tail of the day file before appending. A replay is dropped, not written.
//   3. Readers dedupe too, so records written before this fix disappear from
//      the panel without rewriting the source files.
const AUDIT = `${DIR}/audit.jsonl`;
const LOCK = `${DIR}/.write.lock`;
const COMPACT_MARKER = `${DIR}/.compacted-v1`;
const LOCK_STALE_MS = 4_000;
const LOCK_WAIT_MS = 60;
const TAIL_BYTES = 65_536;   // enough records that a delayed replay still matches
const DEDUPE_WINDOW_MS = 5_000;      // user / turn-end / error
const ASSISTANT_DEDUPE_MS = 1_000;   // assistant text parts are long; 1s is plenty
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

function hashText(text) {
  let h = 5381;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** A stable identity for one record, independent of the host that wrote it. */
function recordKey(rec) {
  const kind = String(rec?.kind ?? "");
  const sid = String(rec?.sessionID ?? "");
  if (rec?.messageID) {
    return `${kind}|${sid}|${rec.messageID}|${rec.ordinal ?? ""}`;
  }
  return `${kind}|${sid}|${rec.ordinal ?? ""}|${hashText(rec?.text)}`;
}

function sameRecord(a, b) {
  if (String(a?.kind ?? "") !== String(b?.kind ?? "")) return false;
  if (String(a?.sessionID ?? "") !== String(b?.sessionID ?? "")) return false;
  if (a?.messageID || b?.messageID) {
    return Boolean(a?.messageID) && a.messageID === b.messageID
      && (a.ordinal ?? null) === (b.ordinal ?? null);
  }
  const ta = Date.parse(String(a?.ts ?? "")) || 0;
  const tb = Date.parse(String(b?.ts ?? "")) || 0;
  const window = a?.kind === "assistant" ? ASSISTANT_DEDUPE_MS : DEDUPE_WINDOW_MS;
  if (Math.abs(ta - tb) > window) return false;
  return String(a?.text ?? "") === String(b?.text ?? "")
    && (a?.ordinal ?? null) === (b?.ordinal ?? null);
}

/** Drop adjacent duplicates while keeping the first (the live write). */
function dedupeRecords(records) {
  const out = [];
  const lastAt = new Map();
  for (const rec of records) {
    const at = Date.parse(String(rec?.ts ?? "")) || 0;
    const key = recordKey(rec);
    const prev = lastAt.get(key);
    const window = rec?.kind === "assistant" ? ASSISTANT_DEDUPE_MS : DEDUPE_WINDOW_MS;
    if (prev !== undefined && Math.abs(at - prev) <= window) continue;
    lastAt.set(key, at);
    out.push(rec);
  }
  return out;
}

/** The last records of a JSONL file, without reading the whole day. */
function tailRecords(file) {
  try {
    const st = statSync(file);
    if (!st.size) return [];
    const len = Math.min(TAIL_BYTES, st.size);
    const fd = openSync(file, "r");
    const buf = Buffer.allocUnsafe(len);
    try { readSync(fd, buf, 0, len, st.size - len); } finally { closeSync(fd); }
    const lines = buf.toString("utf8").split("\n");
    if (len < st.size) lines.shift();     // first line may be torn by the offset
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* skip a torn line */ }
    }
    return out;
  } catch { return []; }
}

function withWriteLock(fn) {
  let locked = false;
  for (let i = 0; i < LOCK_WAIT_MS; i++) {
    try {
      mkdirSync(LOCK);
      locked = true;
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") break;    // cannot lock -> fail open
      try {
        const st = statSync(LOCK);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try { rmdirSync(LOCK); } catch {}
          continue;
        }
      } catch { /* lock vanished; retry */ }
      try { Atomics.wait(SLEEP, 0, 0, 1); } catch {}
    }
  }
  try {
    return fn();
  } finally {
    if (locked) { try { rmdirSync(LOCK); } catch {} }
  }
}

// ── legacy message-ID backfill ───────────────────────────────────────────────
// Records written before `messageID` existed can still be made clickable: the
// provenance audit logged the inboxID (a message ID) for every enqueue. Match
// by session + text prefix + time, then use it as the navigation anchor.
let auditCache = null;

function auditIndex() {
  if (auditCache) return auditCache;
  const map = new Map();
  try {
    for (const line of readFileSync(AUDIT, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec?.action !== "enqueued" || !rec.inboxID || !rec.text) continue;
      const key = `${rec.sessionID ?? ""}\u0000${String(rec.text).slice(0, 200)}`;
      const arr = map.get(key) ?? [];
      arr.push({ at: Date.parse(String(rec.ts ?? "")) || 0, id: rec.inboxID });
      map.set(key, arr);
    }
  } catch { /* audit is optional */ }
  auditCache = map;
  return map;
}

function backfillMessageIDs(records) {
  const index = auditIndex();
  if (!index.size) return records;
  for (const rec of records) {
    if (rec?.kind !== "user" || rec.messageID || !rec.text) continue;
    const arr = index.get(`${rec.sessionID ?? ""}\u0000${String(rec.text).slice(0, 200)}`);
    if (!arr) continue;
    const at = Date.parse(String(rec.ts ?? "")) || 0;
    let best = null;
    for (const hit of arr) {
      const d = Math.abs(hit.at - at);
      if (d <= 2_000 && (!best || d < best.d)) best = { d, id: hit.id };
    }
    if (best) rec.messageID = best.id;
  }
  return records;
}

function readEntries(day, since, limit, sessionID) {
  const file = `${DIR}/inbox-${day}.jsonl`;
  const out = [];
  const titles = readTitles();
  try {
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (since && String(rec.ts) <= String(since)) continue;
          if (sessionID && rec.sessionID !== sessionID) continue;
          // A rename made from the inbox lives here, not in the old records.
          if (titles[rec.sessionID]) rec.title = titles[rec.sessionID];
          out.push(rec);
        } catch { /* skip a torn line */ }
      }
    }
  } catch { /* fail open */ }
  const unique = dedupeRecords(backfillMessageIDs(out));
  const capped = typeof limit === "number" && limit > 0 ? unique.slice(-limit) : unique;
  return { day, count: capped.length, entries: capped };
}

const SESSION_WINDOW_DAYS = 14;

/**
 * Session inbox. Scans the recent window first; if the session has nothing in
 * it (an old session being resumed), widens once to every retained day so an
 * old session never looks empty. The common path stays cheap.
 */
function readSessionEntries(sessionID, limit) {
  const all = listDays();
  const collect = (days) => {
    let out = [];
    for (const d of days) out = out.concat(readEntries(d, undefined, undefined, sessionID).entries);
    return out;
  };

  let days = all.slice(-SESSION_WINDOW_DAYS);
  let out = collect(days);
  if (!out.length && all.length > days.length) {
    days = all;
    out = collect(all);
  }

  out.sort((a, b) => (String(a.ts) < String(b.ts) ? -1 : 1));
  const unique = dedupeRecords(backfillMessageIDs(out));
  const capped = typeof limit === "number" && limit > 0 ? unique.slice(-limit) : unique;
  return { day: days[days.length - 1] ?? dayOf(), count: capped.length, entries: capped };
}

// ── one-time cleanup of records written before dedupe existed ────────────────
// New writes are deduped in `write()`. This compacts the days already on disk
// so the panel and the `inbox` CLI stop showing the old double entries. It runs
// once (marker file), takes the write lock, and is fail-open.
function mdBlockFor(rec) {
  const text = String(rec?.text ?? "");
  const body = text.length > MD_CAP ? text.slice(0, MD_CAP) + `\n…[truncated ${text.length - MD_CAP} chars; full text in the .jsonl]` : text;
  const kind = rec?.kind;
  const who = kind === "user" ? "You" : kind === "assistant" ? "Assistant" : kind === "error" ? "ERROR" : "—";
  const sid = rec?.sessionID ?? "";
  const label = rec?.title ? `${sid} · ${rec.title}` : sid;
  const time = rec?.time || (rec?.ts ? hhmmss(new Date(rec.ts)) : "");
  return `\n### ${time} · ${label}${rec?.step != null ? ` · step ${rec.step}` : ""}\n**${who}:** ${body}\n`;
}

function compactAllOnce() {
  try {
    if (existsSync(COMPACT_MARKER)) return;
    const days = listDays();
    if (!days.length) {
      writeFileSync(COMPACT_MARKER, new Date().toISOString() + "\n", { mode: 0o600 });
      return;
    }
    for (const d of days) {
      const jf = `${DIR}/inbox-${d}.jsonl`;
      const mf = `${DIR}/inbox-${d}.md`;
      withWriteLock(() => {
        let recs = [];
        try {
          for (const line of readFileSync(jf, "utf8").split("\n")) {
            if (!line.trim()) continue;
            try { recs.push(JSON.parse(line)); } catch { /* torn line */ }
          }
        } catch { return; }
        const unique = dedupeRecords(backfillMessageIDs(recs));
        if (unique.length === recs.length) return;   // nothing to compact

        const tmpJ = `${jf}.tmp-${process.pid}`;
        writeFileSync(tmpJ, unique.map((r) => JSON.stringify(r)).join("\n") + (unique.length ? "\n" : ""), { mode: 0o600 });
        renameSync(tmpJ, jf);

        const tmpM = `${mf}.tmp-${process.pid}`;
        try {
          writeFileSync(tmpM, unique.map(mdBlockFor).join(""), { mode: 0o600 });
          renameSync(tmpM, mf);
        } catch {
          try { unlinkSync(tmpM); } catch {}
        }
      });
    }
    writeFileSync(COMPACT_MARKER, new Date().toISOString() + "\n", { mode: 0o600 });
    mark({ action: "compacted", days: days.length });
  } catch (e) {
    mark({ action: "compact-failed", error: String(e?.message ?? e).slice(0, 180) });
  }
}
compactAllOnce();

function write(kind, sessionID, title, step, text, extra = {}) {
  try {
    if (process.env.ASTHENOS_USER_INBOX === "0") return;
    if (!text || !text.trim()) return;
    if (INTERNAL_RE.test(text)) return;          // controller sentinels are not for the human
    if (WRAPPER_RE.test(text)) return;           // harness tool/task wrappers

    const now = new Date();
    const d = day(now);
    mkdirSync(DIR, { recursive: true, mode: 0o700 });
    chmodSync(DIR, 0o700);
    maybeRetention();

    const rec = {
      ts: now.toISOString(), day: d, time: hhmmss(now), kind,
      sessionID, title: title || null, step: step ?? null,
      chars: text.length, text, ...extra,
    };
    const dayFile = `${DIR}/inbox-${d}.jsonl`;

    const wrote = withWriteLock(() => {
      // A second host (or a replay after a hot reload) appends the same event
      // with the same messageID. The lock makes the check-and-append atomic.
      if (tailRecords(dayFile).some((old) => sameRecord(old, rec))) return false;

      appendFileSync(dayFile, JSON.stringify(rec) + "\n", { mode: 0o600 });

      const body = text.length > MD_CAP ? text.slice(0, MD_CAP) + `\n…[truncated ${text.length - MD_CAP} chars; full text in the .jsonl]` : text;
      const who = kind === "user" ? "You" : kind === "assistant" ? "Assistant" : kind === "error" ? "ERROR" : "—";
      const label = title ? `${sessionID} · ${title}` : sessionID;
      const block =
        `\n### ${hhmmss(now)} · ${label}${step != null ? ` · step ${step}` : ""}\n` +
        `**${who}:** ${body}\n`;
      appendFileSync(`${DIR}/inbox-${d}.md`, block, { mode: 0o600 });
      return true;
    });

    if (!wrote) return;
    try { void rpcEvents?.emit("appended", { day: d, kind: String(kind), ts: rec.ts }); } catch { /* live view is optional */ }
  } catch { /* fail open */ }
}

// Named exports: the plugin host loads the default entry; these exist so the
// dedupe and backfill rules can be exercised without a live session.
export { dedupeRecords, backfillMessageIDs, sameRecord, recordKey, write as writeRecord, compactAllOnce };

export default {
  id: "asthenos-user-inbox",

  async setup(ctx) {
    mark({ action: "loaded" });

    // The contract imports @opencode/plugin/rpc (and its seven transitive deps).
    // Load it dynamically so a broken/cleaned dependency degrades to "panel
    // offline" instead of a module-eval failure that also kills the recorder.
    try {
      ({ InboxRpc } = await import("./rpc.contract.js"));
    } catch (e) {
      mark({ action: "rpc-contract-unavailable", error: String(e?.message ?? e).slice(0, 180) });
    }

    // ── RPC surface for the desktop panel ───────────────────────────────────
    // The window cannot read files (Node built-ins are inert there), so the
    // panel asks the server for records through this contract.
    if (InboxRpc) try {
      const reg = await ctx.rpc.register(InboxRpc, {
        records: async (input = {}) => {
          const sid = input?.sessionID ? String(input.sessionID) : "";
          if (sid) return readSessionEntries(sid, input?.limit);
          const d = String(input?.day ?? dayOf());
          return readEntries(d, input?.since, input?.limit);
        },
        days: async () => ({ days: listDays() }),
        rename: async (input = {}) => {
          const sid = String(input?.sessionID ?? "");
          const title = String(input?.title ?? "").trim().slice(0, 120);
          if (!sid || !title) return { ok: false, title: "" };
          // Local override first: records already on disk keep the old title,
          // so history renders from this map.
          const all = readTitles();
          all[sid] = title;
          writeTitles(all);
          try { await ctx.session.update({ sessionID: sid, title }); } catch { /* override is enough */ }
          return { ok: true, title };
        },
      });
      rpcEvents = reg.events;
      rpcReg = reg;
      mark({ action: "rpc-registered" });
      // Self-test: proves the contract round-trips before the panel ever calls it.
      try {
        const probe = await ctx.rpc(InboxRpc).records({ day: dayOf(), limit: 5 });
        mark({ action: "rpc-self-test", day: probe?.day, count: probe?.count });
      } catch (e) {
        mark({ action: "rpc-self-test-failed", error: String(e?.message ?? e).slice(0, 180) });
      }
    } catch (e) {
      // The panel is a view layer; the file stays the source of truth.
      mark({ action: "rpc-register-failed", error: String(e?.message ?? e).slice(0, 180) });
    }

    /** sessionID -> { title, step } */
    const sess = new Map();
    const titles = new Map();

    async function titleOf(sessionID) {
      if (!sessionID) return null;
      if (titles.has(sessionID)) return titles.get(sessionID);
      titles.set(sessionID, null);            // reserve so we try once
      try {
        const info = await ctx.session.get({ sessionID });
        const t = info?.title ?? info?.data?.title ?? null;
        if (t) {
          titles.set(sessionID, t);
          // Never clobber a name the operator set from the inbox.
          try {
            const all = readTitles();
            if (!all[sessionID]) { all[sessionID] = t; writeTitles(all); }
          } catch { /* cosmetic */ }
        }
        return t;
      } catch { return null; }
    }

    function S(sid) {
      if (!sid) return null;
      let s = sess.get(sid);
      if (!s) { s = { step: 0, title: null, seen: new Set() }; sess.set(sid, s); }
      if (sess.size > 200) sess.delete(sess.keys().next().value);
      return s;
    }

    const controller = new AbortController();

    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({
          types: [
            "session.step.started",
            "session.text.ended",
            "session.inbox.enqueued",
            "session.idle",
            "session.execution.failed",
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
                if (!s.title) s.title = await titleOf(d.sessionID);
                break;

              case "session.inbox.enqueued": {
                const item = d.item ?? {};
                if (item?.type && item.type !== "user") break;
                // The client can submit the same message twice (observed: same
                // inboxID, same millisecond). Record it once.
                if (d.inboxID) {
                  if (s.seen.has(d.inboxID)) break;
                  s.seen.add(d.inboxID);
                  if (s.seen.size > 500) s.seen.delete(s.seen.values().next().value);
                }
                const text = String(item?.payload?.text ?? "");
                // The inboxID is a Session.Message.ID: the same id the timeline
                // anchors user rows with (`data-message-id`). Keep it so the
                // panel can jump to the exact point in the chat.
                write("user", d.sessionID, s.title, s.step, text, { messageID: d.inboxID ?? null });
                break;
              }

              case "session.text.ended": {
                const text = String(d.text ?? "");
                if (!s.title) s.title = await titleOf(d.sessionID);
                write("assistant", d.sessionID, s.title, s.step, text, {
                  ordinal: d.ordinal ?? null,
                  messageID: d.assistantMessageID ?? null,
                });
                break;
              }

              case "session.execution.failed": {
                const msg = String(d.error?.message ?? d.error?.name ?? "execution failed");
                write("error", d.sessionID, s.title, s.step, msg);
                break;
              }

              case "session.idle":
                write("turn-end", d.sessionID, s.title, s.step, "── turn complete ──");
                break;
            }
          } catch { /* fail open */ }
        }
      } catch { /* aborted or transport error — fail open */ }
    })();

    return () => {
      try { controller.abort(); } catch {}
      try { void rpcReg?.dispose?.(); } catch {}
    };
  },
};
