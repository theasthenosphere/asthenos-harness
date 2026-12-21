#!/usr/bin/env python3
"""Asthenosphere Control Panel — Tkinter diagnostics for the agent stack.

Replaces the autopilot-only ap-gui. Five tabs over the whole runtime:

  Overview   doctor findings (ranked) + host + autopilot/watchdog summary
  Autopilot  the original controls, plus target + routing detail
  Sessions   live session table with health flags
  Logs       real-time follow of autopilot / rounds / watchdog / done
  Watchdog   per-session breaker state + recent log

Design rules:
  - Nothing here talks to the model. Buttons shell out to the `ap` CLI, which
    is a filesystem action. Diagnostics are read-only (see asthenos_diag.py).
  - Tkinter (not DPG) matches the Atoms GUI precedent.
  - Every collector is fail-open: a missing source degrades to a visible gap,
    never a traceback dialog. The point is to explain silence.
  - Off-thread for anything that touches disk or spawns a process, so the UI
    never blocks on a slow `pgrep` or a large jsonl file. Workers hand results
    back through a Queue and the Tk main thread drains it — Tk's after() is NOT
    thread-safe, so calling it from a worker is a latent crash.

Run:  asthenos-cp        (or python3 ap_gui.py)
"""
from __future__ import annotations

import json
import queue
import subprocess
import sys
import threading
import time
import tkinter as tk
from pathlib import Path
from tkinter import scrolledtext, ttk

HERE = Path(__file__).resolve().parent
AP = HERE / "ap"
sys.path.insert(0, str(HERE))
import asthenos_diag as diag  # noqa: E402

BG = "#1e1e2e"
PANEL = "#181825"
FG = "#cdd6f4"
DIM = "#a6adc8"
ACCENT = "#89b4fa"
WARN = "#f38ba8"
GOOD = "#a6e3a1"
ORANGE = "#fab387"
LEVEL_COLOR = {"error": WARN, "warn": ORANGE, "info": ACCENT, "ok": GOOD}

STREAMS = {
    "autopilot": diag.AP_LOG,
    "rounds": diag.ROUNDS,
    "watchdog": diag.WD_LOG,
    "done": diag.DONE,
}


class App(tk.Tk):
    """Control panel. refresh() is cheap; heavy reads run on a worker thread."""

    POLL_MS = 3000
    LOG_POLL_MS = 1000

    def __init__(self) -> None:
        super().__init__()
        self.title("Asthenosphere — control panel")
        self.configure(bg=BG)
        self.geometry("1000x660")
        self.minsize(880, 560)
        self.fg, self.dim, self.accent, self.warn, self.good = FG, DIM, ACCENT, WARN, GOOD

        self._log_seen: dict[str, int] = {}
        self._log_follow = True
        self._busy = False
        # Workers push (method_name, args) here; the Tk thread drains it.
        # Tk's after() is not thread-safe, so this is the only legal handoff.
        self._q: "queue.Queue[tuple[str, tuple]]" = queue.Queue()

        self._style()
        self._header()
        self._tabs()
        self._build_overview()
        self._build_autopilot()
        self._build_sessions()
        self._build_logs()
        self._build_watchdog()

        self.after(150, self._refresh_async)
        self.after(120, self._drain)
        self.after(self.POLL_MS, self._poll_data)
        self.after(self.LOG_POLL_MS, self._poll_logs)

    def _poll_data(self) -> None:
        """Periodic non-log refresh. Self-rescheduling; skips a cycle if the
        previous one is still mid-flight so slow collectors never stack."""
        if not self._busy:
            self._refresh_async()
        self.after(self.POLL_MS, self._poll_data)

        self.protocol("WM_DELETE_WINDOW", self.destroy)

    def _drain(self) -> None:
        """Main-thread queue drain. All UI mutation happens in here."""
        try:
            while True:
                meth, args = self._q.get_nowait()
                getattr(self, meth)(*args)
        except queue.Empty:
            pass
        except Exception as e:  # noqa: BLE001
            # never let a bad payload kill the drain loop
            try:
                self._write(self.ov, f"! ui error: {type(e).__name__}: {e}")
            except Exception:
                pass
        self.after(120, self._drain)

    def _spawn(self, target) -> None:
        threading.Thread(target=target, daemon=True).start()

    # ── chrome ──────────────────────────────────────────────────────────────

    def _style(self) -> None:
        s = ttk.Style(self)
        try:
            s.theme_use("clam")
        except tk.TclError:
            pass
        s.configure("TNotebook", background=BG, borderwidth=0, tabmargins=(0, 4, 0, 0))
        s.configure("TNotebook.Tab", background=PANEL, foreground=DIM,
                    padding=(16, 7), borderwidth=0)
        s.map("TNotebook.Tab", background=[("selected", BG)], foreground=[("selected", ACCENT)])
        s.configure("Treeview", background=PANEL, fieldbackground=PANEL, foreground=FG,
                    rowheight=22, borderwidth=0)
        s.configure("Treeview.Heading", background="#313244", foreground=FG,
                    borderwidth=0, relief="flat")
        s.map("Treeview", background=[("selected", "#45475a")])

    def _header(self) -> None:
        top = tk.Frame(self, bg=BG)
        top.pack(fill="x", padx=16, pady=(12, 4))
        self.head_lbl = tk.Label(top, text="…", bg=BG, fg=ACCENT,
                                 font=("TkDefaultFont", 14, "bold"))
        self.head_lbl.pack(side="left")
        self.sub_lbl = tk.Label(top, text="", bg=BG, fg=DIM, font=("TkDefaultFont", 9))
        self.sub_lbl.pack(side="right")

    def _tabs(self) -> None:
        self.nb = ttk.Notebook(self)
        self.nb.pack(fill="both", expand=True, padx=12, pady=(0, 12))
        self.t_over = tk.Frame(self.nb, bg=BG)
        self.t_auto = tk.Frame(self.nb, bg=BG)
        self.t_sess = tk.Frame(self.nb, bg=BG)
        self.t_logs = tk.Frame(self.nb, bg=BG)
        self.t_wd = tk.Frame(self.nb, bg=BG)
        for f, name in ((self.t_over, "Overview"), (self.t_auto, "Autopilot"),
                        (self.t_sess, "Sessions"), (self.t_logs, "Logs"),
                        (self.t_wd, "Watchdog")):
            self.nb.add(f, text=name)

    def _btn(self, parent, label, cmd, color=DIM, **kw):
        return tk.Button(parent, text=label, command=cmd, bg="#313244", fg=color,
                         activebackground="#45475a", activeforeground=color,
                         relief="flat", borderwidth=0, padx=10, pady=5,
                         font=("TkDefaultFont", 9), cursor="hand2", **kw)

    def _mk_text(self, parent, height=12):
        t = scrolledtext.ScrolledText(parent, bg="#11111b", fg=FG, insertbackground=FG,
                                     font=("TkFixedFont", 9), relief="flat", borderwidth=0,
                                     height=height)
        t.configure(state="disabled")
        return t

    def _write(self, widget, text, follow=True) -> None:
        """Append to a log widget. Trims hard so a long-running panel can't eat RAM."""
        lines = text.rstrip("\n").split("\n")
        if not lines or lines == [""]:
            return
        widget.configure(state="normal")
        if int(widget.index("end-1c").split(".")[0]) > 4000:
            widget.delete("1.0", "1500.0")
        for ln in lines:
            widget.insert("end", ln + "\n")
        if follow:
            widget.see("end")
        widget.configure(state="disabled")

    # ── Overview tab ────────────────────────────────────────────────────────

    def _build_overview(self) -> None:
        f = self.t_over
        bar = tk.Frame(f, bg=BG)
        bar.pack(fill="x", padx=12, pady=(8, 4))
        self._btn(bar, "Run doctor", self._refresh_async, ACCENT).pack(side="left")
        self._btn(bar, "Open ~/.local/share/asthenos", self._open_dir, DIM).pack(side="left", padx=6)
        self._btn(bar, "Copy findings", self._copy_findings, DIM).pack(side="left")

        self.ov_sum = tk.Label(f, text="", bg=BG, fg=DIM, font=("TkDefaultFont", 9),
                               justify="left", anchor="w")
        self.ov_sum.pack(fill="x", padx=16, pady=(4, 2))
        self.ov = self._mk_text(f, height=22)
        self.ov.pack(fill="both", expand=True, padx=12, pady=(0, 10))
        self._findings: list[dict] = []

    def _copy_findings(self) -> None:
        self.clipboard_clear()
        self.clipboard_append(self.ov.get("1.0", "end"))

    def _open_dir(self) -> None:
        subprocess.Popen(["xdg-open", str(diag.ASTH)])

    # ── Autopilot tab ───────────────────────────────────────────────────────

    def _build_autopilot(self) -> None:
        f = self.t_auto
        self.auto_lbl = tk.Label(f, text="…", bg=BG, fg=GOOD,
                                 font=("TkDefaultFont", 13, "bold"), anchor="w")
        self.auto_lbl.pack(fill="x", padx=16, pady=(10, 2))
        self.auto_sess = tk.Label(f, text="", bg=BG, fg=DIM, font=("TkDefaultFont", 9),
                                  justify="left", anchor="w")
        self.auto_sess.pack(fill="x", padx=16)

        bar = tk.Frame(f, bg=BG)
        bar.pack(fill="x", padx=16, pady=10)
        for col, (lbl, cmd, colr) in enumerate((
                ("Arm", self.do_on, GOOD), ("Disarm", self.do_off, DIM),
                ("Pause", self.do_pause, WARN), ("Unpause", self.do_unpause, WARN),
                ("Reset timer", self.do_timer, ACCENT), ("Full reset", self.do_reset, ACCENT))):
            self._btn(bar, lbl, cmd, colr).grid(row=0, column=col, padx=3)

        self.auto_out = self._mk_text(f, height=16)
        self.auto_out.pack(fill="both", expand=True, padx=12, pady=(0, 10))

    def do_on(self):      self.run_ap("on")
    def do_off(self):     self.run_ap("off")
    def do_pause(self):   self.run_ap("pause")
    def do_unpause(self): self.run_ap("resume")
    def do_timer(self):   self.run_ap("reset-timer")
    def do_reset(self):   self.run_ap("reset")

    def run_ap(self, *args: str) -> None:
        def work():
            try:
                r = subprocess.run([str(AP), *args], capture_output=True, text=True, timeout=30)
                body = (r.stdout or "") + (r.stderr or "")
            except Exception as e:  # noqa: BLE001
                body = f"error: {e}"
            self._q.put(("_ap_done", (args, body)))
        self._spawn(work)

    def _ap_done(self, args, body) -> None:
        self._write(self.auto_out, f"$ ap {' '.join(args)}\n{body}")
        self.nb.select(self.t_auto)
        self._busy = False
        self._refresh_async()

    # ── Sessions tab ────────────────────────────────────────────────────────

    def _build_sessions(self) -> None:
        f = self.t_sess
        bar = tk.Frame(f, bg=BG)
        bar.pack(fill="x", padx=12, pady=(8, 4))
        self._btn(bar, "Refresh", self._refresh_async, ACCENT).pack(side="left")
        self._btn(bar, "Target this session", self._target_sess, GOOD).pack(side="left", padx=6)
        hint = tk.Label(bar, text="select a row, then Target — sets enabled.session",
                        bg=BG, fg=DIM, font=("TkDefaultFont", 8))
        hint.pack(side="left", padx=4)

        cols = ("id", "age", "title", "agent", "model", "flag")
        self.tree = ttk.Treeview(f, columns=cols, show="headings")
        for c, w, anchor in (("id", 250, "w"), ("age", 60, "e"), ("title", 240, "w"),
                             ("agent", 70, "w"), ("model", 190, "w"), ("flag", 130, "w")):
            self.tree.heading(c, text=c)
            self.tree.column(c, width=w, anchor=anchor)
        self.tree.pack(fill="both", expand=True, padx=12, pady=(0, 10))
        self.tree.tag_configure("degen", foreground=WARN)
        self.tree.tag_configure("target", background="#45475a")
        self.tree.bind("<Double-1>", lambda _e: self._target_sess())
        self._sess_cache: list[dict] = []

    def _target_sess(self) -> None:
        sel = self.tree.selection()
        if not sel:
            return
        sid = sel[0]
        self.run_ap("set", f"session={sid}")

    # ── Logs tab ────────────────────────────────────────────────────────────

    def _build_logs(self) -> None:
        f = self.t_logs
        bar = tk.Frame(f, bg=BG)
        bar.pack(fill="x", padx=12, pady=(8, 4))
        self.stream_sel = tk.StringVar(value="autopilot")
        for name in STREAMS:
            tk.Radiobutton(bar, text=name, variable=self.stream_sel, value=name,
                           command=self._switch_stream, bg=BG, fg=DIM,
                           selectcolor=PANEL, activebackground=BG, activeforeground=ACCENT,
                           font=("TkDefaultFont", 9)).pack(side="left", padx=(0, 10))
        self.follow_btn = self._btn(bar, "Follow: on", self._toggle_follow, GOOD)
        self.follow_btn.pack(side="left", padx=6)
        self._btn(bar, "Clear", self._clear_logs, DIM).pack(side="left")
        self._btn(bar, "Copy", self._copy_logs, DIM).pack(side="left", padx=6)
        self.log_lbl = tk.Label(bar, text="", bg=BG, fg=DIM, font=("TkFixedFont", 8))
        self.log_lbl.pack(side="right")

        self.logs = self._mk_text(f, height=26)
        self.logs.pack(fill="both", expand=True, padx=12, pady=(0, 10))

    def _switch_stream(self):
        self.logs.configure(state="normal")
        self.logs.delete("1.0", "end")
        self.logs.configure(state="disabled")
        self._log_seen.clear()
        self._poll_logs()

    def _toggle_follow(self):
        self._log_follow = not self._log_follow
        self.follow_btn.configure(fg=GOOD if self._log_follow else DIM,
                                  text=f"Follow: {'on' if self._log_follow else 'off'}")
        if self._log_follow:
            self._poll_logs()

    def _clear_logs(self):
        self.logs.configure(state="normal")
        self.logs.delete("1.0", "end")
        self.logs.configure(state="disabled")
        self._log_seen[self.stream_sel.get()] = 0

    def _copy_logs(self):
        self.clipboard_clear()
        self.clipboard_append(self.logs.get("1.0", "end"))

    def _poll_logs(self) -> None:
        name = self.stream_sel.get()

        def work():
            path = STREAMS[name]
            if not path.exists():
                out, n, rot = f"! no such log: {path}", 0, True
            else:
                rows, n, rot = diag.stream_delta(path, self._log_seen.get(name, 0), 400)
                out = "\n".join(json.dumps({k: v for k, v in r.items()
                                            if k in ("ts", "session", "action", "reason",
                                                     "model", "provider", "item", "evidence",
                                                     "count", "ok")}, default=str) for r in rows)
            self._q.put(("_apply_log", (name, n, out, rot)))
        self._spawn(work)
        self.after(self.LOG_POLL_MS, self._poll_logs)

    def _apply_log(self, name, n, text, rot) -> None:
        # Only the active stream is rendered; switching clears in _switch_stream.
        if name != self.stream_sel.get():
            self._log_seen[name] = n
            return
        if rot or self.logs.index("end-1c").split(".")[0] == "1.0":
            self.logs.configure(state="normal")
            self.logs.delete("1.0", "end")
            self.logs.configure(state="disabled")
        self._write(self.logs, text, self._log_follow)
        self._log_seen[name] = n
        p = STREAMS[name]
        age = diag.human_age(diag.file_age_s(p))
        self.log_lbl.configure(text=f"{name}  ({n} total)  last-write {age} ago")

    # ── Watchdog tab ────────────────────────────────────────────────────────

    def _build_watchdog(self) -> None:
        f = self.t_wd
        self.wd_sum = tk.Label(f, text="…", bg=BG, fg=DIM, font=("TkDefaultFont", 9),
                               justify="left", anchor="w")
        self.wd_sum.pack(fill="x", padx=16, pady=(10, 2))
        cols = ("session", "band", "runs", "stoodDown", "lastDegenMid")
        self.wd_tree = ttk.Treeview(f, columns=cols, show="headings", height=6)
        for c, w, a in (("session", 250, "w"), ("band", 70, "w"), ("runs", 60, "e"),
                        ("stoodDown", 90, "w"), ("lastDegenMid", 320, "w")):
            self.wd_tree.heading(c, text=c)
            self.wd_tree.column(c, width=w, anchor=a)
        self.wd_tree.pack(fill="x", padx=12, pady=(4, 8))
        self.wd_tree.tag_configure("down", foreground=WARN)
        self.wd_out = self._mk_text(f, height=12)
        self.wd_out.pack(fill="both", expand=True, padx=12, pady=(0, 10))

    # ── refresh ─────────────────────────────────────────────────────────────

    def _refresh_async(self) -> None:
        if self._busy:
            return
        self._busy = True

        def work():
            try:
                snap = diag.snapshot()
                findings = diag.doctor()
            except Exception as e:  # noqa: BLE001
                snap, findings = None, [{"level": "error", "code": "collector-crash",
                                         "what": str(e), "why": "", "fix": ""}]
            self._q.put(("_apply_refresh", (snap, findings)))
        self._spawn(work)

    def _apply_refresh(self, snap, findings) -> None:
        self._busy = False
        try:
            self._apply(snap, findings)
        except Exception as e:  # noqa: BLE001
            self._write(self.ov, f"! render error: {type(e).__name__}: {e}")

    def _apply(self, snap, findings) -> None:
        self._findings = findings
        ap, wd, host = snap["autopilot"], snap["watchdog"], snap["host"]
        loop, cfg = ap["loop"], ap["cfg"]

        # header
        if not ap["exists"]:
            head, color = "DISARMED", DIM
        elif ap["paused"]:
            head, color = "PAUSED", WARN
        else:
            head, color = "ARMED", GOOD
        self.head_lbl.configure(text=head, fg=color)
        n_err = sum(1 for f in findings if f["level"] == "error")
        n_warn = sum(1 for f in findings if f["level"] == "warn")
        self.sub_lbl.configure(
            text=f"{n_err} error / {n_warn} warn   host={'up' if host['alive'] else 'DOWN'} "
                 f"({host['pid_count']} procs)   log {diag.human_age(ap['log_age_s'])} ago   "
                 f"· refreshed {time.strftime('%H:%M:%S')}")

        # autopilot
        eff = ap["eff"]
        wtxt = ""
        if ap["window_left_h"] is not None:
            wtxt = (f"   window {ap['elapsed_h']:.1f}h / {ap['window_h']}h used"
                    f"   ({eff.get('supervision')})")
            if ap["window_left_h"] <= 0:
                wtxt += "  EXPIRED"
        self.auto_lbl.configure(text=f"{head}{wtxt}", fg=color)
        rows = []
        for sid, st in loop.items():
            tag = ("STOOD DOWN: " + str(st.get("standDownReason", ""))) if st.get("stoodDown") \
                else (f"consec={st.get('consecutive', 0)}" if (st.get("consecutive") or 0) else "ok")
            rows.append(f"  {sid}  {tag}  ctx={st.get('tokensCtx', 0)} "
                        f"done={st.get('done', 0)} tok={st.get('tokensTotal', 0)}")
        self.auto_sess.configure(text="\n".join(rows[:6]) if rows else "  (no loop state)")

        # sessions table
        for iid in self.tree.get_children():
            self.tree.delete(iid)
        targets = set(diag.target_sessions(cfg, loop))
        for s in snap["sessions"]:
            h = diag.session_health(s["id"])
            flags = []
            if h.get("degenerate"):
                flags.append("DEGENERATE")
            elif h.get("trailing_empty_assistant"):
                flags.append("empty in-flight")
            tags = []
            if h.get("degenerate"):
                tags.append("degen")
            if s["id"] in targets:
                flags.insert(0, "TARGET")
                tags.append("target")
            self.tree.insert("", "end", iid=s["id"],
                             values=(s["id"], diag.human_age(s["age_s"]),
                                     (s["title"] or "")[:40], s["agent"] or "-",
                                     (s["model"] or "-")[:26], " ".join(flags)),
                             tags=tuple(tags))

        # overview text
        self.ov_sum.configure(
            text=f"autopilot log {diag.human_age(ap['log_age_s'])} ago   "
                 f"rounds {diag.human_age(ap['rounds_age_s'])} ago   "
                 f"watchdog log {wd['log_age']} ago   "
                 f"swarm {'present' if snap['swarm']['present'] else 'absent'}")
        self.ov.configure(state="normal")
        self.ov.delete("1.0", "end")
        for fd in findings:
            c = LEVEL_COLOR.get(fd["level"], FG)
            self.ov.insert("end", f"{fd['level'].upper():<5} ", c)
            self.ov.insert("end", f"{fd['code']}\n", (FG, "bold"))
            self.ov.insert("end", f"      {fd['what']}\n", FG)
            if fd["why"]:
                self.ov.insert("end", f"      why: {fd['why']}\n", DIM)
            if fd["fix"]:
                self.ov.insert("end", f"      fix: {fd['fix']}\n\n", ACCENT)
        self.ov.configure(state="disabled")

        # watchdog
        self.wd_sum.configure(
            text=f"{wd['sessions']} sessions   down={len(wd['any_down'])}   "
                 f"open-degenerate={len(wd['degen_open'])}   "
                 f"scrubs(last 400)={wd['scrub_count_recent']}")
        for iid in self.wd_tree.get_children():
            self.wd_tree.delete(iid)
        for sid, st in wd["state"].items():
            if not isinstance(st, dict):
                continue
            self.wd_tree.insert("", "end", iid=sid,
                                values=(sid, st.get("band"), st.get("runs"),
                                        st.get("stoodDown"), st.get("lastDegenMid") or "-"),
                                tags=("down",) if st.get("stoodDown") else ())
        if self.wd_out.index("end-1c").split(".")[0] == "1.0":
            self._write(self.wd_out, "\n".join(
                json.dumps({k: v for k, v in r.items()
                            if k in ("ts", "session", "action", "reason", "count")},
                           default=str) for r in wd["tail"]), False)


if __name__ == "__main__":
    if not AP.exists():
        sys.exit(f"missing CLI: {AP}")
    App().mainloop()
