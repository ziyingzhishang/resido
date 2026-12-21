/**
 * Resido MCP Tool, Resource, and Prompt Handlers.
 *
 * Directly backed by Resido's pure Node 24 + built-in node:sqlite (Schema v12)
 * attention-budget governance engine (`@resido/core`).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  openStore,
  VALID_SLOTS,
  VALID_SCOPES,
  redactSecrets,
  normalizeProjectKey,
  looksLikeHardConstraint,
} from "@resido/core/store";
import {
  renderWorkingSet,
  normalizeSlotName,
  DEFAULT_WORKSET_MAX_TOKENS,
} from "@resido/core/workset";
import {
  computeFeedbackMultiplier,
  extractCueTokens,
} from "@resido/core/recall";
import {
  evaluateSnrTrigger,
  DEFAULT_SNR_CONFIG,
} from "@resido/core/snr";
import {
  estimateTokens,
  computeKvAwareRoi,
  evaluateKvMutationRoi,
} from "@resido/core/tokens";
import {
  inspectEventMedia,
  selectOffloadableToolImagesFromEvents,
  formatEventTextWithMedia,
} from "@resido/core/media";
import {
  reduceExecutionState,
  extractExecutionStateFromWorkingSet,
  normalizeExecutionItems,
  countExecutionItems,
  ensureExecutionStateMaterialized,
} from "@resido/core/execution";

export const MCP_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return String(pkg.version || "0.5.0");
  } catch {
    return "0.5.0";
  }
})();

export const DEFAULT_DB_PATH = path.join(os.homedir(), ".resido", "resido.db");

export const TOOLS = Object.freeze([
  {
    name: "resido_workset",
    description:
      "Render Resido's deterministic attention-budgeted working set for a session/project. " +
      "Tier-0a (user_locked) and Tier-0b (auto_protected) constitutional invariants are exempt from eviction; " +
      "remaining memory slots are packed strictly within max_tokens.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session identifier (defaults to server session)." },
        project_key: { type: "string", description: "Workspace path or project identifier for strict isolation." },
        max_tokens: { type: "integer", minimum: 100, maximum: 32000, description: "Attention budget cap in tokens (default: 2500)." },
        include_shared: { type: "boolean", description: "Include same-project and global shared memories (default: true)." },
        execution_plan: {
          description: "Optional live execution plan snapshot (array of {title|content|step, status} or {todos|steps|plan}) rendered as Tier 0.5 (<=600 tok); when omitted, inherits latest folded Tier 0.5 plan.",
          oneOf: [{ type: "array" }, { type: "object" }],
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resido_remember",
    description:
      "Record a typed semantic memory slot into Resido's SQLite store with automatic secret redaction " +
      "and strict project_key isolation. Hard constraints automatically activate Tier-0b auto-protection; " +
      "pass lock=true to pin as a Tier-0a immutable constitutional invariant.",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "Concise distilled conclusion, rule, decision, or fact (max 400 chars)." },
        slot: {
          type: "string",
          enum: ["goal", "constraint", "decision", "progress", "verified_state", "open_issue", "open_questions", "next_step", "next_action", "note"],
          description: "Semantic slot type (supports Strict 6-Slot Schema v2 aliases: verified_state→progress, open_questions→open_issue, next_action→next_step; default: constraint).",
        },
        scope: {
          type: "string",
          enum: ["session", "project", "global"],
          description: "Visibility scope (default: session).",
        },
        lock: { type: "boolean", description: "Pin as Tier-0a user_locked constitutional invariant (default: false)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional semantic tags for zero-lexical-overlap recall." },
        source_seqs: { type: "array", items: { type: "integer" }, description: "Optional provenance message sequence indices." },
        session_id: { type: "string", description: "Session identifier." },
        project_key: { type: "string", description: "Workspace path or project identifier." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resido_recall",
    description:
      "Hybrid FTS5 + CJK substring + semantic tag recall across active and archived memories, " +
      "strictly isolated by session/project_key, hiding superseded predecessors and weighting by Bayesian citation feedback.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Search cue, keywords, code identifier, or topic." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum memories to return (default: 8)." },
        include_archived: { type: "boolean", description: "Also search archived/resolved cold recall pool (default: true)." },
        cited_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional memory IDs from a previous recall that proved useful (updates Bayesian feedback).",
        },
        session_id: { type: "string" },
        project_key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resido_evolve",
    description:
      "Delta v2 memory evolution chain: atomically supersede an outdated memory with updated truth " +
      "(archiving the predecessor and linking supersedes_id to prevent contradictions), or inspect a memory's lineage.",
    inputSchema: {
      type: "object",
      required: ["memory_id"],
      properties: {
        mode: { type: "string", enum: ["supersede", "lineage"], description: "Operation mode (default: supersede)." },
        memory_id: { type: "string", description: "Target memory ID to supersede or inspect." },
        content: { type: "string", description: "Replacement memory content (required when mode=supersede)." },
        slot: { type: "string", enum: ["goal", "constraint", "decision", "progress", "verified_state", "open_issue", "open_questions", "next_step", "next_action", "note"] },
        scope: { type: "string", enum: ["session", "project", "global"] },
        lock: { type: "boolean", description: "Whether the replacement memory should be user_locked." },
        tags: { type: "array", items: { type: "string" } },
        source_seqs: { type: "array", items: { type: "integer" } },
        session_id: { type: "string" },
        project_key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resido_govern",
    description:
      "Constitutional lifecycle & safety governance: lock/unlock/unprotect/resolve/archive/delete/restore a memory, " +
      "undo the last curation operation, or atomically roll back a fold checkpoint's SQLite memory snapshot.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["lock", "unlock", "unprotect", "resolve", "archive", "delete", "restore", "undo", "rollback_checkpoint"],
          description: "Governance action to execute.",
        },
        memory_id: { type: "string", description: "Target memory ID (required for memory lifecycle actions)." },
        checkpoint_id: { type: "string", description: "Checkpoint ID (optional for rollback_checkpoint; defaults to latest applied checkpoint)." },
        session_id: { type: "string" },
        project_key: { type: "string", description: "Workspace project key for strict scope verification." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resido_snr_check",
    description:
      "Run Resido's zero-LLM (<1 ms) Foldable-Span SNR & 3-Arm Cold-Start Trigger probe on a conversation transcript " +
      "to decide whether the session should fold low-signal noise now.",
    inputSchema: {
      type: "object",
      required: ["messages"],
      properties: {
        messages: {
          type: "array",
          description: "Ordered conversation messages from oldest to newest.",
          items: {
            type: "object",
            required: ["role", "content"],
            properties: {
              role: { type: "string", enum: ["system", "user", "assistant", "tool"] },
              content: {
                description: "Message text or multimodal content blocks array (OpenAI image_url / Anthropic source / DSH attachment / MCP image).",
                oneOf: [{ type: "string" }, { type: "array" }],
              },
              is_checkpoint: { type: "boolean", description: "Mark message as an existing structured Resido checkpoint." },
              is_host_injection: { type: "boolean", description: "Mark user/system message as redundant host runtime injection." },
            },
            additionalProperties: true,
          },
        },
        context_window: { type: "integer", description: "Model context window in tokens (e.g. 128000)." },
        keep_recent_turns: { type: "integer", minimum: 1, maximum: 10, description: "Recent user turns kept verbatim outside foldable span (default: 2)." },
        has_prior_checkpoint: { type: "boolean", description: "Whether session already has a prior Resido checkpoint (default: inferred from SQLite if session_id given)." },
        snr_threshold: { type: "number", minimum: 0.05, maximum: 0.95, description: "Fold when foldable-span SNR drops below this value (default: 0.35)." },
        min_noise_tokens: { type: "integer", minimum: 100, description: "Minimum reclaimable noise floor in tokens (default: 5000)." },
        max_shadow_images: { type: "integer", minimum: 1, maximum: 32, description: "Active image soft cap inside foldable span (default: 4)." },
        keep_recent_tool_images: { type: "integer", minimum: 0, maximum: 16, description: "Recent tool screenshots to keep intact when suggesting step-level pixel offload (default: 2)." },
        cache_hit_ratio: { type: "number", minimum: 0, maximum: 1, description: "Optional observed prompt-cache hit ratio (0..1) for KV-aware deferral and break-even ROI estimation." },
        session_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resido_fold",
    description:
      "Atomically apply a structured Delta/Slot fold checkpoint into SQLite. Captures a pre-fold memory state snapshot " +
      "(memories_snapshot_json) so the fold is 100% reversible via resido_govern(action='rollback_checkpoint'), never overwrites user_locked invariants, " +
      "and records honest token/LLM usage accounting.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        project_key: { type: "string" },
        goal: { type: "string" },
        constraints: { type: "array", items: { type: "string" } },
        decisions: { type: "array", items: { type: "string" } },
        verified_state: { type: "array", items: { type: "string" }, description: "Canonical Schema v2 alias for progress (verified paths, metrics, artifacts)." },
        progress: { type: "array", items: { type: "string" } },
        open_questions: { type: "array", items: { type: "string" }, description: "Canonical Schema v2 alias for open_issues." },
        open_issues: { type: "array", items: { type: "string" } },
        next_action: { type: "string", description: "Canonical Schema v2 alias for next_step." },
        next_step: { type: "string" },
        notes: { type: "array", items: { type: "string" } },
        execution_plan: {
          description: "Optional Tier 0.5 execution plan snapshot (array of {id?, title|content|step, status} or {todos|steps|plan}) materialized deterministically (<=600 tok) before folding.",
          oneOf: [{ type: "array" }, { type: "object" }],
        },
        retirements: {
          type: "array",
          description: "Schema v2 explicit retirements archiving obsolete non-locked, non-constraint memories from finished milestones.",
          items: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              reason: { type: "string" },
            },
          },
        },
        replacements: {
          type: "array",
          description: "Delta v2 explicit replacements archiving old_id and linking supersedes_id.",
          items: {
            type: "object",
            required: ["old_id", "content"],
            properties: {
              old_id: { type: "string" },
              content: { type: "string" },
              slot: { type: "string", enum: ["goal", "constraint", "decision", "progress", "verified_state", "open_issue", "open_questions", "next_step", "next_action", "note"] },
              tags: { type: "array", items: { type: "string" } },
            },
          },
        },
        archive_missing: { type: "boolean", description: "Archive unmentioned non-locked session memories (default: false for additive MCP folds; true for full checkpoints)." },
        before_tokens: { type: "integer", description: "Estimated tokens in folded span before compaction." },
        pre_fold_seq: { type: "integer", description: "Optional logical host transcript sequence/index prior to this fold for zero-copy rollback." },
        trigger_source: { type: "string", description: "Trigger arm label (default: mcp-fold)." },
        llm_input_tokens: { type: "integer", description: "Optional distillation prompt tokens for honest net ROI." },
        llm_output_tokens: { type: "integer", description: "Optional distillation output tokens for honest net ROI." },
        llm_cached_tokens: { type: "integer", description: "Optional cached input tokens." },
        max_tokens: { type: "integer", description: "Working-set budget cap for rendered checkpoint output (default: 2500)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resido_status",
    description:
      "Inspect Resido SQLite database health, Schema v12 closed-loop telemetry (snrAfterStats, reReadMisses, auto_vacuum & freelist), " +
      "constitutional invariant counts, project isolation scope, latest checkpoint, recall summary, and KV-aware ROI metrics.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        project_key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
]);

export const RESOURCES = Object.freeze([
  {
    uri: "resido://workset",
    name: "Resido Working Set",
    description: "Current attention-budgeted working set (constitutional invariants + active focal memory slots).",
    mimeType: "text/markdown",
  },
  {
    uri: "resido://constitution",
    name: "Resido Constitutional Invariants",
    description: "Active Tier-0a (user_locked) and Tier-0b (auto_protected) immutable invariants.",
    mimeType: "text/markdown",
  },
  {
    uri: "resido://status",
    name: "Resido Engine Telemetry",
    description: "JSON status of the Resido SQLite database, active memory counts, checkpoints, and recall metrics.",
    mimeType: "application/json",
  },
]);

export const PROMPTS = Object.freeze([
  {
    name: "resido-handoff",
    description: "Generate a compact, attention-budgeted session handoff briefing from Resido's constitutional invariants and working set.",
    arguments: [
      { name: "session_id", description: "Optional session ID override", required: false },
      { name: "max_tokens", description: "Optional token budget cap (default 2500)", required: false },
    ],
  },
  {
    name: "resido-distill",
    description: "Build an incremental Delta v2 (M1..Mn) distillation prompt listing current active memories for calling resido_fold.",
    arguments: [
      { name: "session_id", description: "Optional session ID override", required: false },
    ],
  },
]);

function mapTranscriptToEvents(messages) {
  const events = new Map();
  const nodes = [];
  let seq = 1;
  let openToolCalls = 0;

  const pushEv = (ev) => {
    const rec = { seq, ...ev };
    events.set(seq, rec);
    nodes.push(seq);
    seq += 1;
  };

  for (const m of messages || []) {
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "user");
    const rawContent = Array.isArray(m.content) ? m.content : String(m.content || "");
    if (role === "system") {
      pushEv({ type: "system/message", data: { content: rawContent } });
    } else if (role === "tool") {
      // Ensure tool/result events are paired with a preceding assistant tool-call so
      // selectShadowSpan's tool-call pairing balance (cum === 0) holds for plain chat transcripts.
      if (openToolCalls <= 0) {
        pushEv({
          type: "assistant/message",
          data: { message: { content: [{ type: "tool-call", name: String(m.tool_name || "tool") }] } },
        });
        openToolCalls += 1;
      }
      pushEv({
        type: "tool/result",
        data: {
          source: { kind: "tool", toolName: String(m.tool_name || ""), callId: String(m.call_id || "") },
          content: rawContent,
        },
      });
      openToolCalls -= 1;
    } else if (role === "assistant") {
      const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const blocks = Array.isArray(rawContent)
        ? [...rawContent]
        : (rawContent ? [{ type: "text", text: rawContent }] : []);
      for (const tc of toolCalls) {
        blocks.push({ type: "tool-call", name: String((tc && tc.name) || "tool"), input: tc && tc.input });
        openToolCalls += 1;
      }
      pushEv({
        type: "assistant/message",
        data: blocks.length ? { content: rawContent, message: { content: blocks } } : { content: rawContent },
      });
    } else {
      const source = m.is_checkpoint
        ? { kind: "compact-checkpoint", compactionId: "resido-mcp", provider: "resido" }
        : m.is_host_injection
          ? { kind: "runtime-context", form: "host-injection" }
          : { kind: "user" };
      pushEv({ type: "user/message", data: { source, content: rawContent } });
    }
  }
  return { nodes, eventAt: (s) => events.get(s) };
}

function buildExecutionStateFromPlanArg(rawPlan) {
  if (!rawPlan) return null;
  const items = normalizeExecutionItems(rawPlan);
  if (!items.length) return null;
  const redactedItems = items.map((it) => ({ ...it, title: redactSecrets(it.title) }));
  const counts = countExecutionItems(redactedItems);
  return {
    hasPlan: counts.total > 0,
    active: counts.remaining > 0,
    allCompleted: counts.total > 0 && counts.remaining === 0,
    staleCompleted: false,
    shouldRender: counts.total > 0,
    inTail: false,
    materializedInCheckpoint: true,
    source: { kind: "tool", toolName: "mcp-plan", seq: null, planKey: "default" },
    items: redactedItems,
    counts,
    sourceSeqs: [],
    supersededSeqs: [],
    latestSeq: null,
  };
}

function getSupersededIds(memories) {
  const out = new Set();
  for (const m of memories || []) {
    if (m && m.status === "active" && m.supersedesId) out.add(m.supersedesId);
  }
  return out;
}

function summarizeMemory(m) {
  return {
    id: m.id,
    slot: m.slot,
    scope: m.scope,
    status: m.status,
    content: m.content,
    tags: m.tags || [],
    userLocked: !!m.userLocked,
    autoProtected: !!m.autoProtected,
    survivalCount: m.survivalCount || 1,
    projectKey: m.projectKey || null,
    supersedesId: m.supersedesId || null,
    sourceSeqs: m.sourceSeqs || [],
    recallHits: m.recallHits || 0,
    recallCites: m.recallCites || 0,
  };
}

export function createResidoMcpHandlers(opts = {}) {
  const dbPath = opts.dbPath || process.env.RESIDO_DB || DEFAULT_DB_PATH;
  const defaultProjectKey = normalizeProjectKey(
    opts.projectKey ?? opts.cwd ?? process.env.RESIDO_PROJECT ?? process.cwd(),
  );
  const defaultSessionId = String(opts.sessionId || process.env.RESIDO_SESSION || "default");
  const defaultBudget = Math.max(
    100,
    Number(opts.maxTokens || process.env.RESIDO_BUDGET || DEFAULT_WORKSET_MAX_TOKENS) || DEFAULT_WORKSET_MAX_TOKENS,
  );

  const dataRoot = dbPath === ":memory:" ? os.tmpdir() : path.dirname(path.resolve(dbPath));
  const store = openStore(null, { dataRoot, dbPath });

  function resolveScope(args = {}) {
    const rawSid = args && typeof args.session_id === "string" ? args.session_id.trim() : "";
    const sessionId = rawSid || defaultSessionId;
    const rawPk = args && typeof args.project_key === "string" ? args.project_key.trim() : "";
    // Never allow an empty/whitespace project_key to null out workspace isolation
    const projectKey = rawPk ? normalizeProjectKey(rawPk) : defaultProjectKey;
    return { sessionId, projectKey };
  }

  function handleWorkset(args = {}) {
    const { sessionId, projectKey } = resolveScope(args);
    const maxTokens = Math.max(100, Number(args.max_tokens) || defaultBudget);
    const includeShared = args.include_shared !== false;
    const memories = store.listMemories({
      sessionId,
      projectKey,
      includeShared,
      status: "active",
      limit: 200,
    });
    let executionState = null;
    if (args.execution_plan !== undefined) {
      executionState = buildExecutionStateFromPlanArg(args.execution_plan);
    } else {
      const latestCk = store.getLatestCheckpoint(sessionId, "applied");
      if (latestCk && latestCk.workingSet) {
        const extracted = extractExecutionStateFromWorkingSet(latestCk.workingSet);
        if (extracted && extracted.shouldRender) executionState = extracted;
      }
    }
    const rendered = renderWorkingSet({ memories, executionState, maxTokens });
    const text = (rendered && typeof rendered.text === "string") ? rendered.text : "";
    const lockedCount = memories.filter((m) => m.userLocked).length;
    const autoProtectedCount = memories.filter((m) => !m.userLocked && m.autoProtected).length;
    const tokens = (rendered && Number.isFinite(rendered.tokens)) ? rendered.tokens : estimateTokens(text);
    return {
      sessionId,
      projectKey,
      maxTokens,
      renderedTokens: tokens,
      budgetRemaining: Math.max(0, maxTokens - tokens),
      droppedByBudgetCap: (rendered && rendered.droppedCount) || 0,
      cappedBySlotCap: (rendered && rendered.cappedCount) || 0,
      activeCount: memories.length,
      lockedCount,
      autoProtectedCount,
      executionState,
      counts: (rendered && rendered.counts) || null,
      schema: (rendered && rendered.schema) || null,
      workingSet: text || "(empty working set — use resido_remember or resido_fold to populate)",
      memories: memories.map(summarizeMemory),
    };
  }

  function handleRemember(args = {}) {
    const { sessionId, projectKey } = resolveScope(args);
    const rawContent = String((args && args.content) || "").trim();
    if (!rawContent) throw new Error("content is required");
    const safeContent = redactSecrets(rawContent);
    const redacted = safeContent !== rawContent;
    const normalizedSlot = normalizeSlotName(args.slot, "");
    const slot = VALID_SLOTS.has(normalizedSlot) ? normalizedSlot : "constraint";
    const scope = VALID_SCOPES.has(args.scope) ? args.scope : "session";
    const lock = Boolean(args.lock);
    const created = store.createMemory({
      sessionId,
      projectKey,
      slot,
      scope,
      content: safeContent,
      tags: Array.isArray(args.tags) ? args.tags : [],
      sourceSeqs: Array.isArray(args.source_seqs) ? args.source_seqs : [],
      userLocked: lock,
      origin: lock ? "user" : "mcp",
    });
    let finalMem = created;
    if (!lock && slot === "constraint" && looksLikeHardConstraint(safeContent)) {
      finalMem = store.updateMemory(created.id, { autoProtected: true, recordLog: false });
    }
    const conflictCandidates = typeof store.findProjectMemoryConflicts === "function"
      ? store.findProjectMemoryConflicts(finalMem, {
          projectKey,
          sessionId,
          excludeId: finalMem.id,
          includeSession: true,
          limit: 3,
        })
      : [];
    return {
      ok: true,
      secretRedacted: redacted,
      memory: summarizeMemory(finalMem),
      conflictCandidates,
      ...(conflictCandidates.length > 0
        ? {
            conflictHint:
              `Detected ${conflictCandidates.length} potentially conflicting active memory item(s) in this workspace. ` +
              `Nothing was overwritten automatically; call resido_evolve(mode="supersede", memory_id="<old_id>", content=...) if the new rule supersedes an older one.`,
          }
        : {}),
    };
  }

  function isMemoryInScope(mem, { sessionId, projectKey }) {
    if (!mem) return false;
    if (mem.scope === "global") return true;
    if (mem.scope === "project") {
      if (projectKey) return !!(mem.projectKey && mem.projectKey === projectKey);
      return !mem.projectKey;
    }
    if (mem.scope === "session") {
      return !sessionId || !mem.sessionId || mem.sessionId === sessionId;
    }
    return true;
  }

  function assertMemoryScopeAccess(mem, scope) {
    if (!mem) return;
    if (!isMemoryInScope(mem, scope)) {
      const label = mem.scope === "project" ? "another project" : "another session";
      throw new Error(`Access denied: memory ${mem.id} belongs to ${label}`);
    }
  }

  function matchesQueryCue(mem, cueTok) {
    const contentLower = String((mem && mem.content) || "").toLowerCase();
    const tagsLower = Array.isArray(mem && mem.tags)
      ? mem.tags.map((t) => String(t || "").toLowerCase()).filter(Boolean)
      : [];
    const hay = tagsLower.length ? `${contentLower} ${tagsLower.join(" ")}` : contentLower;
    if (!hay.trim()) return false;
    for (const id of cueTok.identifiers) {
      if (hay.includes(id)) return true;
    }
    for (const bg of cueTok.cjkBigrams) {
      if (hay.includes(bg)) return true;
    }
    for (const tg of tagsLower) {
      if (tg.length >= 2 && cueTok.rawLower.includes(tg)) return true;
    }
    if (!cueTok.identifiers.size && !cueTok.cjkBigrams.size && cueTok.rawLower.length >= 2) {
      return hay.includes(cueTok.rawLower);
    }
    return false;
  }

  function handleRecall(args = {}) {
    const { sessionId, projectKey } = resolveScope(args);
    const rawQuery = String((args && args.query) || "").trim();
    if (!rawQuery) throw new Error("query is required");
    const safeQuery = redactSecrets(rawQuery);
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 8));
    const includeArchived = args.include_archived !== false;

    if (Array.isArray(args.cited_ids) && args.cited_ids.length) {
      store.recordMemoryRecallOutcome({ citedIds: args.cited_ids.map(String) });
    }

    const activeAll = store.listMemories({ sessionId, projectKey, includeShared: true, status: "active", limit: 300 });
    const supersededIds = getSupersededIds(activeAll);

    const cueTok = extractCueTokens(safeQuery);
    const activeHits = store.searchMemories(safeQuery, { sessionId, projectKey, limit });
    const rawPoolHits = includeArchived
      ? store.searchRecallPool(safeQuery, { sessionId, projectKey, limit })
      : [];
    // searchRecallPool falls back to recent rows when FTS/LIKE has zero matches;
    // enforce lexical/tag cue relevance so unrelated queries never return or inflate recall_hits.
    const poolHits = rawPoolHits.filter((m) => matchesQueryCue(m, cueTok));

    const byId = new Map();
    for (const m of [...activeHits, ...poolHits]) {
      if (!m || byId.has(m.id) || supersededIds.has(m.id)) continue;
      // Enforce strict session/project isolation on archived hits too
      if (m.scope === "project" && projectKey && m.projectKey && m.projectKey !== projectKey) continue;
      if (m.scope === "session" && m.sessionId !== sessionId) continue;
      byId.set(m.id, m);
    }

    const now = Date.now();
    const ranked = [...byId.values()]
      .map((m) => {
        const fbRaw = computeFeedbackMultiplier(m, now);
        const fb = Number.isFinite(fbRaw) ? fbRaw : 1.0;
        const tierBoost = m.userLocked ? 1.5 : m.autoProtected ? 1.25 : 1.0;
        const statusBoost = m.status === "active" ? 1.1 : 1.0;
        return { mem: m, score: Number((fb * tierBoost * statusBoost).toFixed(4)) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const hitIds = ranked.map((r) => r.mem.id);
    if (hitIds.length) {
      store.recordMemoryRecallOutcome({ hitIds, now });
    }

    return {
      query: safeQuery,
      queryRedacted: safeQuery !== rawQuery,
      sessionId,
      projectKey,
      count: ranked.length,
      items: ranked.map((r) => ({ ...summarizeMemory(r.mem), score: r.score })),
    };
  }

  function handleEvolve(args = {}) {
    const mode = String((args && args.mode) || "supersede");
    const memoryId = String((args && args.memory_id) || "").trim();
    if (!memoryId) throw new Error("memory_id is required");
    const { sessionId, projectKey } = resolveScope(args);

    if (mode === "lineage") {
      const lin = store.getMemoryLineage(memoryId);
      if (!lin) throw new Error(`Memory not found: ${memoryId}`);
      const scope = { sessionId, projectKey };
      assertMemoryScopeAccess(lin.current, scope);
      return {
        mode: "lineage",
        current: summarizeMemory(lin.current),
        ancestors: lin.ancestors.filter((m) => isMemoryInScope(m, scope)).map(summarizeMemory),
        descendants: lin.descendants.filter((m) => isMemoryInScope(m, scope)).map(summarizeMemory),
        chain: lin.chain.filter((m) => isMemoryInScope(m, scope)).map(summarizeMemory),
      };
    }

    const prev = store.getMemory(memoryId);
    if (!prev) throw new Error(`Memory not found: ${memoryId}`);
    assertMemoryScopeAccess(prev, { sessionId, projectKey });

    const rawContent = String((args && args.content) || "").trim();
    if (!rawContent) throw new Error("content is required when mode=supersede");
    const safeContent = redactSecrets(rawContent);
    const res = store.supersedeMemory(memoryId, {
      content: safeContent,
      slot: args.slot ? normalizeSlotName(args.slot, args.slot) : undefined,
      scope: args.scope,
      sessionId,
      projectKey,
      tags: Array.isArray(args.tags) ? args.tags : undefined,
      sourceSeqs: Array.isArray(args.source_seqs) ? args.source_seqs : undefined,
      userLocked: args.lock,
      origin: args.lock ? "user" : "mcp",
    });
    return {
      mode: "supersede",
      secretRedacted: safeContent !== rawContent,
      created: summarizeMemory(res.created),
      superseded: summarizeMemory(res.superseded),
    };
  }

  function handleGovern(args = {}) {
    const action = String((args && args.action) || "").trim();
    const { sessionId, projectKey } = resolveScope(args);

    if (action === "undo") {
      return store.undoLastCuration(sessionId);
    }

    if (action === "rollback_checkpoint") {
      let ckId = args.checkpoint_id ? String(args.checkpoint_id).trim() : "";
      let ck = null;
      if (!ckId) {
        ck = store.getLatestCheckpoint(sessionId, "applied");
        if (!ck) return { restored: false, reason: "no-applied-checkpoint", sessionId };
        ckId = ck.id;
      } else {
        ck = store.getCheckpoint(ckId);
        if (!ck) return { restored: false, reason: "checkpoint-not-found", checkpointId: ckId };
        if (ck.sessionId && sessionId && ck.sessionId !== sessionId) {
          throw new Error(`Access denied: checkpoint ${ckId} belongs to another session`);
        }
      }
      const res = store.restoreSessionMemoriesSnapshot(ckId);
      if (res && res.restored) {
        store.markCheckpointStatus(ckId, "rolled_back");
      }
      return {
        ...res,
        preFoldSeq: ck && ck.preFoldSeq != null ? ck.preFoldSeq : null,
        rollbackKind: (ck && ck.rollbackKind) || "logical",
      };
    }

    const memoryId = String((args && args.memory_id) || "").trim();
    if (!memoryId) throw new Error(`memory_id is required for action=${action}`);

    const patchMap = {
      lock: { userLocked: true },
      unlock: { userLocked: false },
      unprotect: { autoProtected: false },
      resolve: { status: "resolved" },
      archive: { status: "archived" },
      delete: { status: "deleted" },
      restore: { status: "active" },
    };
    const patch = patchMap[action];
    if (!patch) throw new Error(`Unsupported govern action: ${action}`);
    const target = store.getMemory(memoryId);
    if (!target) throw new Error(`Memory not found: ${memoryId}`);
    assertMemoryScopeAccess(target, { sessionId, projectKey });
    const updated = store.updateMemory(memoryId, patch);
    return { ok: true, action, memory: summarizeMemory(updated) };
  }

  function handleSnrCheck(args = {}) {
    const messages = Array.isArray(args.messages) ? args.messages : [];
    const { nodes, eventAt } = mapTranscriptToEvents(messages);
    const { sessionId } = resolveScope(args);

    let hasPriorCheckpoint = Boolean(args.has_prior_checkpoint);
    let lastCheckpointAt = 0;
    if (args.has_prior_checkpoint === undefined && args.session_id) {
      const latest = store.getLatestCheckpoint(sessionId, "applied");
      if (latest) {
        hasPriorCheckpoint = true;
        lastCheckpointAt = Number(latest.createdAt) || 0;
      }
    }

    const totalTokens = nodes.reduce((acc, s) => {
      const ev = eventAt(s);
      if (!ev) return acc;
      const media = inspectEventMedia(ev);
      const txt = formatEventTextWithMedia(ev);
      return acc + estimateTokens(txt) + media.activeVisionTokens;
    }, 0);
    const cfg = {
      ...DEFAULT_SNR_CONFIG,
      ...(args.keep_recent_turns != null ? { keepRecentTurns: Number(args.keep_recent_turns) } : {}),
      ...(args.snr_threshold != null ? { snrThreshold: Number(args.snr_threshold) } : {}),
      ...(args.min_noise_tokens != null ? { minNoiseTokens: Number(args.min_noise_tokens) } : {}),
      ...(args.max_shadow_images != null ? { maxShadowImages: Number(args.max_shadow_images) } : {}),
    };

    const cacheHitRatio = (args.cache_hit_ratio != null && Number.isFinite(Number(args.cache_hit_ratio)))
      ? Math.max(0, Math.min(1, Number(args.cache_hit_ratio)))
      : null;

    const res = evaluateSnrTrigger({
      nodes,
      eventAt,
      hasPriorCheckpoint,
      lastCheckpointAt,
      pressureTokens: totalTokens,
      contextWindow: args.context_window != null ? Number(args.context_window) : null,
      ...(cacheHitRatio !== null ? { cacheHitRatio } : {}),
      config: cfg,
    });
    const mediaOffload = selectOffloadableToolImagesFromEvents(nodes, eventAt, {
      keepRecentToolImages: args.keep_recent_tool_images != null ? Number(args.keep_recent_tool_images) : 2,
    });
    const executionState = reduceExecutionState(nodes, eventAt, {
      shadowedSeqs: res.shadow ? res.shadow.shadowedSeqs : null,
    });
    const spanTokens = Number(res.metrics && (res.metrics.totalFoldTokens ?? res.metrics.spanTokens)) || 0;
    const savedEst = Math.max(0, spanTokens - 1200);
    const kvMutationRoi = spanTokens > 0
      ? evaluateKvMutationRoi({
          invalidatedSuffixTokens: Math.max(0, totalTokens - spanTokens),
          savedTokens: savedEst,
          distillCostTokens: Math.min(8000, Math.round(spanTokens * 0.25)) + 600,
          cacheHitRatio,
          isPrune: false,
        })
      : null;

    return {
      shouldTrigger: res.shouldTrigger,
      triggerSource: res.triggerSource,
      triggerBasis: res.triggerBasis,
      reason: res.reason,
      coldStart: res.coldStart,
      realTurns: res.realTurns,
      effectiveKeepTurns: res.effectiveKeepTurns,
      contractedEarlyTurn: res.contractedEarlyTurn,
      hasFoldableSpan: res.hasFoldableSpan,
      totalTranscriptTokens: totalTokens,
      pressureRatio: res.pressureRatio,
      elasticScale: res.elasticScale,
      deadzoneSuppressed: res.deadzoneSuppressed,
      kvDeferred: res.kvDeferred,
      kvBreakEvenSteps: res.kvBreakEvenSteps,
      kvMutationRoi,
      effectiveThresholds: res.effectiveThresholds,
      executionState,
      metrics: res.metrics,
      thresholds: res.thresholds,
      mediaOffload,
    };
  }

  function handleFold(args = {}) {
    const { sessionId, projectKey } = resolveScope(args);
    const maxTokens = Math.max(100, Number(args.max_tokens) || defaultBudget);
    const redactArr = (arr) => (Array.isArray(arr) ? arr.map((x) => redactSecrets(String(x || ""))).filter(Boolean) : []);

    const parsed = {
      goal: args.goal ? redactSecrets(String(args.goal)) : "",
      constraints: redactArr(args.constraints),
      decisions: redactArr(args.decisions),
      progress: [...redactArr(args.verified_state), ...redactArr(args.progress)],
      open_issues: [...redactArr(args.open_questions), ...redactArr(args.open_issues)],
      next_step: (args.next_action || args.next_step) ? redactSecrets(String(args.next_action || args.next_step)) : "",
      notes: redactArr(args.notes),
      retirements: Array.isArray(args.retirements)
        ? args.retirements
          .filter((r) => r && r.id)
          .map((r) => ({ id: String(r.id), reason: r.reason ? redactSecrets(String(r.reason)) : "retired-by-mcp" }))
        : [],
      replacements: Array.isArray(args.replacements)
        ? args.replacements
          .filter((r) => r && r.old_id && r.content)
          .map((r) => ({
            oldId: String(r.old_id),
            content: redactSecrets(String(r.content)),
            slot: r.slot ? normalizeSlotName(r.slot, r.slot) : undefined,
            tags: Array.isArray(r.tags) ? r.tags : undefined,
          }))
        : [],
    };

    // Capture pre-fold reversible SQLite memory snapshot BEFORE applying slots
    const snap = store.captureSessionMemoriesSnapshot(sessionId, { projectKey });
    const memoriesSnapshotJson = (typeof snap === "string" && snap.length > 0) ? snap : null;
    const checkpointId = "ck_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);

    const t0 = Date.now();
    const applied = store.applyDistilledSlots(sessionId, parsed, {
      projectKey,
      checkpointId,
      origin: "mcp-fold",
      archiveMissing: args.archive_missing === true,
      applyReplacements: true,
    });

    let executionState = null;
    if (args.execution_plan !== undefined) {
      executionState = buildExecutionStateFromPlanArg(args.execution_plan);
    } else {
      const prevCk = store.getLatestCheckpoint(sessionId, "applied");
      if (prevCk && prevCk.workingSet) {
        const carried = extractExecutionStateFromWorkingSet(prevCk.workingSet);
        if (carried && carried.shouldRender) executionState = carried;
      }
    }

    const rendered = renderWorkingSet({ memories: applied.memories, executionState, maxTokens });
    let renderedText = (rendered && typeof rendered.text === "string") ? rendered.text : "";
    if (executionState && executionState.shouldRender) {
      renderedText = ensureExecutionStateMaterialized(renderedText, executionState);
    }
    const afterTokens = (rendered && Number.isFinite(rendered.tokens)) ? rendered.tokens : estimateTokens(renderedText);
    const beforeTokens = Math.max(afterTokens, Number(args.before_tokens) || afterTokens);

    const preFoldSeq = (args.pre_fold_seq != null && Number.isFinite(Number(args.pre_fold_seq)))
      ? Math.round(Number(args.pre_fold_seq)) : null;

    store.recordCheckpoint({
      id: checkpointId,
      sessionId,
      triggerSource: String(args.trigger_source || "mcp-fold"),
      distillMode: parsed.replacements.length ? "mcp-delta" : "mcp-slots",
      status: "applied",
      beforeTokens,
      afterTokens,
      workingSet: renderedText,
      diff: applied.diff,
      durationMs: Date.now() - t0,
      llmInputTokens: Number(args.llm_input_tokens) || 0,
      llmOutputTokens: Number(args.llm_output_tokens) || 0,
      llmCachedTokens: Number(args.llm_cached_tokens) || 0,
      usageSource: (args.llm_input_tokens || args.llm_output_tokens) ? "reported" : null,
      memoriesSnapshotJson,
      preFoldSeq,
      rollbackKind: "logical",
    });

    const roi = computeKvAwareRoi({
      savedTokens: Math.max(0, beforeTokens - afterTokens),
      distillInputTokens: Number(args.llm_input_tokens) || 0,
      distillOutputTokens: Number(args.llm_output_tokens) || 0,
      distillCachedTokens: Number(args.llm_cached_tokens) || 0,
      beforeTokens,
      afterTokens,
    });

    return {
      ok: true,
      checkpointId,
      reversible: Boolean(memoriesSnapshotJson),
      preFoldSeq,
      rollbackKind: "logical",
      sessionId,
      projectKey,
      beforeTokens,
      afterTokens,
      netSavedTokens: Math.max(0, beforeTokens - afterTokens),
      roi,
      diff: applied.diff,
      executionState,
      cappedBySlotCap: (rendered && rendered.cappedCount) || 0,
      schema: (rendered && rendered.schema) || null,
      workingSet: renderedText,
    };
  }

  function handleStatus(args = {}) {
    const { sessionId, projectKey } = resolveScope(args);
    const dbStats = store.stats();
    const latestCk = store.getLatestCheckpoint(sessionId, "applied");
    const recallSummary = store.getRecallSummary(sessionId);
    const active = store.listMemories({ sessionId, projectKey, includeShared: true, status: "active", limit: 300 });
    const analytics = typeof store.getCockpitAnalytics === "function"
      ? store.getCockpitAnalytics({ range: "all", sessionId, projectKey })
      : null;
    const ckKpi = (analytics && analytics.checkpoints) || {};
    const projectConflicts = typeof store.listProjectConflicts === "function"
      ? store.listProjectConflicts({ projectKey, sessionId, limit: 10 })
      : [];
    return {
      engine: "resido-mcp",
      version: MCP_VERSION,
      schemaVersion: dbStats.schemaVersion,
      dbPath,
      sessionId,
      projectKey,
      defaultBudget,
      stats: dbStats,
      sessionActiveMemories: active.length,
      sessionLockedCount: active.filter((m) => m.userLocked).length,
      sessionAutoProtectedCount: active.filter((m) => !m.userLocked && m.autoProtected).length,
      projectConflictsCount: projectConflicts.length,
      closedLoop: {
        snrBeforeStats: (analytics && analytics.snrBeforeStats) || null,
        snrAfterStats: (analytics && analytics.snrAfterStats) || null,
        reReadMisses: Number(ckKpi.reReadMisses) || 0,
        reReadMissRate: ckKpi.reReadMissRate ?? null,
        prunedItems: Number(ckKpi.prunedItems) || 0,
      },
      latestCheckpoint: latestCk
        ? {
            id: latestCk.id,
            triggerSource: latestCk.triggerSource,
            distillMode: latestCk.distillMode,
            beforeTokens: latestCk.beforeTokens,
            afterTokens: latestCk.afterTokens,
            snrBefore: latestCk.snrBefore ?? null,
            snrAfter: latestCk.snrAfter ?? null,
            createdAt: latestCk.createdAt,
          }
        : null,
      recallSummary,
    };
  }

  function callTool(name, args = {}) {
    switch (name) {
      case "resido_workset": return handleWorkset(args);
      case "resido_remember": return handleRemember(args);
      case "resido_recall": return handleRecall(args);
      case "resido_evolve": return handleEvolve(args);
      case "resido_govern": return handleGovern(args);
      case "resido_snr_check": return handleSnrCheck(args);
      case "resido_fold": return handleFold(args);
      case "resido_status": return handleStatus(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  function readResource(uri) {
    if (uri === "resido://workset") {
      const ws = handleWorkset({});
      return {
        uri,
        mimeType: "text/markdown",
        text: `# Resido Working Set (${ws.renderedTokens}/${ws.maxTokens} tok)\n\n${ws.workingSet}\n`,
      };
    }
    if (uri === "resido://constitution") {
      const all = store.listMemories({
        sessionId: defaultSessionId,
        projectKey: defaultProjectKey,
        includeShared: true,
        status: "active",
        limit: 200,
      });
      const invariants = all.filter((m) => m.userLocked || m.autoProtected);
      const lines = invariants.length
        ? invariants.map((m) => `- [${m.userLocked ? "🔒 user_locked" : "🛡️ auto_protected"}] (${m.slot}/${m.scope}) ${m.content}`)
        : ["- (no constitutional invariants recorded yet)"];
      return {
        uri,
        mimeType: "text/markdown",
        text: `# Resido Constitutional Invariants\n\n${lines.join("\n")}\n`,
      };
    }
    if (uri === "resido://status") {
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(handleStatus({}), null, 2),
      };
    }
    throw new Error(`Unknown resource URI: ${uri}`);
  }

  function getPrompt(name, args = {}) {
    if (name === "resido-handoff") {
      const ws = handleWorkset({
        session_id: args.session_id,
        max_tokens: args.max_tokens ? Number(args.max_tokens) : defaultBudget,
      });
      return {
        description: "Attention-budgeted session handoff briefing",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `You are resuming a session governed by Resido (budget: ${ws.renderedTokens}/${ws.maxTokens} tokens).\n` +
                `Treat all [🔒] and [🛡️] constraints as immutable constitutional invariants.\n\n` +
                `${ws.workingSet}\n\n` +
                `Confirm the active goal and constraints, then continue with the next step.`,
            },
          },
        ],
      };
    }
    if (name === "resido-distill") {
      const { sessionId, projectKey } = resolveScope(args);
      const mems = store.listMemories({ sessionId, projectKey, includeShared: true, status: "active", limit: 100 });
      const catalog = mems.length
        ? mems.map((m, i) => `M${i + 1} (${m.id}) [${m.slot}${m.userLocked ? ", LOCKED" : m.autoProtected ? ", AUTO_PROTECTED" : ""}]: ${m.content}`).join("\n")
        : "(no existing memories yet)";
      return {
        description: "Incremental Delta v2 distillation instructions",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Distill the recent conversation into a Strict 6-Slot Schema v2 checkpoint (NO free-form prose) and call \`resido_fold\`.\n` +
                `- Strict 6 slots: goal (1), constraints (≤6 hard rules only), decisions (≤5 active rulings), verified_state (≤5 verified paths/metrics), open_questions (≤5), next_action (1).\n` +
                `- Never drop LOCKED constitutional invariants.\n` +
                `- When updating an existing non-locked memory, pass \`replacements: [{ old_id, content }]\` to preserve supersession lineage; pass \`retirements: [{ id, reason }]\` to retire obsolete non-locked milestone decisions/progress.\n\n` +
                `Current Active Memory Catalog:\n${catalog}`,
            },
          },
        ],
      };
    }
    throw new Error(`Unknown prompt: ${name}`);
  }

  function close() {
    store.close();
  }

  return {
    tools: TOOLS,
    resources: RESOURCES,
    prompts: PROMPTS,
    callTool,
    readResource,
    getPrompt,
    close,
    store,
  };
}
