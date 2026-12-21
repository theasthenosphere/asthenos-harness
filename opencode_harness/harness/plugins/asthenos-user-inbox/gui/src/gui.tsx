import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { Command, MenuItem, Panel, Plugin, type PanelTab } from "@opencode/plugin/gui"
import { InboxRpc } from "../../rpc.contract.js"

type Rec = {
  ts: string
  time: string
  kind: string
  sessionID: string
  title?: string | null
  step?: number | null
  chars?: number
  text: string
  /** User messages: the inboxID/messageID the timeline anchors the row with. */
  messageID?: string | null
  /** Assistant messages: the text part's ordinal inside its assistant message. */
  ordinal?: number | null
}

type Turn = { user?: Rec; assistants: Rec[]; errors: Rec[]; ended: boolean }

type Session = {
  id: string
  shortId: string
  title: string
  untitled: boolean
  turns: Turn[]
  lastTs: string
}

const FALLBACK_TITLE = "(untitled)"
const MARKS_KEY = "asthenos.inbox.readAt"
const DIR_KEY = "asthenos.inbox.newestFirst"

function today() {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function loadMarks(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(MARKS_KEY) || "{}")
  } catch {
    return {}
  }
}

function saveMarks(m: Record<string, string>) {
  try {
    localStorage.setItem(MARKS_KEY, JSON.stringify(m))
  } catch { /* read marks are best-effort */ }
}

function loadDir(): boolean {
  try {
    return localStorage.getItem(DIR_KEY) === "1"
  } catch {
    return false
  }
}

/** Session grouping, then turn grouping. Last assistant of a turn = conclusion. */
function build(recs: Rec[]): Session[] {
  const byId = new Map<string, Session>()

  for (const r of recs) {
    let s = byId.get(r.sessionID)
    if (!s) {
      s = {
        id: r.sessionID,
        shortId: r.sessionID.replace(/^ses_/, "").slice(0, 8),
        title: FALLBACK_TITLE,
        untitled: true,
        turns: [],
        lastTs: r.ts,
      }
      byId.set(r.sessionID, s)
    }
    if (r.title) {
      s.title = r.title
      s.untitled = false
    }
    s.lastTs = r.ts

    let t = s.turns[s.turns.length - 1]
    if (!t || r.kind === "user" || (t.ended && r.kind !== "turn-end")) {
      t = { assistants: [], errors: [], ended: false }
      s.turns.push(t)
    }

    if (r.kind === "user") t.user = r
    else if (r.kind === "assistant") t.assistants.push(r)
    else if (r.kind === "error") t.errors.push(r)
    else if (r.kind === "turn-end") t.ended = true
  }

  return [...byId.values()].sort((a, b) => (a.lastTs < b.lastTs ? 1 : -1))
}

function entriesOf(s: Session): Rec[] {
  const out: Rec[] = []
  for (const t of s.turns) {
    if (t.user) out.push(t.user)
    out.push(...t.assistants, ...t.errors)
  }
  return out
}

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Inbox",
      "menu.open": "Open Inbox",
      "command.open": "Open Inbox",
      "panel.empty": "No entries for this view yet.",
      "panel.offline": "offline",
      "panel.interim": "interim",
      "panel.hide": "hide",
      "panel.live": "live…",
      "panel.turns": "turns",
      "panel.session": "Session",
      "panel.global": "Global",
      "panel.rename": "Click to rename",
      "panel.name": "Name this session",
      "panel.expand": "Expand session",
      "panel.collapse": "Collapse session",
      "panel.unread": "unread",
      "panel.newest": "Newest first (click for oldest first)",
      "panel.oldest": "Oldest first (click for newest first)",
      "panel.jump": "Jump to this message in the chat",
    },
  },

  setup(ctx) {
    const PANEL = "main"
    const key = `${ctx.id}:${PANEL}`
    const REFRESH_MS = 10000 // fallback poll if the live event stream is unavailable

    // Unread badge: event-driven, so it is instant and day-agnostic, and it
    // lives in setup so it keeps counting while the panel is closed.
    const [visible, setVisible] = createSignal(false)
    const [unread, setUnread] = createSignal(0)

    let unsubBadge: (() => void) | undefined
    try {
      unsubBadge = ctx.client.rpc(InboxRpc).events.on("appended", (ev) => {
        if (visible()) return
        const kind = (ev as { data?: { kind?: string } })?.data?.kind
        if (kind === "assistant" || kind === "error") setUnread((n) => n + 1)
      })
    } catch { /* badge is best-effort */ }

    // The app's own markdown renderer: headings, lists, TABLES, links, math and
    // highlighted code — the same one the timeline uses.
    const Markdown = ctx.ui?.Markdown

    function Entry(props: {
      r: Rec
      tone?: "muted" | "error"
      markdown?: boolean
      unread?: boolean
      firstUnread?: boolean
      /** Set when the surrounding turn has a user message the timeline can seek to. */
      onJump?: () => void
    }) {
      return (
        <>
          <Show when={props.firstUnread}>
            <div
              data-divider="1"
              data-sid={props.r.sessionID}
              style={{
                display: "flex",
                "align-items": "center",
                gap: "6px",
                margin: "6px 0 4px",
                "font-size": "9px",
                "letter-spacing": "0.06em",
                "text-transform": "uppercase",
                opacity: 0.7,
                color: "#4a9eff",
              }}
            >
              <div style={{ flex: "1", height: "1px", background: "rgba(74,158,255,.45)" }} />
              {ctx.t("panel.unread")}
              <div style={{ flex: "1", height: "1px", background: "rgba(74,158,255,.45)" }} />
            </div>
          </Show>
          <div
            data-ts={props.r.ts}
            data-sid={props.r.sessionID}
            onClick={props.onJump ? (e) => {
              // Text selection and links keep their normal behavior; only a
              // plain click on the entry itself jumps.
              const target = e.target as HTMLElement | null
              if (target?.closest?.("a,button,input,textarea,select,[contenteditable]")) return
              try { if (String(window.getSelection?.() ?? "").trim()) return } catch {}
              e.stopPropagation()
              props.onJump?.()
            } : undefined}
            title={props.onJump ? ctx.t("panel.jump") : undefined}
            onMouseEnter={(e) => {
              if (props.onJump) e.currentTarget.style.background = "rgba(74,158,255,.07)"
            }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "" }}
            style={{
              "margin-bottom": "6px",
              "padding-left": props.unread ? "5px" : undefined,
              "border-left": props.unread ? "2px solid rgba(74,158,255,.55)" : "2px solid transparent",
              "border-radius": "3px",
              opacity: props.tone === "error" ? 1 : props.tone === "muted" ? 0.55 : 1,
              color: props.tone === "error" ? "#e5534b" : undefined,
              cursor: props.onJump ? "pointer" : undefined,
            }}
          >
            <div style={{ "font-size": "10px", opacity: 0.55, "margin-bottom": "2px" }}>
              <Show when={props.unread}>
                <span style={{ color: "#4a9eff", "margin-right": "4px" }}>•</span>
              </Show>
              {props.r.time}
              <Show when={props.onJump}>
                <span
                  style={{ "margin-left": "4px", opacity: 0.5 }}
                  aria-label={ctx.t("panel.jump")}
                >
                  ↗
                </span>
              </Show>
            </div>
            <Show
              when={props.markdown && !!Markdown}
              fallback={<div style={{ "white-space": "pre-wrap", "word-break": "break-word" }}>{props.r.text}</div>}
            >
              <Markdown text={props.r.text} />
            </Show>
          </div>
        </>
      )
    }

    function InboxPanel(props: { session: { id?: string; server?: { id?: string } } }) {
      const [mode, setMode] = createSignal<"session" | "global">("session")
      const [recs, setRecs] = createSignal<Rec[]>([])
      const [days, setDays] = createSignal<string[]>([])
      const [day, setDay] = createSignal(today())
      const [err, setErr] = createSignal("")
      const [open, setOpen] = createSignal<Set<string>>(new Set())
      const [expanded, setExpanded] = createSignal<Set<string>>(new Set())
      const [editing, setEditing] = createSignal("")
      const [draft, setDraft] = createSignal("")
      const [newestFirst, setNewestFirst] = createSignal(loadDir())

      // Read watermark, snapshotted at open: highlights stay stable while you
      // are looking, and the stored mark advances when the panel closes.
      const [marks, setMarks] = createSignal<Record<string, string>>(loadMarks())

      let timer: ReturnType<typeof setInterval> | undefined
      let lastSig = ""
      let scroller: HTMLDivElement | undefined
      let didInitialScroll = false

      const currentId = () => props.session?.id
      const groups = createMemo(() => build(recs()))
      const ordered = createMemo(() => (newestFirst() ? groups() : [...groups()].reverse()))

      /**
       * Clicking an inbox entry opens its session and seeks the timeline to the
       * turn's user message. The app anchors rows with `data-message-id` and
       * understands `#message-<userMessageID>` (it even pages older history
       * toward the target), so this is the app's own navigation path, not a
       * DOM hack. Assistant text lives in the same turn, so its anchor is the
       * turn's user message id.
       */
      const serverOf = (sid: string) => {
        // 1. A session with an open shell tab names its server directly.
        const ref =
          ctx.sessions.list().find((s) => s.id === sid) ??
          ctx.tabs.list().map((t) => t.session).find((s) => s?.id === sid)
        if (ref) return ref.server.id
        // 2. The global view lists sessions that have no tab. Ask each server's
        //    synced store whether it knows the session.
        for (const id of ctx.servers.list()) {
          const server = ctx.servers.get(id)
          if (!server) continue
          try {
            if (!server.data.session.missing(sid)) return id
          } catch { /* store not ready */ }
        }
        // 3. Fall back to the server the panel is mounted on: that is the host
        //    whose recorder wrote the entry in the common single-server setup.
        return props.session?.server?.id
      }

      function flash(mid: string, attempt = 0) {
        const el = document.querySelector<HTMLElement>(`[data-message-id="${mid.replace(/["\\]/g, "\\$&")}"]`)
        if (!el) {
          if (attempt < 100) setTimeout(() => flash(mid, attempt + 1), 100)
          return
        }
        try { el.scrollIntoView({ block: "center", behavior: "smooth" }) } catch { /* older webview */ }
        const prev = el.style.outline
        const prevOffset = el.style.outlineOffset
        el.style.outline = "2px solid #4a9eff"
        el.style.outlineOffset = "2px"
        setTimeout(() => {
          el.style.outline = prev
          el.style.outlineOffset = prevOffset
        }, 1400)
      }

      function jumpTo(sid: string | undefined, mid: string | null | undefined) {
        if (!sid || !mid) return
        const clearHash = () => {
          try { history.replaceState(null, "", location.pathname + location.search) } catch { /* best effort */ }
        }
        // Never seek the current session to another session's message: opening
        // the right one first is the whole point.
        if (ctx.sessions.current()?.id !== sid) {
          const server = serverOf(sid)
          if (!server) return
          // A hash left from a previous jump would make the session screen try
          // to seek a message it does not have; start the new route clean.
          clearHash()
          try { ctx.tabs.open({ server, id: sid }, { focus: true }) } catch { return }
        }
        const target = `#message-${mid}`
        let tries = 0
        const seek = () => {
          const routed = ctx.sessions.current()
          if (routed?.id !== sid) {
            // The tab open is a route transition; wait for the session screen.
            if (tries++ < 120) { setTimeout(seek, 25); return }
            return
          }
          // Re-clicking the same entry must seek again: the hash is already set.
          if (location.hash === target) clearHash()
          try { location.hash = target } catch { return }
          // The hash path may need to load older pages before the row exists.
          flash(mid)
        }
        setTimeout(seek, 0)
      }

      const isOpen = (k: string) => open().has(k)
      const toggle = (k: string) => {
        const next = new Set(open())
        next.has(k) ? next.delete(k) : next.add(k)
        setOpen(next)
      }

      // Session view: the single session is always expanded. Global view:
      // collapsed by default, so the panel opens as a list of names.
      const isExpanded = (id: string) => mode() === "session" || expanded().has(id)
      const toggleExpanded = (id: string) => {
        const next = new Set(expanded())
        next.has(id) ? next.delete(id) : next.add(id)
        setExpanded(next)
      }

      const readAt = (s: Session) => marks()[s.id] ?? ""
      const unreadOf = (s: Session) => entriesOf(s).filter((r) => String(r.ts) > readAt(s))
      const firstUnreadTs = (s: Session) => unreadOf(s)[0]?.ts ?? ""

      function flipDir() {
        const v = !newestFirst()
        setNewestFirst(v)
        try {
          localStorage.setItem(DIR_KEY, v ? "1" : "0")
        } catch { /* preference is best-effort */ }
      }

      async function load() {
        try {
          const r =
            mode() === "session" && currentId()
              ? await ctx.client.rpc(InboxRpc).records({ sessionID: currentId()!, limit: 400 })
              : await ctx.client.rpc(InboxRpc).records({ day: day(), limit: 800 })
          const entries = (r?.entries ?? []) as Rec[]
          const sig = `${entries.length}|${entries.length ? entries[entries.length - 1].ts : ""}`
          if (sig !== lastSig) {
            lastSig = sig
            setRecs(entries)
          }
          setErr("")
        } catch (e) {
          setErr(String((e as { message?: string })?.message ?? e))
        }
      }

      async function loadDays() {
        try {
          const d = await ctx.client.rpc(InboxRpc).days()
          setDays((d?.days ?? []) as string[])
        } catch { /* day list is optional */ }
      }

      function startEdit(s: Session) {
        setEditing(s.id)
        setDraft(s.untitled ? "" : s.title)
      }

      async function save(s: Session) {
        const title = draft().trim()
        setEditing("")
        if (!title) return
        try {
          await ctx.client.rpc(InboxRpc).rename({ sessionID: s.id, title })
          setErr("")
        } catch (e) {
          setErr(String((e as { message?: string })?.message ?? e))
        }
        lastSig = ""
        await load()
      }

      let raf = 0
      // The scrollTop we last set programmatically. Any scroll event landing on
      // that exact position is our own auto-follow and must never count as the
      // operator reading — auto-scroll behaves as if nobody is present.
      let expectedScrollTop: number | null = null

      /**
       * Advance the read mark to what the operator has actually scrolled past:
       * an entry counts as read once its top has crossed the viewport's bottom
       * edge.
       *
       * PER SESSION, NEVER GLOBAL: only sessions that are currently expanded
       * (Session view = the one routed session) are considered. A collapsed
       * session in Global view has no rendered elements and is skipped, so
       * reading one inbox cannot mark another one read.
       */
      function updateMarks() {
        if (!scroller) return
        const box = scroller.getBoundingClientRect()
        const persisted = loadMarks()
        const next = { ...marks() }
        let changed = false

        for (const s of groups()) {
          if (!isExpanded(s.id)) continue // collapsed -> untouched
          let best = persisted[s.id] ?? ""
          for (const el of scroller.querySelectorAll(`[data-sid="${s.id}"]`)) {
            const r = (el as HTMLElement).getBoundingClientRect()
            if (r.top >= box.bottom - 8) continue // not reached yet
            const ts = el.getAttribute("data-ts") || ""
            if (ts > best) best = ts
          }
          if (best && best !== (persisted[s.id] ?? "")) {
            persisted[s.id] = best
            next[s.id] = best
            changed = true
          }

          // Reaching the unread boundary resolves the whole block: once the
          // divider is on screen the operator has arrived at the unread region,
          // so everything in that session counts as read.
          const div = scroller.querySelector(`[data-divider="1"][data-sid="${s.id}"]`)
          if (div) {
            const dr = div.getBoundingClientRect()
            if (dr.bottom > box.top && dr.top < box.bottom) {
              if (s.lastTs && s.lastTs !== (persisted[s.id] ?? "")) {
                persisted[s.id] = s.lastTs
                next[s.id] = s.lastTs
                changed = true
              }
            }
          }
        }

        if (changed) {
          saveMarks(persisted)
          setMarks(next)
        }
      }

      function onScroll() {
        if (!scroller) return
        // Consume our own auto-follow scroll without marking anything.
        if (expectedScrollTop !== null && Math.abs(scroller.scrollTop - expectedScrollTop) < 1) {
          expectedScrollTop = null
          return
        }
        expectedScrollTop = null
        if (raf) return
        raf = requestAnimationFrame(() => {
          raf = 0
          updateMarks()
        })
      }

      onMount(() => {
        void loadDays()
        setVisible(true)
        setUnread(0)
        setMarks(loadMarks())

        let unsub: (() => void) | undefined
        try {
          unsub = ctx.client.rpc(InboxRpc).events.on("appended", () => {
            if (!editing()) void load()
          })
        } catch { /* fall through to the slow poll */ }

        timer = setInterval(() => {
          if (!editing()) void load()
        }, REFRESH_MS)

        onCleanup(() => {
          setVisible(false)
          clearInterval(timer)
          try { unsub?.() } catch {}
        })
      })

      createEffect(() => {
        mode()
        day()
        currentId()
        void load()
      })

      // Keep the newest message in view: pin to the newest edge while the user
      // is already there, and always on the first paint.
      createEffect(() => {
        const list = ordered()
        newestFirst()
        if (!scroller || !list.length) return
        const el = scroller
        const near = newestFirst()
          ? el.scrollTop < 120
          : el.scrollHeight - el.scrollTop - el.clientHeight < 120
        if (!didInitialScroll || near) {
          didInitialScroll = true
          // Record the position we set: the resulting scroll event is ours and
          // is ignored. Auto-follow never advances a read mark.
          el.scrollTop = newestFirst() ? 0 : el.scrollHeight
          expectedScrollTop = el.scrollTop
        }
      })

      const seg = (active: boolean) => ({
        "font-size": "10px",
        padding: "1px 7px",
        "border-radius": "4px",
        border: "1px solid rgba(128,128,128,.35)",
        background: active ? "rgba(128,128,128,.25)" : "transparent",
        "font-weight": active ? "600" : "400",
        opacity: active ? 1 : 0.6,
        cursor: "pointer",
      })

      return (
        <div style={{ display: "flex", "flex-direction": "column", height: "100%", "min-height": "0" }}>
          <div
            style={{
              padding: "8px 10px",
              "border-bottom": "1px solid rgba(128,128,128,.25)",
              display: "flex",
              gap: "6px",
              "align-items": "center",
              "flex-wrap": "wrap",
            }}
          >
            <span style={{ "font-weight": "600" }}>{ctx.t("panel.title")}</span>

            <div style={{ display: "flex", gap: "3px" }}>
              <button style={seg(mode() === "session")} onClick={() => setMode("session")}>
                {ctx.t("panel.session")}
              </button>
              <button style={seg(mode() === "global")} onClick={() => setMode("global")}>
                {ctx.t("panel.global")}
              </button>
            </div>

            <Show when={mode() === "global"}>
              <select
                value={day()}
                onChange={(e) => setDay(e.currentTarget.value)}
                style={{
                  "font-size": "10px",
                  background: "transparent",
                  border: "1px solid rgba(128,128,128,.35)",
                  "border-radius": "4px",
                  padding: "1px 3px",
                  color: "inherit",
                }}
              >
                <For each={days().length ? days() : [day()]}>{(d) => <option value={d}>{d}</option>}</For>
              </select>
            </Show>

            <button
              onClick={flipDir}
              title={newestFirst() ? ctx.t("panel.newest") : ctx.t("panel.oldest")}
              style={{ ...seg(false), "font-size": "11px", padding: "1px 5px" }}
            >
              {newestFirst() ? "↑" : "↓"}
            </button>

            <span style={{ opacity: 0.5, "font-size": "10px", "margin-left": "auto" }}>{recs().length}</span>
            <Show when={err()}>
              <span style={{ color: "#e5534b", "font-size": "10px" }}>{ctx.t("panel.offline")}</span>
            </Show>
          </div>

          <div
            ref={scroller}
            onScroll={onScroll}
            style={{ overflow: "auto", padding: "6px 10px", "font-size": "12px", "line-height": "1.45", flex: "1", "min-height": "0" }}
          >
            <For each={ordered()} fallback={<div style={{ opacity: 0.55 }}>{ctx.t("panel.empty")}</div>}>
              {(s) => {
                const pending = () => unreadOf(s).length
                const first = () => firstUnreadTs(s)

                return (
                  <div style={{ "margin-bottom": "14px" }}>
                    <div
                      onClick={() => {
                        if (mode() === "global") toggleExpanded(s.id)
                      }}
                      style={{
                        position: "sticky",
                        top: "0",
                        "z-index": "2",
                        display: "flex",
                        "align-items": "baseline",
                        gap: "6px",
                        padding: "4px 6px",
                        "margin-bottom": "6px",
                        "border-left": "3px solid rgba(128,128,128,.55)",
                        "border-radius": "3px",
                        background: "rgba(128,128,128,.14)",
                        "backdrop-filter": "blur(6px)",
                        cursor: mode() === "global" ? "pointer" : "default",
                      }}
                    >
                      <Show when={mode() === "global"}>
                        <span
                          title={isExpanded(s.id) ? ctx.t("panel.collapse") : ctx.t("panel.expand")}
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleExpanded(s.id)
                          }}
                          style={{ "font-size": "10px", opacity: 0.6, width: "10px", cursor: "pointer" }}
                        >
                          {isExpanded(s.id) ? "▾" : "▸"}
                        </span>
                      </Show>

                      <Show
                        when={editing() === s.id}
                        fallback={
                          <>
                            <span
                              onClick={(e) => {
                                e.stopPropagation()
                                startEdit(s)
                              }}
                              title={ctx.t("panel.rename")}
                              style={{
                                "font-size": "12px",
                                "font-weight": "700",
                                "letter-spacing": "0.01em",
                                cursor: "pointer",
                                "border-bottom": s.untitled ? "1px dotted rgba(128,128,128,.7)" : "none",
                                opacity: s.untitled ? 0.75 : 1,
                              }}
                            >
                              {s.title}
                            </span>
                            <span style={{ "font-size": "9px", opacity: 0.5, "font-family": "ui-monospace, monospace" }}>
                              {s.shortId}
                            </span>
                            <Show when={pending() > 0}>
                              <span style={{ "font-size": "9px", color: "#4a9eff", "font-weight": "600" }}>
                                • {pending()}
                              </span>
                            </Show>
                            <span style={{ "font-size": "9px", opacity: 0.45, "margin-left": "auto" }}>
                              {s.turns.length} {ctx.t("panel.turns")}
                            </span>
                          </>
                        }
                      >
                        <input
                          value={draft()}
                          placeholder={ctx.t("panel.name")}
                          onClick={(e) => e.stopPropagation()}
                          onInput={(e) => setDraft(e.currentTarget.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void save(s)
                            else if (e.key === "Escape") setEditing("")
                          }}
                          ref={(el) => {
                            setTimeout(() => {
                              el.focus()
                              el.select()
                            }, 0)
                          }}
                          style={{
                            "font-size": "12px",
                            "font-weight": "600",
                            flex: "1",
                            background: "rgba(0,0,0,.18)",
                            border: "1px solid rgba(128,128,128,.5)",
                            "border-radius": "3px",
                            padding: "1px 4px",
                            color: "inherit",
                          }}
                        />
                      </Show>
                    </div>

                    <Show when={isExpanded(s.id)}>
                      <For each={newestFirst() ? [...s.turns].reverse() : s.turns}>
                        {(t, i) => {
                          const id = `${s.id}:${i()}`
                          const interim = t.assistants.slice(0, -1)
                          const conclusion = t.assistants[t.assistants.length - 1]

                          return (
                            <div style={{ "margin-bottom": "10px" }}>
                              <Show when={t.user}>
                                <div
                                  onClick={t.user!.messageID ? () => jumpTo(s.id, t.user!.messageID) : undefined}
                                  onMouseEnter={(e) => {
                                    if (t.user!.messageID) e.currentTarget.style.background = "rgba(74,158,255,.07)"
                                  }}
                                  onMouseLeave={(e) => { e.currentTarget.style.background = "" }}
                                  style={{
                                    "font-size": "11px",
                                    opacity: 0.5,
                                    "white-space": "nowrap",
                                    overflow: "hidden",
                                    "text-overflow": "ellipsis",
                                    "margin-bottom": "3px",
                                    "border-radius": "3px",
                                    cursor: t.user!.messageID ? "pointer" : "default",
                                  }}
                                  title={t.user!.messageID ? ctx.t("panel.jump") : t.user!.text}
                                >
                                  {t.user!.text}
                                  <Show when={t.user!.messageID}>
                                    <span style={{ "margin-left": "4px", opacity: 0.6 }}>↗</span>
                                  </Show>
                                </div>
                              </Show>

                              <Show when={interim.length > 0}>
                                <button
                                  onClick={() => toggle(id)}
                                  style={{
                                    "font-size": "10px",
                                    opacity: 0.6,
                                    background: "transparent",
                                    border: "1px solid rgba(128,128,128,.3)",
                                    "border-radius": "4px",
                                    padding: "0 5px",
                                    "margin-bottom": "5px",
                                    cursor: "pointer",
                                  }}
                                >
                                  <Show when={interim.some((r) => String(r.ts) > readAt(s))}>
                                    <span style={{ color: "#4a9eff", "margin-right": "3px" }}>•</span>
                                  </Show>
                                  {isOpen(id) ? ctx.t("panel.hide") : `${interim.length} ${ctx.t("panel.interim")}`}
                                </button>
                                <Show when={isOpen(id)}>
                                  <For each={interim}>
                                    {(r) => (
                                      <Entry
                                        r={r}
                                        tone="muted"
                                        markdown
                                        unread={String(r.ts) > readAt(s)}
                                        onJump={t.user?.messageID ? () => jumpTo(s.id, t.user!.messageID) : undefined}
                                      />
                                    )}
                                  </For>
                                </Show>
                              </Show>

                              <Show when={conclusion}>
                                <Entry
                                  r={conclusion!}
                                  markdown
                                  unread={String(conclusion!.ts) > readAt(s)}
                                  firstUnread={conclusion!.ts === first()}
                                  onJump={t.user?.messageID ? () => jumpTo(s.id, t.user!.messageID) : undefined}
                                />
                              </Show>

                              <For each={t.errors}>
                                {(r) => (
                                  <Entry
                                    r={r}
                                    tone="error"
                                    unread={String(r.ts) > readAt(s)}
                                    onJump={t.user?.messageID ? () => jumpTo(s.id, t.user!.messageID) : undefined}
                                  />
                                )}
                              </For>

                              <Show when={!t.ended}>
                                <span style={{ "font-size": "10px", opacity: 0.4 }}>{ctx.t("panel.live")}</span>
                              </Show>
                            </div>
                          )
                        }}
                      </For>
                    </Show>
                  </div>
                )
              }}
            </For>
          </div>
        </div>
      )
    }

    const tab: PanelTab = {
      id: PANEL,
      get title() {
        const n = unread()
        return n > 0 ? `${ctx.t("panel.title")} (${n})` : ctx.t("panel.title")
      },
      closable: "compact",
      fallback: true,
    }

    ctx.add(Panel, {
      id: PANEL,
      region: "side",
      width: "narrow",
      mobile: {
        get title() {
          return ctx.t("panel.title")
        },
        order: 45,
        kind: "menu",
      },
      list: (input) => (input.open.includes(PANEL) ? [tab] : []),
      render: (props) => <InboxPanel session={props.session} />,
    })

    ctx.add(MenuItem, (): MenuItem => {
      const session = ctx.sessions.current()

      return {
        menu: "session.panel",
        id: "open",
        get title() {
          return ctx.t("menu.open")
        },
        icon: "file-tree",
        opened: !!session && ctx.layout.state(key, session) !== "closed",
        run: () => {
          if (session) ctx.layout.open(key, session)
        },
      }
    })

    ctx.add(Command, (): Command => ({
      id: "open",
      get title() {
        return ctx.t("command.open")
      },
      run: () => {
        const session = ctx.sessions.current()
        if (session) ctx.layout.open(key, session)
      },
    }))

    return () => {
      try { unsubBadge?.() } catch {}
    }
  },
})
