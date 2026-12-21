/**
 * asthenos-recall.js — automatic per-turn memory recall for opencode
 * (rebuilt 2026-09-23; migrated to the OpenCode V2 plugin API 2026-11-15).
 *
 * V2 flow — one hook instead of two. V1 used `chat.message` to capture the
 * user text and `experimental.chat.system.transform` to inject it. In V2 the
 * `context` hook runs immediately before every model request and carries BOTH
 * `agent` (for the subagent guard) and `messages` (for the user text), so the
 * capture and the injection collapse into a single registration.
 *
 * Guards (semantics preserved):
 *   - Kill-switch: env ASTHENOS_RECALL=0.
 *   - Subagent sessions are skipped via `event.agent` — recall runs for
 *     primary-agent turns only, so Task spawns don't multiply recall calls.
 *   - Turn-scoped: one recall per distinct user message per session, so the
 *     tool-call continuations inside a single turn do not re-run it.
 *   - Fail-open everywhere: a recall error can never break a turn.
 */
import { spawn } from "node:child_process";
import { appendFileSync as _apx, mkdirSync as _mkx } from "node:fs";

const RECALL_BIN = `${process.env.HOME}/.config/opencode/bin/asthenos_recall.py`;
const SUBAGENT_HINT = /(explore|general|warrior|title|summary|compaction)/i;
const PRIMARY = new Set(["build", "plan", "opencode", "main", "lead"]);
const TIMEOUT_MS = 2_000;

function recallSync(query, topK) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn("python3", [RECALL_BIN, query, String(topK)], {
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env },
      });
    } catch { return finish(""); }
    const killer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} ; finish(""); }, TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; if (out.length > 4000) { try { child.kill("SIGKILL"); } catch {} } });
    child.on("error", () => { clearTimeout(killer); finish(""); });
    child.on("close", () => { clearTimeout(killer); finish(out.trim()); });
  });
}

/** Newest user message text, defensively shaped — V2 message parts vary. */
function lastUserText(messages) {
  try {
    const arr = Array.isArray(messages) ? messages : [];
    for (let i = arr.length - 1; i >= 0; i--) {
      const m = arr[i];
      if (!m || m.role !== "user") continue;
      const parts = m.parts ?? m.content;
      if (Array.isArray(parts)) {
        const t = parts
          .filter((p) => p && p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n");
        if (t) return t.slice(0, 2000);
      }
      if (typeof m.text === "string") return m.text.slice(0, 2000);
    }
  } catch { /* fall through */ }
  return "";
}

function token(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `${s.length}:${h.toString(36)}`;
}

// Load marker — positive proof of initialization (canary fix, 2026-09-24).
try {
  const _f = `${process.env.HOME}/.local/share/asthenos/harness/plugin-loads.jsonl`;
  _mkx(_f.slice(0, _f.lastIndexOf("/")), { recursive: true });
  _apx(_f, JSON.stringify({ ts: new Date().toISOString(), plugin: "asthenos-recall", api: "v2", pid: process.pid }) + "\n");
} catch {}

export default {
  id: "asthenos-recall",

  async setup(ctx) {
    /** sessionID -> token of the last user message we already recalled for */
    const seen = new Map();

    await ctx.session.hook("context", async (event) => {
      try {
        if (process.env.ASTHENOS_RECALL === "0") return;

        const agent = String(event?.agent ?? "");
        const isPrimary = agent === "" || PRIMARY.has(agent) || !SUBAGENT_HINT.test(agent);
        if (!isPrimary) return;

        const text = lastUserText(event?.messages);
        if (text.trim().length < 8) return;
        // Skip autopilot's own continuation prompts (sentinel) — recalling on
        // them would recall the recall loop, not new human intent.
        if (text.startsWith("[asthenos-autopilot]")) return;

        const tok = token(text);
        if (seen.get(event.sessionID) === tok) return; // already recalled this turn
        seen.set(event.sessionID, tok);
        if (seen.size > 200) seen.delete(seen.keys().next().value);

        const hits = await recallSync(text, 3);
        if (!hits) return;

        // Scrub bang-runs: never inject degenerate-model artifacts into the
        // system prompt (poison-loop hygiene, 2026-09-26).
        const block =
          `## STAM/TIDE recall (auto-injected; may be stale)\n` +
          `${hits.replace(/[!！]{4,}/g, "!!!")}\n` +
          `For prior decisions or project history, use memory_search and memory_read_node for relevant context. Verify important claims against current source.`;

        if (Array.isArray(event.system)) event.system.push({ type: "text", text: block });
      } catch { /* fail open */ }
    });
  },
};
