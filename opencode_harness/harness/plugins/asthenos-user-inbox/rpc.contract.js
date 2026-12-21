/**
 * rpc.contract.js — the inbox RPC contract.
 *
 * Deliberately NOT named `rpc.js`: a root `rpc.js` is a plugin *part* the loader
 * would evaluate specially. This is a plain module imported by both the server
 * part (to register) and the GUI part (to call through ctx.client.rpc).
 *
 * Schemas are permissive JSON Schema — the payload is our own JSONL records.
 */
import { Rpc } from "@opencode/plugin/rpc"

export const InboxRpc = Rpc.define({
  id: "asthenos-user-inbox",
  methods: {
    /** Entries for one day, or recent entries for one session. */
    records: {
      input: {
        type: "object",
        properties: {
          day: { type: "string" },
          since: { type: "string" },
          limit: { type: "number" },
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          day: { type: "string" },
          count: { type: "number" },
          entries: { type: "array", items: { type: "object" } },
        },
        required: ["day", "count", "entries"],
        additionalProperties: false,
      },
    },

    /** Rename a session from the inbox (persists a local title override). */
    rename: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          title: { type: "string" },
        },
        required: ["sessionID", "title"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          title: { type: "string" },
        },
        required: ["ok", "title"],
        additionalProperties: false,
      },
    },

    /** Which days exist. */
    days: {
      output: {
        type: "object",
        properties: { days: { type: "array", items: { type: "string" } } },
        required: ["days"],
        additionalProperties: false,
      },
    },
  },

  events: {
    /** Fired after a record is appended, so a panel can refresh cheaply. */
    appended: {
      schema: {
        type: "object",
        properties: {
          day: { type: "string" },
          kind: { type: "string" },
          ts: { type: "string" },
        },
        required: ["day", "kind", "ts"],
        additionalProperties: false,
      },
    },
  },
})
