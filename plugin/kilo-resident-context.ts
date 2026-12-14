import type { Plugin } from "@kilocode/plugin"
import { tool } from "@kilocode/plugin"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const CONTROL_FILE = join(homedir(), ".local", "state", "kilo-resident", "control.json")

function control(): { url: string; token: string } | null {
  try {
    return JSON.parse(readFileSync(CONTROL_FILE, "utf8")) as { url: string; token: string }
  } catch {
    return null
  }
}

type TokenInfo = {
  role?: string
  id?: string
  providerID?: string
  modelID?: string
  model?: { providerID?: string; modelID?: string }
  time?: { created?: number; completed?: number }
  tokens?: {
    total?: number
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number }
  }
}

type Usage = {
  tokens: number
  providerID?: string
  modelID?: string
  messageID: string
  at: number
}

function tokenTotal(t: TokenInfo["tokens"]): number {
  if (!t) return 0
  return t.total ?? (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0)
}

async function call(path: string, init?: RequestInit): Promise<any> {
  const c = control()
  if (!c) throw new Error("kilo-resident bridge is not running")
  const r = await fetch(c.url + path, {
    ...init,
    headers: { "content-type": "application/json", "x-token": c.token, ...(init?.headers ?? {}) },
  })
  const j = await r.json()
  if (!r.ok) throw new Error((j as { error?: string }).error ?? `http ${r.status}`)
  return j
}

/**
 * Explicit, per-session context-length watch backed by the resident bridge. Start it when you want
 * to be told before the context gets too long; it checks on an interval and notifies once when the
 * threshold is crossed, then ends itself. Nothing is sent while under the threshold.
 */
export const KiloResidentContext: Plugin = async ({ directory, client }) => {
  async function lastUsage(sessionID: string): Promise<Usage | null> {
    const r = await client.session.messages({ path: { id: sessionID }, query: { directory, limit: 10 } })
    const msgs = (r.data ?? []) as unknown as { info: TokenInfo }[]
    for (let i = msgs.length - 1; i >= 0; i--) {
      const info = msgs[i]?.info
      if (info?.role !== "assistant") continue
      const tokens = tokenTotal(info.tokens)
      if (!tokens) continue
      return {
        tokens,
        providerID: info.model?.providerID ?? info.providerID,
        modelID: info.model?.modelID ?? info.modelID,
        messageID: info.id ?? "?",
        at: info.time?.completed ?? info.time?.created ?? 0,
      }
    }
    return null
  }

  async function contextLimit(providerID?: string, modelID?: string): Promise<number | undefined> {
    if (!providerID || !modelID) return undefined
    try {
      const r = await client.config.providers({ query: { directory } })
      const p = (r.data?.providers ?? []).find((x) => x.id === providerID)
      return p?.models?.[modelID]?.limit?.context
    } catch {
      return undefined
    }
  }

  return {
    tool: {
      get_context_usage: tool({
        description:
          "Report this session's context size in tokens: the last recorded assistant usage, the model's full context window, percent used and tokens left. Call it to decide whether compaction is near. The value lags one step: it comes from the last completed model call, so tool results appended after that call are not counted.",
        args: {},
        execute: async (_args, context) => {
          const u = await lastUsage(context.sessionID)
          if (!u) {
            return "Context usage unavailable: no assistant message with token usage in the last 10 messages (new session, aborted turn, or the provider did not report usage)."
          }
          const k = (n: number) =>
            n >= 1_000_000
              ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
              : `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`
          const limit = await contextLimit(u.providerID, u.modelID)
          const where = u.providerID && u.modelID ? `${u.providerID}/${u.modelID}` : "unknown model"
          const age = u.at ? `, completed ${Math.max(0, Math.round((Date.now() - u.at) / 1000))}s ago` : ""
          const lag = "Value lags one step (results appended after that call are not counted)."
          if (!limit) {
            return `Context: ${k(u.tokens)} used, context limit unknown for ${where}. Source: ${u.messageID}${age}. ${lag}`
          }
          const pct = Math.round((u.tokens / limit) * 100)
          const left = Math.max(0, limit - u.tokens)
          return `Context: ${k(u.tokens)} / ${k(limit)} (${pct}%), ~${k(left)} left. Model ${where}. Source: ${u.messageID}${age}. ${lag}`
        },
      }),

      start_context_watch: tool({
        description:
          "Start watching this session's context length. Checks every intervalSec; when the context exceeds thresholdK (K tokens), it notifies this session once with your message and stops. Nothing is sent while under the threshold. Use this to get a heads-up before compaction is needed.",
        args: {
          thresholdK: tool.schema.number().describe("threshold in K tokens, e.g. 200 means 200k"),
          message: tool.schema.string().describe("notification text delivered when the threshold is crossed"),
          intervalSec: tool.schema.number().optional().describe("check interval in seconds (default 60)"),
        },
        execute: async (args, context) => {
          const j = await call("/context-watches", {
            method: "POST",
            body: JSON.stringify({ sessionID: context.sessionID, directory, ...args }),
          })
          const w = j.watch as { id: string; threshold: number; intervalSec: number }
          return `Context watch ${w.id} started: every ${w.intervalSec}s, threshold ${Math.round(w.threshold / 1000)}k tokens.`
        },
      }),

      cancel_context_watch: tool({
        description: "Cancel a pending context watch by id.",
        args: { id: tool.schema.string().describe("watch id") },
        execute: async (args, context) => {
          const j = await call("/context-watches/cancel", {
            method: "POST",
            body: JSON.stringify({ id: args.id, sessionID: context.sessionID }),
          })
          const w = j.watch as { id: string } | null
          return w ? `Cancelled ${w.id}` : `No active context watch ${args.id}`
        },
      }),

      list_context_watches: tool({
        description: "List active context watches for this session.",
        args: {},
        execute: async (_args, context) => {
          const j = await call(`/context-watches?sessionID=${encodeURIComponent(context.sessionID)}`)
          const list = (j.watches ?? []).filter((w: { status: string }) => w.status === "watching")
          if (list.length === 0) return "No active context watches."
          return list
            .map((w: { id: string; threshold: number; intervalSec: number; lastTokens?: number; message: string }) => {
              const cur = w.lastTokens != null ? `${Math.round(w.lastTokens / 1000)}k` : "?"
              return `${w.id}  ${cur}/${Math.round(w.threshold / 1000)}k  every ${w.intervalSec}s  ${w.message}`
            })
            .join("\n")
        },
      }),
    },
  }
}
