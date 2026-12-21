/**
 * asthenos-provenance.js — per-model runtime stamping for the Asthenosphere
 * memory store (opencode half of FEAT-2026-06-25-opencode-parity-provenance M0).
 *
 * Rebuilt 2026-09-23 (the original file was lost; behaviour reconstructed from
 * OPENCODE_MEMORY_PROVENANCE.md + samia/core/frontmatter.py validation rules).
 * Migrated to the OpenCode V2 plugin API 2026-11-15.
 *
 * What it does: opencode memory writes are tagged runtime = "opencode/<provider>/<model>"
 * (samia/core/frontmatter.py validates that exact shape; Claude writes are "main").
 * The plugin tracks each session's live model via the `context` hook, and rewrites
 * the `runtime` arg of any memory-write tool call whose runtime was left at the
 * default ("main") — so the store is auditable per model without model-side
 * cooperation.
 *
 * V1 -> V2: `chat.params` became `ctx.session.hook("context")` (the event carries
 * `sessionID`, `model` and `agent`), and `tool.execute.before` became
 * `ctx.tool.hook("execute.before")` (`event.tool` + mutable `event.input`).
 *
 * Fail-open: any internal error leaves the call untouched.
 */

const DEFAULT_RUNTIME = /^(main)?$/;

import { appendFileSync as _apx, mkdirSync as _mkx } from "node:fs";

// Load marker — positive proof of initialization (canary fix, 2026-09-24).
try {
  const _f = `${process.env.HOME}/.local/share/asthenos/harness/plugin-loads.jsonl`;
  _mkx(_f.slice(0, _f.lastIndexOf("/")), { recursive: true });
  _apx(_f, JSON.stringify({ ts: new Date().toISOString(), plugin: "asthenos-provenance", api: "v2", pid: process.pid }) + "\n");
} catch {}

/** Debug trace — what the hooks actually see (ASTHENOS_DEBUG=1 only). */
function trace(obj) {
  try {
    if (process.env.ASTHENOS_DEBUG !== "1") return;
    const f = `${process.env.HOME}/.local/share/asthenos/harness/provenance-trace.jsonl`;
    _mkx(f.slice(0, f.lastIndexOf("/")), { recursive: true });
    _apx(f, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n");
  } catch { /* ignore */ }
}

export default {
  id: "asthenos-provenance",

  async setup(ctx) {
    /** sessionID -> {provider, model} */
    const sessionModel = new Map();

    function noteSession(sessionID, m) {
      try {
        if (!sessionID) return;
        const provider = m?.providerID ?? m?.provider?.id ?? m?.provider;
        const model = m?.id ?? m?.modelID;
        if (provider && model) {
          sessionModel.set(sessionID, { provider: String(provider), model: String(model) });
          if (sessionModel.size > 500) {
            sessionModel.delete(sessionModel.keys().next().value); // simple LRU
          }
        }
      } catch { /* ignore */ }
    }

    // Captures the live model per session (fires right before each LLM call).
    await ctx.session.hook("context", (event) => {
      noteSession(event?.sessionID, event?.model);
      trace({
        hook: "params", sessionID: event?.sessionID,
        providerID: event?.model?.providerID, modelId: event?.model?.id,
        agent: event?.agent,
      });
    });

    await ctx.tool.hook("execute.before", (event) => {
      try {
        const tool = String(event?.tool ?? "");
        trace({
          hook: "tool", tool, sessionID: event?.sessionID,
          hit: tool.includes("memory") && tool.endsWith("memory_write_node"),
        });
        if (!tool.includes("memory") || !tool.endsWith("memory_write_node")) return;

        if (!event.input || typeof event.input !== "object") event.input = {};
        const current = event.input.runtime;
        if (current && !DEFAULT_RUNTIME.test(String(current))) return; // explicit tag wins

        const sess = sessionModel.get(event?.sessionID);
        trace({ hook: "stamp", found: Boolean(sess), sess });
        if (!sess) return; // unknown session — leave default rather than guess

        // Model hygiene: providerID is its own segment; model id may already
        // carry the provider prefix in some builds — strip to keep the
        // samia-validated shape opencode/<provider>/<model>.
        let provider = sess.provider;
        let model = sess.model;
        if (model.startsWith(provider + "/")) model = model.slice(provider.length + 1);

        // Mutate IN PLACE — replacing the args object was not picked up by the
        // executor in V1 (canary 2026-09-24: reassignment left runtime="main").
        event.input.runtime = `opencode/${provider}/${model}`;
        trace({ hook: "stamped", runtime: event.input.runtime });
      } catch { /* fail open */ }
    });
  },
};
