/**
 * Resido MCP static Tool, Resource, and Prompt JSON Schema declarations.
 * Extracted from handlers.mjs (Wave 13) with zero behavioral change.
 */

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
        event_time: { type: "string", description: "Optional ISO date/timestamp when the fact occurred." },
        fact_key: { type: "string", description: "Optional stable key for mutable facts (enables bi-temporal supersession)." },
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
        event_time: { type: "string", description: "Optional ISO date/timestamp when the replacement took effect." },
        fact_key: { type: "string", description: "Optional stable key for mutable facts." },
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
              role: { type: "string", enum: ["system", "developer", "user", "assistant", "tool"] },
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
      "Inspect Resido SQLite database health, Schema v13 closed-loop telemetry (snrAfterStats, reReadMisses, memoryEntitiesCount, auto_vacuum & freelist), " +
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
