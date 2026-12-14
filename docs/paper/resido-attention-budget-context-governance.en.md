**English** | [简体中文](./resido-attention-budget-context-governance.zh-CN.md) · [Back to README](../../README.md) · [Architecture](../architecture.md)

# Resido: Attention-Budget-Aware Session Context Governance — Architecture and Core Algorithms

**Resido：注意力预算视角下的长会话上下文治理架构与核心算法**  
*(Formerly **ContextLedger** · Current Revision: **v0.6 / Resido v0.2–v0.3** · Includes 4 high-resolution vector SVG architecture and benchmark figures.)*

---

**Abstract**: Large Language Model (LLM) agents suffer from *context bloat* in long-running sessions: as conversations progress, process-heavy artifacts (raw tool outputs, high-resolution transient screenshots, failed debugging attempts, superseded plans) accumulate indefinitely inside the prompt window. This paper adopts an **attention-budget perspective**—treating the context window as a scarce attention budget rather than passive storage. The fundamental problem is not "running out of space", but irrelevant tokens diluting attention and contaminating reasoning. Guided by this first principle, we design **Resido** *(formerly ContextLedger, originally incubated as a native DeepSeek Harness plugin and now evolved into a host-agnostic three-package open-source architecture: `@resido/core` + `@resido/mcp` + `@resido/dsh`)*: an engine that performs real-time "attention accounting" during active sessions, distilling salient conclusions into a compact Resident Working Set while archiving raw traces behind verifiable provenance pointers, and paging archived evidence back in on cue in a controlled manner. We formalize online session governance as *online weighted variable-size paging with lossy compression and lossless pointers*, present seven core algorithms (incremental segmentation & semantic typing, salience scoring with source trust and forgetting–rehearsal dynamics, budget paging, incremental consolidation with conflict resolution and "dreaming" verification, four-tier storage & provenance protocol, cue-ordered multi-channel recall, and online utility-feedback learning), and provide complexity, drift-control, and evaluation analyses. Subsequent empirical revisions extend the engine through: **v0.3** runtime-form engineering (push/pull recall, OTel GenAI observability, subagent governance, policy-as-code); **v0.4** topic switching, three-layer hybrid graphs, and confidence-gated cascade recall; **v0.5** a zero-LLM (`<1 ms`) **Foldable-Span Signal-to-Noise Ratio (SNR)** three-arm trigger with three-regime cold-start governance, pure Node.js 24 + built-in `node:sqlite` (`WAL + FTS5`) single-database unification, and incremental Delta distillation; and **v0.6 / Resido v0.2–v0.3**, which adds **Delta v2 explicit supersession chains (`supersedes_id`)**, **script-aware token metering & KV-Cache-aware ROI accounting** (Schema v9–v11 persisting real LLM `usage` and `cachedInputTokens`), **cross-LLM lifecycle-split multimodal image governance** (`@resido/core/media` + batched native `image/offload` + active-turn user-image protection), **cross-platform zero-copy Zstd frame-level reversible rollback** (0-byte hot-path copy + tiny `.tail.zstd` delta + atomic SQLite memory restoration), **Bayesian-smoothed citation-feedback recall with automatic secret redaction**, a zero-dependency universal Stdio MCP server (**`@resido/mcp`**), and a fully spec-compliant DeepSeek Harness plugin (**`@resido/dsh`** with Format-1 market indexing, automatic tool registration, and 5-language UI).

**Keywords**: Agent Memory; Context Engineering; Attention Budget; SNR-Driven Triggering; Multimodal Governance; Zero-Copy Rollback; Delta v2 Memory Evolution; KV-Cache ROI; MCP; Session Context Governance

---

## 1. Introduction

### 1.1 Background and Motivation

As LLM agents become standard for multi-turn engineering and research workflows, a structural problem independent of base model capability has become increasingly acute: **session context grows monotonically with conversation length**. In a typical coding session, a single tool call can inject thousands of tokens; intermediate reasoning traces, dead-end attempts, and rejected proposals linger in history, expanding the context window far faster than true information gain.

Crucially, this problem **cannot** be solved simply by enlarging context windows. Larger windows expand *capacity*, whereas the genuinely scarce resource is **attention**:

1. **Attention dilution**: Irrelevant tokens do not sit "for free"—they participate in every attention layer, and the "lost in the middle" phenomenon [21] demonstrates that fuller prompts degrade effective utilization of critical facts.
2. **Economic and latency tax**: Every lingering token adds ongoing compute cost and time-to-first-token latency on every subsequent turn.
3. **Interference**: Superseded plans and stale errors actively contaminate reasoning—models periodically resurrect discarded hypotheses as live evidence.

Cognitive science offers a clear biological reference: human working memory holds roughly `4 ± 1` chunks, while long-term memory relies on **salience-gated encoding** (novelty, goal relevance, emotional/impact weight) and offline consolidation (sleep-time reorganization) rather than verbatim replay [20]. Under the modern interpretation of the Ebbinghaus forgetting curve, **forgetting is a feature rather than a bug—it raises the signal-to-noise ratio**. Humans remember *where a task stands and what constraints apply* without retaining every sentence spoken along the way.

Accordingly, we reframe session context management as an **attention-budget allocation problem**: every token occupying the active prompt window must earn its attention rent for the current task, or be evicted—where eviction never means deletion, but deposition as *"conclusion + provenance pointer"* ready for ordered cue-driven recall.

### 1.2 Contributions

1. **Perspective & Formalization**: Introduces the *attention-budget* first principle, formalizes resident context maintenance as **online weighted variable-size paging with lossy compression and lossless pointers**, and defines an asymmetric objective together with six design principles (including constitutional append-only invariants).
2. **System Architecture**: Presents a three-plane architecture (Working-Set Plane / Consolidation Plane / Storage Plane) and four-tier storage protocol (`TL0`–`TL3`) where every distilled memory links back to verbatim transcript spans via cryptographic provenance pointers.
3. **Algorithm Suite**: Defines seven core algorithms spanning segmentation, salience scoring (trust priors + forgetting–rehearsal dynamics), budget paging, incremental consolidation with temporal supersession and *dreaming* verification, four-tier graph/episodic storage, three-channel cue-ordered recall (`BM25 + Dense + RWR`) with knapsack budget packing, and online bandit weight adaptation.
4. **Evaluation Framework**: Introduces Attention Utilization Rate (AUR), Constraint Survival Rate (CSR) via *constraint canary* probes, Drift Rate (DR), Token Savings Rate (TSR), trigger precision metrics, and multi-arm baseline protocols.
5. **Runtime-Form Engineering (v0.3)**: Establishes the *"mechanism exists ≠ mechanism works"* and *"live-evidence acceptance"* principles; introduces push-first automatic recall, four-level calibration triggers, OpenTelemetry GenAI-aligned observability traces, subagent context governance, and policy-as-code rule management.
6. **Topic Switching & Gated Cascade Recall (v0.4)**: Introduces the two-layer resident split (*immutable constitutional kernel + paged focal view*) and three-layer hybrid graph (taxonomy tree for indexing, semantic graph for ground truth, emergent communities for summaries), hybrid topic switching (explicit user override + conservative multi-signal self-detection), and confidence-gated cascade recall guaranteeing worst-case parity with flat retrieval.
7. **Foldable-Span SNR, Multimodal Governance & Production v2/v0.6 Evolution (v0.5–v0.6)**: Refutes fixed turn-cadence triggering and identifies the dual blind spots of naive raw SNR; proposes a zero-LLM (`<1 ms`), stateless three-arm trigger over the foldable span `shadow` paired with three-regime cold-start governance; unifies storage onto pure Node.js 24 + `node:sqlite` (`WAL + FTS5`, Schema v11); and delivers **Delta v2 explicit supersession (`supersedes_id`)**, **script-aware token metering & KV-Cache ROI**, **cross-LLM multimodal image governance**, **cross-platform zero-copy Zstd frame rollback**, and the host-agnostic three-package ecosystem (`@resido/core`, `@resido/mcp`, `@resido/dsh`).

### 1.3 Paper Organization

Section 2 formalizes the problem and design principles. Section 3 reviews related work. Section 4 details the system architecture. Section 5 presents the seven core algorithms. Section 6 covers runtime-form engineering (v0.3). Section 7 presents topic switching, hybrid graphs, and gated cascade recall (v0.4). Section 8 details Foldable-Span SNR triggering, cold-start governance, the pure Node/SQLite v2 runtime (v0.5), and the v0.6 / Resido v0.2 evolution (Delta v2, KV-ROI, dual-state rollback, and universal MCP/DSH packaging). Section 9 provides theoretical and complexity analysis. Section 10 presents the evaluation methodology and multi-stage empirical results. Section 11 discusses risks and limitations. Section 12 concludes.

---

## 2. Problem Formulation

### 2.1 Session Event Stream and Semantic Atoms

**Definition 1 (Session Event Stream).** Let the history of a session at step $t$ be an ordered event sequence $E_t = \langle e_1, e_2, \dots, e_t \rangle$, where each $e_i \in \{\text{user message}, \text{assistant message}, \text{tool call}, \text{tool result}\}$. Raw monotonic accumulation of $E_t$ is the direct source of context bloat.

**Definition 2 (Semantic Atom).** Semantic segmentation maps events into typed atoms $a = \langle \text{type}, \text{text}, \text{span}, \text{prov}, \text{ts} \rangle$, where `type` is the semantic slot, `span` is the verbatim source interval, `prov` is the provenance coordinate `(session_id, seq, offset)`, and `ts` is the timestamp:

| Type | Meaning | Representative Example | Default Policy |
|---|---|---|---|
| `GOAL` | Objective | *"Reduce p95 latency below 200 ms"* | Resident |
| `CONSTRAINT` | Hard invariant / format / ruling | *"Documents must follow the required template"* | Resident (append-only) |
| `DECISION` | Decision with rationale | *"Chose Plan B because Plan A has a single point of failure"* | Resident |
| `FACT` | Concrete fact | *"Service X listens on port 8080"* | Salience-routed |
| `LESSON` | Pitfall / takeaway | *"Concurrent build invocations corrupt output artifacts"* | Salience-routed |
| `OPEN` | Unresolved item / next step | *"Still need to verify Y's permission model"* | Resident |
| `PROCESS` | Procedural payload | Full logs, failed traces, consumed tool outputs | Distill then archive |

**Core Maxim (Process Is Disposable; Conclusions Must Survive).** `PROCESS` atoms do not reside in the active window, but may leave the working set only after being distilled into conclusive atoms (typically `FACT`, `LESSON`, or `DECISION`) accompanied by a lossless source pointer.

### 2.2 Resident Context and Attention Budget

**Definition 3 (Resident Context).** Let $R_t \subseteq \mathrm{Atoms}(E_t)$ denote the set of atoms injected into the prompt at step $t$ under a strict token budget $B$, i.e., $\sum_{a \in R_t} \mathrm{tok}(a) \le B$. A curation policy $\pi$ updates $R_t = \pi(R_{t-1}, e_t)$.

**Definition 4 (Attention Waste & Governance Objective).** Define single-step attention waste as:

```math
W(R_t) = \sum_{a \in R_t} \mathrm{tok}(a) \cdot P(a \text{ has no decision impact on the current task})
```

The governance objective is to minimize cumulative loss without degrading task quality:

```math
L(\pi) = \sum_t \Big[ \lambda_1 \cdot W(R_t) + \lambda_2 \cdot \mathbb{1}(\text{constraint violated}) + \lambda_3 \cdot \mathbb{1}(\text{decision deviates from full-context optimum}) \Big]
```

where **λ₂ ≫ λ₁**: violating a single hard constraint carries a far higher penalty than retaining a few extra tokens. Consequently, constraints must never participate in ordinary eviction.

### 2.3 Online Nature and Computational Properties

Because future information needs are unknown a priori, maintaining $R_t$ is an **online optimization problem**. Without compression, it reduces to classical *weighted variable-size paging*: atoms are pages, $\mathrm{tok}(a)$ is page size, salience is weight, and eviction cost is the future recall cost if needed again. Classical density-greedy eviction ($d(a) = \mathrm{value}(a)/\mathrm{tok}(a)$) achieves classical $H_k$-order competitive bounds ($k$ = page capacity). Introducing lossy distillation plus lossless archival pointers extends the problem to paging with a verifiable bypass cache: **as long as any evicted page can be recovered via its pointer at bounded cost, eviction degrades from "permanent information loss" to "bounded recall latency"**. This provides the formal justification for keeping *pointers instead of raw text*.

### 2.4 Six Design Principles

- **P1 — Process Is Disposable; Conclusions Must Survive**: Before tool outputs or intermediate reasoning leave the window, their conclusive atoms are extracted.
- **P2 — Constraints Are Append-Only**: The `CONSTRAINT` block is never overwritten or evicted during summarization and is re-injected every turn, preventing summary drift from erasing hard rules.
- **P3 — Keep Pointers, Not Raw Text**: Every evicted atom leaves a compact pointer $p = \langle \text{prov}, \text{hash}, \text{digest} \rangle$ (one-line digest + provenance coordinate + SHA-256 content hash).
- **P4 — End-to-End Provenance**: Every resident or recalled item resolves back to its original transcript span; hash checks detect drift or tampering.
- **P5 — Refreshable Resident State Without Privilege Escalation**: Recalled items merge into the resident set via three-way reconciliation (existing working set, recalled evidence, task invariants), while the P2 constitutional block remains strictly append-only.
- **P6 — Mutable Focus, Immutable Constitution** *(added in v0.4)*: The resident context is physically partitioned into a **Constitutional Kernel** (`GOAL`, hard `CONSTRAINT`, user rulings, kill-switch invariants—never evicted on topic switches and guarded by fail-closed outbound checks) and a **Focal Working Set** (paged dynamically as attention shifts). P2 is the historical precursor of P6.

---

## 3. Related Work

### 3.1 Operating-System-Style Context Paging

MemGPT [4] pioneered the "LLM as Operating System" analogy—treating the prompt window as RAM and external storage as disk with model-invoked paging tools. Letta (MemGPT's successor) introduced **sleep-time compute** [3], where an offline "sleep agent" consolidates and rewrites memory asynchronously off the critical path. Meanwhile, production agent harnesses predominantly rely on **threshold compaction** (summarizing the full history once a token wall is crossed). CTXAgent [9] surveys this lineage, noting the limitations of byte-threshold triggers and emerging *compaction-on-demand* primitives (alongside practitioner patterns like Amp's handoff notes and Cline's `new_task` summaries), while observing that most systems **do not measure the cost or fidelity loss of compression**. By contrast, Resido triggers by salience and foldable-span SNR rather than raw byte thresholds, and explicitly measures both compression overhead and fidelity.

### 3.2 Platform-Native Context Management

Anthropic introduced [context editing and a memory tool](https://claude.com/blog/context-management) on the Claude Developer Platform in 2025 [1], allowing agents to clear stale tool results and persist notes across sessions. Follow-up research (*The components of agent memory*, 2026) [2] explores model-authored salience notes paired with offline **"dreaming"**—cross-checking memory notes against raw transcripts to correct initial extraction errors or environmental drift. Resido's Algorithm 4 shares this verification lineage, augmenting it with cryptographic pointer hashing for zero-cost drift detection and auditable correction.

### 3.3 Long-Term Memory Organization: Graphs and Agentic Memory

*From RAG to Memory* (ICML 2025) [15] argues that pure vector search fails to capture the interconnected dynamics of human long-term memory. A-Mem (NeurIPS 2025) [16] applies Zettelkasten linking for dynamic memory organization; HippoRAG 2 [15] combines hippocampus-inspired knowledge graphs with Personalized PageRank for multi-hop retrieval (achieving 80+ relevance vs. ~41 for LightRAG on complex multi-hop queries in MemGraphRAG comparisons). Commercial memory layers such as Zep/Graphiti [14] employ temporal knowledge graphs marking outdated facts `superseded` rather than deleting them, while Mem0 exposes `remember`/`forget` APIs. Resido's semantic graph tier synthesizes these ideas using typed entity/decision/constraint nodes with temporal/causal/semantic edges and Random Walk with Restart (RWR) activation.

### 3.4 Salience and Consolidation

Reminiscence [6] uses a six-dimensional salience engine for eviction, ranking, and tier promotion; the Integrated Memory Intelligence (IMI) system [7] ranks memories by "gravitational mass" with explicit promotion criteria (salience ≥ 0.7, cross-session access ≥ 3). Yu et al. (2026) [13] frame memory operations as reinforcement learning actions trained with GRPO. Resido adopts an interpretable linear salience model as its cold-start prior (Algorithm 2) paired with online utility-feedback adaptation (Algorithm 7), balancing transparency with adaptability.

### 3.5 Evaluation Benchmarks

LoCoMo (up to 35 sessions / 300+ turns) [10], MemBench (factual vs. reflective memory) [11], and MemoryAgentBench (four cognitive capabilities) [12] form the academic benchmark foundation, complemented by practical engineering *constraint-canary* probes (planting constraints in Turn 1 and auditing survival after $N$ turns) [17]. Section 10 extends these with ablation-based Attention Utilization Rate, multi-stage Drift Rate, and net-after-distillation cost accounting.

### 3.6 Comparison with Existing Approaches

| Dimension | Threshold Compaction [17] | MemGPT Paging [4] | Hybrid History Stack [18] | **Resido (This Work)** |
|---|---|---|---|---|
| Trigger | Byte / token wall | Model self-invoked | Fixed buffer + rolling summary | Foldable-Span SNR + salience density |
| Constraint protection | None (summaries swallow rules) | Weak | No dedicated invariant | Tier-0 append-only constitution + fail-closed gate (P2/P6) |
| Provenance | Lost | Weak pointer | None | `seq` pointer + hash + raw archive (P3/P4) |
| Recall | None | Keyword search | Embedding similarity | Sparse + Dense + Graph RWR (push-first) |
| Conflict resolution | None | None | None | Explicit `supersedes_id` temporal chain + dreaming |
| Compression cost accounting | None [9] | None | Partial | Net-after-distill accounting + KV-ROI + ablations |

### 3.7 Cognitive Foundations of Topic Switching (v0.4)

Our topic-switching design draws on three cognitive mechanisms: **task-set reconfiguration** (Monsell 2003 [22])—switching tasks incurs real, asymmetric switch costs and non-zero residual cost, motivating hysteresis, warm-cache fast paths, and rejecting "zero-cost instant switching"; **encoding specificity & context reinstatement** (Tulving & Thomson 1973 [23]; Godden & Baddeley 1975 [24])—reinstating encoding context boosts retrieval accuracy, motivating focus-seeded cascade recall; and **spreading activation** (Collins & Loftus 1975 [25])—the cognitive basis for graph RWR diffusion. Conversely, we avoid *over-biomimicry*: attentional blink, retroactive interference, and reconstructive memory distortion are biological flaws, eliminated via explicit supersession versioning, demotion without deletion, and cryptographic provenance.

### 3.8 Observability and Policy Governance (v0.3)

LLM observability has converged around OpenTelemetry GenAI semantic conventions [26] (`gen_ai.*`) and span-level retrieval tracing (e.g., Langfuse [27]). Policy-as-code paradigms (OPA/Rego [28]) establish rules as versioned declarative assets with dry-run sandboxes and explicit failure modes. Section 6 aligns Resido's telemetry stream and rule center directly with these two standards.

---

## 4. System Architecture

### 4.1 Three-Plane Architecture

![Figure 1. Resido Three-Plane Attention-Budget Architecture (Production Core vs. Scale-Gated Extensions)](./figures/fig1-attention-budget-architecture.en.svg)

*Figure 1: Resido three-plane attention-budget architecture. Solid lines denote the shipped v0.2 production backbone (pure Node.js 24 + `node:sqlite` WAL/FTS5, zero external runtime dependencies); dashed lines denote scale-gated research extensions (`TL2` graph diffusion and sleep-time LLM dreaming) kept off on small-to-medium local stores.*

- **Working-Set Plane**: Maintains $R_t$—structured task state (goals, decisions, open items) + append-only constitutional block + recent $N$ verbatim user turns (preserving tone and implicit preferences) + on-demand recalled evidence.
- **Consolidation Plane**: Executes "attention accounting"—incrementally segmenting, scoring, and routing new spans off the response critical path, with background consolidation and dreaming during idle windows.
- **Storage Plane**: Fully local across four tiers connected by provenance pointers; verbatim payloads live only in `TL3`, while upper tiers store typed distillates and pointers.

### 4.2 Pointer and Provenance Protocol

Each pointer $p = \langle \text{prov}, \text{hash}, \text{digest} \rangle$ carries coordinate `prov = (session_id, seq, offset)`, the SHA-256 `hash` of the raw span, and a one-line `digest`. Expanding a recalled pointer verifies `hash`; any mismatch flags the entry for dreaming re-distillation. Thus eviction downgrades an atom to a recoverable reference rather than an irreversible loss.

### 4.3 Runtime Integration Surface

1. **Event Hooks**: Subscribe to turn boundaries and tool-result writes; tool outputs—the primary driver of bloat—are pruned/distilled and archived per P1.
2. **Context Provider**: Injects $R_t$ (constitutional kernel + focal working set + push recall block) into outbound prompt batches and consumes host token telemetry.
3. **Agent Tools (Pull Channel, Supplementary)**: Exposes `resido_*` tools (`resido_recall`, `resido_report`, `resido_status`, etc., with legacy `ledger_*` compatibility aliases) so models can inspect or curate memory explicitly. Crucially, **the primary channel is Push** (v0.3 revision): automatic recall executes during pre-step context assembly from the active user prompt and focal seeds—relying on the model to "remember to call recall" contradicts the attention-budget first principle.
4. **Observability Stream**: Structured events (`events.jsonl` and SQLite telemetry tables) aligned with OTel GenAI conventions [26], recording atom-level decisions, trigger reasons, and recall citation loops.
5. **Background Jobs**: Sleep-time consolidation, pre-distillation during user reading windows, and canary audits execute asynchronously.

Boundary with adjacent capabilities: cross-session search finds historical transcripts; long-term memory stores durable user facts; **Resido** governs the **in-session active working set** (real-time accounting, paging, and refresh)—the three layers are complementary.

---

## 5. Core Algorithms

### 5.1 Algorithm 1: Incremental Segmentation and Semantic Typing

**Input**: New event $e_t$. **Output**: Atom set $A_t$.

**Definition 5 (Segmentation and Atom Emission).** A segmentation operator $\mathrm{seg}(\cdot)$ splits $e_t$ into semantic spans $(s_1, \dots, s_k)$, and a tagging function $\phi$ maps each span to an atom:

```math
\phi(s) = \langle \mathrm{type}(s),\; \mathrm{text}(s),\; \mathrm{span}(s),\; \mathrm{prov}(s),\; \mathrm{ts} \rangle, \qquad \mathrm{type}(s) \in T \tag{1}
```

where $T = \{\mathrm{GOAL}, \mathrm{CONSTRAINT}, \mathrm{DECISION}, \mathrm{FACT}, \mathrm{LESSON}, \mathrm{OPEN}, \mathrm{PROCESS}\}$. Whenever $\mathrm{type}(s) = \mathrm{PROCESS}$, $\mathrm{text}(s) = \mathrm{distill}(s)$ explicitly preserves numeric constants, negations, and failure causes, and attaches $\mathrm{pointer}(s) = \langle \mathrm{prov}(s), \mathrm{hash}(s), \mathrm{digest}(s) \rangle$ (P1/P3). Output is $A_t = \{\phi(s) : s \in \mathrm{seg}(e_t)\}$, executed in batch with a lightweight model at $O(1)$ LLM calls per fold.

### 5.2 Algorithm 2: Salience Scoring and Forgetting–Rehearsal Dynamics

For each atom $a$, base salience is computed as:

```math
S(a) = w_1 \cdot \mathrm{Novelty}(a) + w_2 \cdot \mathrm{GoalRel}(a) + w_3 \cdot \mathrm{Impact}(a) + w_4 \cdot \mathrm{Reuse}(a) + w_5 \cdot \mathrm{Trust}(a) - w_6 \cdot \mathrm{Redundancy}(a)
```

- $\mathrm{Novelty}(a) = 1 - \max_{b \in M} \cos(\phi(a), \phi(b))$ against existing memory $M$;
- $\mathrm{GoalRel}(a) = \cos(\phi(a), \phi(g_t))$ against current goal $g_t$;
- $\mathrm{Impact}(a) \in \{0, 1\}$: whether $a$ modifies `GOAL` / `DECISION` / `CONSTRAINT`;
- $\mathrm{Reuse}(a) = 1 + \log(1 + \mathrm{access}(a))$ (rehearsal gain);
- $\mathrm{Trust}(a)$: source reliability prior — user statement `1.0` > tool output `0.8` > model inference `0.6` (adaptable via Algorithm 7);
- $\mathrm{Redundancy}(a)$: overlap with already-resident state.

Temporal decay with rehearsal refresh (Ebbinghaus + spacing effect):

```math
S_{\Delta t}(a) = S(a) \cdot \exp(-\Delta t / \tau) \cdot \big(1 + \log(1 + \mathrm{access}(a))\big)
```

Unaccessed atoms decay over time; every recall or citation refreshes their vitality. `CONSTRAINT` atoms are exempt from decay under P2.

### 5.3 Algorithm 3: Routing and Budget Paging

**Definition 6 (Routing Function).** Each atom $a$ is routed across storage tiers by type and salience:

```math
\mathrm{route}(a) = \begin{cases}
\mathrm{CONSTRAINT}, & \mathrm{type}(a) = \mathrm{CONSTRAINT} \\
\mathrm{STATE}, & \mathrm{type}(a) \in \{\mathrm{GOAL}, \mathrm{DECISION}, \mathrm{OPEN}\} \\
\mathrm{TL0}, & S(a) \ge \theta_{\mathrm{resident}} \\
\mathrm{TL1} \cup \mathrm{TL2} \text{ (keep pointer)}, & \theta_{\mathrm{keep}} \le S(a) < \theta_{\mathrm{resident}} \\
\mathrm{TL3}, & S(a) < \theta_{\mathrm{keep}}
\end{cases} \tag{2}
```

**Definition 7 (Density-Greedy Budget Paging).** Whenever $\sum_{a \in R_t} \mathrm{tok}(a) > B$, repeatedly evict the lowest value-density non-constitutional atom until within budget:

```math
a^* = \arg\min_{a \in R_t \setminus C} \frac{S_{\Delta t}(a)}{\mathrm{tok}(a)}, \qquad R_t \leftarrow R_t \setminus \{a^*\}, \quad \text{retain } \mathrm{pointer}(a^*) \tag{3}
```

Invariant: eviction never touches constitutional block $C$ (P2), and every evicted item retains its pointer.

### 5.4 Algorithm 4: Incremental Consolidation, Conflict Resolution, and Dreaming

**Turn-Boundary Consolidation**:
1. **Deduplication**: Merge atoms with $\cos(\phi(a), \phi(b)) > \theta_{\mathrm{dup}}$, keeping the stronger provenance.
2. **Conflict Resolution**: Detect contradictions against existing state atoms $b$ via NLI or structured Delta v2 `replace` declarations; set `b.valid_to ← ts` and `superseded_by ← a` [14]—**outdated facts are demoted and linked, never silently deleted**.
3. **State Projection**: Converge latest `GOAL`/`DECISION`/`OPEN` values into the resident task snapshot while retaining historical versions in archival/graph tiers.

**Dreaming (Background Sleep-Time Verification)**: Periodically sample $k$ resident or high-frequency memories, verify them against their raw `TL3` spans (hash + LLM cross-check), and repair or revoke drifted entries with full audit trails. If a single error has per-audit detection probability $p$, its survival probability after $n$ audits decays exponentially as $(1 - p)^n$, converting silent distillation drift into a measurable, exponentially decaying process.

### 5.5 Algorithm 5: Four-Tier Storage and Graph Construction

- **`TL0` Resident Tier**: Task state + constitutional block + recent $N$ verbatim turns within budget $B$ (Algorithm 3).
- **`TL1` Episodic Tier**: SQLite tables (atoms, types, timestamps, salience, pointers) with FTS5 full-text index and optional local vector index.
- **`TL2` Semantic Graph Tier**: Embedded graph store (e.g., Kùzu or SQLite adjacency tables) with entity/topic/decision/constraint nodes and `temporal` / `causal` / `semantic` / `entity` / `superseded` edges.
- **`TL3` Archive Tier**: Append-only verbatim JSONL transcript with hash chaining.

Writes obey a strict *delta-only* policy: artifacts reconstructible from disk or workspace are never duplicated into memory tables, and every persisted entry carries provenance.

### 5.6 Algorithm 6: Cue-Ordered Recall and Controlled Resident Refresh

**Input**: Cue $q = (\text{current user message}, \text{current goal}, \text{active entities})$. **Output**: Recall block + refreshed $R_t$.

**Definition 8 (Cue Expansion and Three-Channel Retrieval).** Expand cue entities $E = \mathrm{ent}(q)$, $Q = \{q\} \cup \mathrm{gen}(E)$, and execute three parallel retrievers:

```math
C_{\mathrm{sparse}} = \mathrm{BM25}(Q, \mathrm{TL1}) \tag{4}
```

```math
C_{\mathrm{dense}} = \operatorname{top-}k \big\{ \cos(\phi(Q), v(a)) : a \in \mathrm{idx}(\mathrm{TL1} \cup \mathrm{TL2}) \big\} \tag{5}
```

```math
C_{\mathrm{graph}} = \mathrm{RWR}(E, \mathrm{TL2}), \qquad r = c \cdot W r + (1 - c) p_0, \quad \text{select top-}m \text{ nodes} \tag{6}
```

**Definition 9 (Fusion Reranking and Budget Packing).** Score candidates over $C_{\mathrm{sparse}} \cup C_{\mathrm{dense}} \cup C_{\mathrm{graph}}$ and pack under recall budget $B_{\mathrm{recall}}$ with Maximal Marginal Relevance (MMR):

```math
\mathrm{score}(a) = \alpha \cdot \mathrm{rel}(a) + \beta \cdot \mathrm{prox}_{\mathrm{graph}}(a) + \gamma \cdot \mathrm{recency}(a) + \delta \cdot \mathrm{trust}(a) - \varepsilon \cdot \mathrm{superseded}(a) \tag{7}
```

```math
C^* = \arg\max_{C} \sum_{a \in C} \mathrm{score}(a) \quad \text{s.t.} \quad \sum_{a \in C} \mathrm{tok}(a) \le B_{\mathrm{recall}} \text{ (MMR-deduplicated)} \tag{8}
```

**Definition 10 (Ordered Injection and Three-Way Refresh).** Inject in priority order `CONSTRAINT ≻ GOAL ≻ DECISION ≻ FACT/LESSON ≻ PROCESS`, refreshing $R$ via invariant-preserving merge:

```math
R' = \mathrm{MERGE}\big(R,\; C^*,\; \text{invariant} = \text{constitutional block append-only}\big) \tag{9}
```

Why three channels: BM25 anchors exact identifiers and negations (a classic dense-embedding blind spot); dense search covers paraphrases; RWR recovers multi-hop relational chains [15].

**Push/Pull Dual Channel (v0.3 Revision)**: Automatic **Push** during pre-step prompt assembly is the primary path (capped around 15% of resident budget); model-invoked **Pull** (`resido_recall`) is supplementary. Every push logs a closed-loop trace (`query → candidates → hits → injected → cited`), elevating unreferenced "cold recalls" to observable alerts. In v0.4, cues upgrade to weighted *focal seeds* with confidence-gated cascade routing (Section 7.4).

### 5.7 Algorithm 7: Online Utility-Feedback Learning

Each recalled item logs a binary utility signal $u \in \{0, 1\}$ (whether the subsequent assistant turn cites or relies on it). A lightweight linear bandit (or EXP3 / Bayesian citation-rate weighting in v0.6) updates salience weights $w$ and recall fusion coefficients $\alpha \dots \varepsilon$, while post-eviction recall events feed back into $\theta_{\mathrm{resident}}$—evolving "what matters" from static heuristics toward task-adapted policies [13].

---

## 6. Runtime-Form Engineering: From Mechanism Exists to Mechanism Works (v0.3)

Live deployment inside DeepSeek Harness surfaced five failures orthogonal to algorithm math yet decisive in practice: zero live call sites for recall, opaque decisions, ungoverned subagents, coarse calibration timing, and hardcoded constants.

### 6.1 Root Cause and Principles: "Mechanism Exists ≠ Mechanism Works"

All five defects stemmed from **verification target mismatch**: unit tests passed at 100% on isolated library functions while the production runtime never invoked them. We therefore enforce two operational axioms:

- **Live-Evidence Principle**: A capability is considered implemented only when real session execution emits a verifiable structured event proving it fired.
- **Push-First Principle**: Any governance action requiring model initiative (recall, pinning, review) must have an automatic system-driven channel; agent tools remain strictly supplementary.

### 6.2 Tiered Calibration Triggers

Inspired by Anthropic's parameterized context editing (`trigger / keep / clear_at_least / exclude_tools`) [1] and Letta's sleep-time compute [3], calibration is tiered across four lifecycle boundaries:

| Trigger Point | Action | Cognitive Analogy |
|---|---|---|
| `tool/result` write | Prune large consumed tool outputs immediately (conclusions + pointer) | Process disposable, conclusions survive (P1) |
| `turn/end` | Incremental distillation over new events only | Turn-boundary state rewrite |
| Token / SNR threshold | Structured paging with hysteresis & cooldown | Working-memory overflow |
| `idle` (sleep-time) | Full consolidation, pre-distillation, dreaming | Sleep reorganization |

Safety invariants enforce minimum intervals, skip unsafe boundaries (e.g., mid-tool-call pairs), and log trigger reasons to telemetry.

*v0.5 Evolution Note*: An early fixed turn cadence (`cadence=6`) failed badly under real tool storms and process restarts; v0.5 replaced it with the stateless Foldable-Span SNR state machine detailed in Sections 8.1–8.3.

### 6.3 OTel GenAI-Aligned Observability

Structured telemetry follows OpenTelemetry GenAI semantic conventions [26] (`gen_ai.usage.input_tokens`, etc.) augmented with custom governance attributes recording atom-level classification, salience factors, keep/evict reasons, and end-to-end recall citation loops—enabling operators to answer three questions directly from the UI: *why these items are resident, how many tokens were saved, and why a recall missed*.

### 6.4 Subagent Context Governance

Because modern agent workflows spend most tokens inside spawned subagents, governance extends across delegation boundaries: on subagent spawn, Resido pushes a compact project-scoped parent working set (goals, relevant constraints, key decisions under a tight ≤900-token cap), tracks subagent sessions in isolated namespaces, and flows distilled conclusions back to the parent ledger upon completion (raw subagent traces remain pointers).

### 6.5 Policy-as-Code Rule Center

Following OPA/Rego [28], salience weights, classification rules, budgets, and thresholds consolidate into a single declarative source of truth with fail-closed semantics, dry-run inspection, version diffs, and one-click rollback.

### 6.6 Defect-to-Remedy Verification Matrix

| Field Defect | Remedy | Live Acceptance Criterion |
|---|---|---|
| Recall never fired live | Push/Pull dual channel (§5.6) + citation trace | Unprompted questions on folded facts answered accurately with trace evidence |
| Opaque behavior | Telemetry stream (§6.3) + Timeline UI | UI answers all 3 diagnostic questions with zero missing turns |
| Ungoverned subagents | Subagent push-first inheritance (§6.4) | Subagents complete without manual re-briefing; conclusions flow back |
| Coarse trigger cadence | Four-tier triggers (§6.2) → SNR state machine (§8.2) | ≥3 trigger arms verified live; incremental cost <30% of full rewrite |
| Scattered constants | Policy-as-code rule center (§6.5) | Rule updates apply without code edits; dry-run matches live execution |

---

## 7. Topic Switching × Hybrid Graph × Gated Cascade Recall (v0.4)

Designed through an independent four-domain review (cognitive science, knowledge graphs, retrieval algorithms, systems reliability), this mechanism solves **attention targeting** (directing budget to the right knowledge on focus shifts), complementing Section 5's **budget compression**.

### 7.1 Three Structural Corrections

1. **From Pure Tree to Three-Layer Hybrid Graph**: Session knowledge is naturally a DAG (one `DECISION` spans two modules; one `CONSTRAINT` governs every deliverable). Pure trees either break cross-domain recall or duplicate truth. Resido separates concerns into: **taxonomy tree for indexing** (navigation/budgeting), **semantic graph for ground truth** (multi-parent DAG edges, no atom duplication), and **emergent Leiden communities for mid-grain summaries** [29]—any single layer degrades gracefully.
2. **From Full Context Swap to Immutable Constitution + Paged Focus**: Hard rules never vanish when switching tasks (P6).
3. **From Instant Flip to Transactional Assembly-Time Paging**: Because residual switch cost is non-zero [22], topic switches execute as transactional checkpoints on the `compactionId` timeline with rollback support, hysteresis, and minimum dwell time.

### 7.2 Three-Layer Hybrid Graph Schema

Nodes include `Atom` (typed semantic slots with bi-temporal `valid_at`/`invalid_at`), `Topic` (shallow ≤3-level tree with unique `primary_parent`), `Episode` (`TL1` segments), and `Community` (recomputable Leiden clusters [29]). Edges include `BELONGS_TO{role: primary|secondary}` (multi-parent membership without duplication), `PARENT_OF`, `LINKS{supports|contradicts|supersedes|depends_on|derived_from}`, `FOLLOWS`, and `MEMBER_OF`. Superseding a `DECISION` or `CONSTRAINT` is a first-class graph event (`supersedes` edge + `invalid_at`, never hard-deleted). Construction is **incremental on the hot path** (millisecond kNN + rule edges, never blocking the main thread) and **re-clustered during idle time** (incremental community summary refresh [30]).

### 7.3 Hybrid Topic-Switch Detector

Signals are ordered by reliability: **explicit user instruction** (immediate override, zero false positives) > graph community jump > embedding distance > lexical JS divergence. Model self-detection enforces conservative thresholds: multi-signal voting + dual-threshold hysteresis (`enter > exit`) + minimum dwell ≥ 2 turns, outputting three states:

- `NO_SWITCH`: retain current focus;
- `SOFT_SWITCH`: re-weight focal distribution (first-class handling for interleaved multi-topic dialogue);
- `HARD_SWITCH`: page focal working set and push previous focus onto a warm read-only LRU-K (`K ≤ 2`) stack for rapid return.

Because **false-positive switches are far costlier than delayed switches** (a wrong focus triggers cascading pollution: wrong recall → wrong distillation → contaminated working set), conservative abstention under low confidence is an intentional design property.

### 7.4 Confidence-Gated Cascade Recall

Driven by a weighted **focal seed** $S$ (constitution + active focus + current prompt; on large-jump switches, old focal weights decay exponentially to zero while retaining constitution):

**Definition 11 (Confidence-Gated Cascade Recall).** Route $(r, m) = \mathrm{ClusterRoute}(S, \text{top-}m=3)$ and compute calibrated confidence $\mathrm{conf} = \mathrm{Calibrate}(m)$. Retrieval is gated rather than funneled:

```math
C = \begin{cases}
\mathrm{Parallel}\big(\text{In-Cluster 3-Channel},\; \text{Constrained RWR}_{\le 2\text{-hop}}\big), & \text{if } \mathrm{conf} \ge \tau \text{ and not first post-switch turn} \\
\mathrm{Parallel}\big(\text{Flat 3-Channel Fallback},\; \text{Top-}m \text{ Mixed Quota}\big), & \text{otherwise}
\end{cases} \tag{10}
```

Final candidates undergo Reciprocal Rank Fusion (RRF) and budget-constrained MMR (biasing $\lambda \to 0.8$ toward relevance on the first post-switch turn). **Cascade is a gate, not a funnel**: high confidence narrows the search space, while low confidence or first-turn switches fall back to flat retrieval—guaranteeing **worst-case parity with the flat baseline**. RAPTOR-style cluster summary nodes [31] provide coarse context; RWR uses restart probability `0.3–0.5` (`0.5–0.7` on large jumps), ≤2 hops, and top-5% hub-edge annealing to prevent cross-topic bleed.

### 7.5 Switch Latency Budget

| Stage | Operation | p95 Budget |
|---|---|---|
| Detection | Multi-signal vote (overlapped with prior turn end) | ≤ 50 ms |
| Seed assembly | Focal seed + stale-seed decay | 5–10 ms |
| Routing / graph lookup | `focus_cache` O(1) fast path / constrained RWR | 10–30 ms |
| Retrieval | In-cluster 3-channel (parallel with RWR) | 40–60 ms |
| Fusion & packing | RRF + MMR | 15–25 ms |
| Write-back | Transactional checkpoint (sole serial point) | ≤ 100 ms |

End-to-end retrieval totals ~110–175 ms (`p95 < 200 ms`). Because **large-jump switches coincide with the coldest cache state**, graph construction is kept strictly off the critical path and `focus_cache` hit rate is treated as a release gate.

### 7.6 Fault Tolerance and FMEA Redlines

**Zero-Tolerance Redline**: Evicting the Constitutional Kernel—prevented via physical separation plus fail-closed outbound verification (missing constitutional blocks abort dispatch rather than proceeding "best effort"). All other failure modes degrade gracefully: switch oscillation (hysteresis + dwell + jitter freeze), topic misprediction (1-hop focus-stack rollback), recall timeout (budget truncation to resident working set), checkpoint write failure (fail-closed to prior checkpoint via idempotent journal replay), and graph failure (fallback to flat embedding/FTS recall). In short: **focus and recall are degradable enhancement layers; the constitution is a non-negotiable correctness layer**.

---

## 8. Foldable-Span SNR, Cold-Start Governance, and Production v2 / v0.6 Architecture (v0.5–v0.6)

Extended real-world production runs (single-session transcripts reaching 70 MB and host data directories accumulating 15,700+ fragmented files totaling 346 MB) exposed three systemic root causes hidden in synthetic benchmarks: (1) **trigger mismatch** from fixed turn counts (`turns=6`), (2) **dual-runtime & fragmented-storage bottlenecks** from spawning Python (`cl.py`) subprocesses and scanning thousands of files, and (3) **missing human-in-the-loop correction and rollback**. Sections 8.1–8.4 present the v0.5 (engine v2) overhaul; Section 8.5 details the v0.6 / Resido v0.2 production hardening and three-package open-source architecture.

### 8.1 Failure of Turn-Count Triggers and Dual Blind Spots of Naive SNR

In real agent workflows, **user turn count correlates with neither information gain nor noise accumulation**:

- **Single-turn tool storm (missed trigger)**: One user prompt (*"diagnose all failing tests"*) triggers 20–60 `tool/result` steps and repeated host injections—dumping 40k–80k tokens of procedural noise while incrementing turn count by `+1`. Waiting 6 turns slams directly into the host's 50% hard-compaction wall.
- **High-density terse Q&A (false trigger)**: Six short confirmations (*"approved / continue / fix #3"*) accumulate <1.5k dense tokens; folding them destroys recent verbatim precision.
- **Restart amnesia (cold-start failure)**: In-memory turn counters reset to zero on restart; reopening a bloated long session leaves governance dormant for 6 turns.

Yet replacing turn counts with **naive single-metric SNR** introduces two structural blind spots:

1. **Small-denominator premature fold (Turn-1 cold start)**: A 15-word prompt followed by a 2,500-token file read yields `SNR < 1%`; folding immediately destroys active working evidence before intent even converges.
2. **High-SNR prose leak (missed trigger)**: Twenty consecutive turns of pure architectural prose maintain `SNR > 0.75`, never triggering until forced into unstructured host compaction.

Hence the v0.5 triggering principle: **drive paging by Foldable-Span SNR, guard against premature folds with absolute reclaimable noise floors, bound worst-case growth with capacity ceilings, and make state mathematically stateless across restarts**.

### 8.2 Foldable-Span SNR and Stateless Three-Arm Trigger Machine

**Critical Constraint**: SNR must **never** be computed over the full prompt surface—only over the **foldable span** `shadow = selectShadowSpan(surface, keepRecentTurns)`, excluding protected `system` prompts and the most recent `keepRecentTurns` user turns (which will never be folded anyway and would distort benefit estimates).

**Definition 12 (Foldable-Span SNR).** Each node in `shadow` is deterministically classified in $O(N)$ with zero LLM calls:

- **Signal tokens** $T_{\mathrm{sig}}$: verbatim human user messages, visible assistant conclusions (excluding `thinking`/`reasoning` chains), existing structured `compact-checkpoint` blocks (already distilled state is signal, never noise), and compact tool headers (capped at 240 / 200 chars).
- **Noise tokens** $T_{\mathrm{noise}} = T_{\mathrm{host}} + T_{\mathrm{tool}} + T_{\mathrm{dup}}$:
  1. **Stale host re-injections** $T_{\mathrm{host}}$: superseded `skill-catalog`, `runtime-context`, `dsh-mnemon`, `time-context`, and `repeat-tool-reminder` blocks (100% redundant once later turns carry fresh copies);
  2. **Consumed tool payloads** $T_{\mathrm{tool}}$: oversized old-turn `tool/result` bodies, long `tool-call` arguments, and old-turn thinking traces;
  3. **Duplicate payloads** $T_{\mathrm{dup}}$: repeated file reads or stack traces caught via $O(1)$ head/tail fingerprints (first 140 chars + last 80 chars + length bucket, avoiding full-string hashing over multi-MB dumps).

Foldable-span SNR and net newly foldable volume are defined as:

```math
\mathrm{SNR}(\mathrm{shadow}) = \frac{T_{\mathrm{sig}}}{\max(1,\; T_{\mathrm{sig}} + T_{\mathrm{noise}})} \tag{11}
```

```math
T_{\mathrm{new\_fold}} = \max\big(0,\; T_{\mathrm{sig}} + T_{\mathrm{noise}} - T_{\mathrm{checkpoint}}\big) \tag{12}
```

**Stateless Hysteresis Property**: Because a fold replaces the old `shadow` with a single structured `compact-checkpoint` counted as $T_{\mathrm{checkpoint}}$ inside signal rather than noise, $T_{\mathrm{noise}}$ and $T_{\mathrm{new\_fold}}$ in any post-fold span **mathematically equal the net delta since the previous fold**. No volatile in-memory counters exist, yielding zero drift across arbitrary host restarts.

**Definition 13 (Three-Arm Trigger with Debounce).** Let `coldStart = (priorCheckpoints == 0 ∧ checkpointsOnSurface == 0)` and `capRatio = pressureTokens / contextWindow`. Subject to cooldown $\Delta t \ge \tau_{\min}$ (default `60 s`, waived on cold start) and delta debounce ($T_{\mathrm{noise}} \ge \Delta_{\mathrm{noise}} \lor T_{\mathrm{new\_fold}} \ge \Delta_{\mathrm{fold}} \lor \mathrm{capRatio} \ge \theta_{\mathrm{cap}}$, defaults `3,000` / `6,000` tok), triggering evaluates a three-arm disjunction:

```math
\mathrm{Trigger}(\mathrm{shadow}) = \big(\neg\mathrm{coldStart} \land \mathrm{SNR} < \theta_{\mathrm{snr}} \land T_{\mathrm{noise}} \ge N_{\min}\big) \;\lor\; \big(\mathrm{coldStart} \land (T_{\mathrm{noise}} \ge N_{\mathrm{cold}} \lor T_{\mathrm{fold}} \ge F_{\mathrm{cold}})\big) \;\lor\; \big(T_{\mathrm{new\_fold}} \ge F_{\max} \lor \mathrm{capRatio} \ge \theta_{\mathrm{cap}}\big) \tag{13}
```

Production defaults: $\theta_{\mathrm{snr}} = 0.35$ (>65% noise), $N_{\min} = 5{,}000$ tok, $N_{\mathrm{cold}} = 3{,}500$ tok, $F_{\mathrm{cold}} = 8{,}000$ tok, $F_{\max} = 18{,}000$ tok, $\theta_{\mathrm{cap}} = 0.42$ (acting proactively ahead of typical 50% host walls). The three arms log distinctly as `snr-degraded`, `snr-coldstart`, and `capacity-ceiling`.

![Figure 2. Foldable-Span SNR Anatomy, 3-Arm Stateless Trigger & Cold-Start Governance](./figures/fig2-snr-trigger-coldstart.en.svg)

*Figure 2: Foldable-span `shadow` partitioning, deterministic signal/noise accounting, stateless hysteresis, 3-arm disjunction trigger, and three-regime cold-start governance (matching exact production defaults in `packages/core/src/snr.js`).*

### 8.3 Three-Regime Cold-Start Governance

| Cold-Start Regime | Scenario | Core Risk | Governance Boundary |
|---|---|---|---|
| **Regime A: Fresh short session** | 0 memories, Turns 1–3 read one ~2.5k-tok file | Small-denominator SNR drop causes premature folding | `keepRecentTurns=2` leaves empty `shadow` in Turns 1–2; Turn 3 shielded by `N_cold=3,500` / `F_cold=8,000` floors |
| **Regime B: Restarted long session** | Reopened legacy session: `checkpoints=0` in DB but tens of thousands of tokens live on surface | Volatile counter resets; silent for 6 turns | Scans live surface directly; triggers `snr-coldstart` baseline on the very first turn (zero wait) |
| **Regime C: Early-turn tool storm** | Turn 1 alone injects ≥15,000 tok of tool noise | `keepRecentTurns=2` blocks folding, yet folding an in-flight Turn 1 truncates live evidence | **Once Turn 2 starts (`realTurns ≥ 2`)**: dynamically shrinks `keepRecentTurns` to `1` (folds completed Turn 1, protects live Turn 2); **inside Turn 1 (`realTurns ≤ 1`)**: never interrupts in-flight turn—delegates to intra-turn `tool-result-pruner` |

### 8.4 Production v2 Core: Single-File SQLite, Structured Distillation & Human-in-the-Loop

![Figure 3. Resido v0.6 / v0.3 Production Runtime, Zero-Copy Rollback & Three-Package Topology](./figures/fig3-v2-runtime-delta-rollback.en.svg)

*Figure 3: Shipped v0.6 / v0.3 runtime pipeline (left: exact `agent/pre-step` and `session/event` hook order in `packages/dsh/index.js`, native `image/offload`, Delta v2 `supersedes_id` evolution, and cross-OS zero-copy Zstd frame rollback) and host-agnostic three-package open-source topology (right: `@resido/core` 10 subpaths, `@resido/mcp`, `@resido/dsh`, and strictly decoupled `eval/`).*

1. **In-Process Single-File SQLite (Zero Python)**: Powered by Node.js 24 built-in `node:sqlite` (`WAL + FTS5 + CJK LIKE fallback`), collapsing 15,700+ fragmented v1 files into one database (`meta`, `memories`+`memories_fts`, `checkpoints`, `gate_events`, `recall_events`, `curation_log`). Legacy migration applies a *minimal-hygiene rule*—importing only manually pinned/locked items while discarding thousands of noisy regex-extracted v1 atoms.
2. **Structured LLM Distillation with Five Guardrails**: (i) disables implicit chain-of-thought (`reasoningEffort: "off"`) or raises `maxTokens ≥ 4096` if reasoning is forced; (ii) validates per-memory source `{text, seqs}` against transcript whitelists with deterministic lexical fallback; (iii) rejects `finish.reason="max-tokens"` truncations and falls back cleanly; (iv) decouples SQLite persistence from surface replacement so concurrent `surface-changed` races never waste distillation tokens; (v) unifies `shadowPriceTokens` and `resolveContextWindow`.
3. **Zero-LLM Push Auto-Recall & Citation Loop (`1–2 ms`)**: Executes on `agent/pre-step` (`step===1`), querying out-of-window session archives and cross-session `project`/`global` memories via FTS5 + CJK 2-gram + semantic `tags`, capped at ≤500 tokens and injected natively (`runtime-context / recall`), then auditing `assistant/message` responses to record `recall_events.cited`.
4. **4-View Human-in-the-Loop Workbench & Eval Decoupling**: Consolidates the UI into `Cockpit`, `Workbench` (inline CRUD, `user_locked` / `auto_protected` badges, fold Diff, O(1) verbatim provenance, live SNR health bar), `Timeline` (fold/recall/gate/curation history with one-click atomic rollback, upgraded to cross-OS zero-copy Zstd frame rollback in v0.3; see §8.6), and `Settings` (policy + multimodal/storage controls + on-demand cold-session import). All evaluation harnesses are strictly decoupled into `eval/`.
5. **Day-0 Adoption & Head-Tail Anchoring**: Preserves opening-turn quotas (`buildDistillInput`) so 60×3 KB tool floods cannot erase Turn-1 constraints; read-only Day-0 adoption (`adoptExistingSession`) distinguishes generic host compactions from Resido checkpoints without touching `session.surface`; sub-turn timeouts (`35 s`) skip safely rather than overwriting fresh work with stale snapshots.
6. **Zero-Touch Auto-Protection & `project_key` Isolation (Schema v7)**: Automatically protects hard constraints on Turn 1 (`auto_protected=1`), promotes items surviving ≥3 folds to `scope='project'` bound strictly to canonical workspace `project_key` (`0.0%` cross-project leakage), and supports 3 ms zero-decompression discovery of cold `.jsonl.zstd` sessions.
7. **Incremental Delta Distillation, 3-Channel Push Recall & Honest Accounting**: Once ≥3 active memories exist, switches from full rewrite (`O(|M|)`) to compact `M1..Mn` delta operations (`keep/update/add/drop`, `O(|Δ|)`), cutting production `sub-turn` latency from **17.8 s to 7.8 s (-56%, zero failures)**; expands Push recall with `focus-augmented` (strictly filtering small talk, `0.0% FPR`) and mid-turn `tool-discovery` channels; and reports **net savings after deducting Resido's own distillation tokens (`netAfterDistillTokens`)**.

### 8.5 v0.6 / Resido v0.2 Evolution: Delta v2 Supersession, KV-ROI, Dual-State Rollback & 3-Package Architecture

To serve the broader open-source ecosystem beyond a single host, **v0.6 (npm `v0.2.0`)** completes four architectural upgrades:

1. **Delta v2 Explicit Supersession Chain (Schema v8, `supersedes_id`)**: Previously, non-user-locked but auto-protected (`auto_protected=1`) decisions were difficult to retire cleanly when plans changed, risking coexisting old/new rules. Delta v2 adds an explicit `replace` operation targeting `M_k`: on write, the engine atomically archives the superseded row, links `supersedes_id` (inheriting protection while still blocking unauthorized overwrites of `user_locked` invariants), and filters superseded ancestors out of `searchRecallPool`.
2. **Script-Aware Token Metering & KV-Cache-Aware ROI (Schema v9/v10)**: Replaces coarse `chars/4` estimates with an $O(N)$ script-weighted estimator (`@resido/core/tokens`: CJK `0.68`, ASCII alphanumeric `0.25`, code punctuation `0.35`, emoji surrogate pairs) and persists real streamed LLM `usage` (including `cachedInputTokens`) in `checkpoints`. The cockpit and eval ledger compute **KV prefix rebuild overhead**, **3-step net savings**, and **average break-even step count** from real telemetry rather than heuristics.
3. **Atomic Dual-State Reversible Rollback & Security Guardrails**: Before folding, v0.2 captured both a synchronous SQLite memory snapshot (`memories_snapshot_json`) and an async APFS `clonefile` COW transcript snapshot (upgraded in v0.3 to cross-platform zero-copy Zstd frame rollback; see §8.6). One-click rollback atomically restores both disk transcript and SQLite memory while preserving post-fold manual locks; `apply-failed` triggers automatic compensation so surface and ledger never diverge. Built-in security hardening adds automatic secret redaction (`[REDACTED]`), cross-origin CSRF guards on all HTTP endpoints, and path-confinement fences for cold-session imports.
4. **Host-Agnostic Three-Package Architecture (`@resido/core` + `@resido/mcp` + `@resido/dsh`)**:
   - **`@resido/core`**: Host-agnostic pure Node.js 24 + `node:sqlite` kernel (10 subpath modules incl. `@resido/core/media`, zero external runtime dependencies).
   - **`@resido/mcp`**: Zero-dependency JSON-RPC 2.0 Stdio MCP Server (`2024-11-05` & `2025-03-26`, supporting both NDJSON and `Content-Length` framing), exposing **8 `resido_*` tools, 3 `resido://` resources, and 2 prompts** for Claude Code, Cursor, Codex CLI, Windsurf, and Antigravity.
   - **`@resido/dsh`**: Fully DSH-spec-compliant plugin featuring a Format-1 Plugin Market index (`dsh-market.json`), 5-language UI (`zh-CN`, `en`, `zh-HK`, `zh-TW`, `ja`) with localized `meta.detail` docs, automatic registration of all 7 pure-SQLite `resido_*` tools via `ctx.inject(["tools"], ...)`, and seamless dual-track backward compatibility with legacy ContextLedger routes, XML tags, env vars, and database paths.

### 8.6 Multimodal Image Governance & Cross-Platform Zero-Copy Rollback (Implemented & Verified in v0.3)

Production log audits on a 75.5 MB live engineering session (`session-20e720f7`, 83,101 events) exposed two structural blind spots in v0.2 when generalizing across multimodal LLMs and non-APFS operating systems. Both have now been implemented end-to-end across `@resido/{core,mcp,dsh}` (Schema v11) and verified against automated regression suites plus real production log copies:

1. **Multimodal Blindness → Lifecycle-Split Governance & Two-Stage Offloading (Pixel Offload + Semantic Distillation)**:
   - **Empirical finding**: The 75.5 MB trace contained **31 high-resolution image blocks** (`30` from `tool/result` = **96.8%**, only `1` from `user/message` = 3.2%; e.g. `1440×2500`, `1440×2560`, totaling ~55k–75k vision tokens), yet reactive error-driven offloading fired **0 times** (`inline_offloaded = 0`). Meanwhile, v0.2's text-only scanners (`snr.js`, `llm_distill.js`, `compact.js`) priced images at `0` tokens, silently skipped image-only user turns during distillation, and allowed `sub-turn` compaction to fold active turn reference images mid-task.
   - **Cross-LLM implementation**: (i) Added a host-agnostic `@resido/core/media` normalizer supporting DSH, OpenAI (`image_url`), Anthropic (`source`), and MCP (`data`/`mimeType`) image blocks with `offloaded` awareness, 512×512 tile-based vision token estimation, and an **active image count soft cap** (`maxShadowImages=4`); (ii) **split lifecycles**: `tool/result` transient screenshots (96.8%) undergo batched intra-turn step offloading (`pruner.js` retains `keepRecentToolImages=2` newest frames and fires native `image/offload` once `≥3,000 vision tok` or `≥3` stale images accumulate; `@resido/mcp`'s `resido_snr_check` returns structured `mediaOffload` advice), whereas `user/message` reference images are hard-protected throughout the active turn (including `sub-turn`, `protectUserTurnImages=true`); (iii) on cross-turn folding, `llm_distill.js` injects `[image: name · W×H · ref=...]` placeholders so visual conclusions and stable attachment pointers survive in the working set while originals remain locally retrievable.
2. **Whole-File Snapshot Waste → Two-Layer Cross-Platform Zero-Copy Reversible Architecture**:
   - **Empirical finding & industry benchmark**: Copying the entire `session.v4.jsonl.zstd` before every fold accumulated `251 MB` logical snapshot footprint locally (3 copies of a 75.5 MB file = `223 MB`). While macOS APFS masks physical cost via `clonefile` COW, **Linux (ext4) and Windows (NTFS)** silently fall back to **75 MB physical deep copies** on every fold. By contrast, Claude Code (JSONL tree pointers), OpenHands V1 (event-sourced view replay), LangGraph (checkpointer deltas), and Cline (content-addressed Shadow Git) perform zero whole-log file copies.
   - **DSH container verification & zero-copy implementation**: Live container inspection confirmed that DSH's `session.v4.jsonl.zstd` is a strictly append-only **concatenated Zstandard frame container**—the 75.54 MB file comprises **`39,234` independent checksummed Zstd frames**, scanned end-to-end in pure Node 24 in **`15.1–16.5 ms`**. Recent compaction boundaries sat only **`303–795 KB`** from EOF (**99.0%–99.6% smaller** than copying 75.5 MB), while revealing that DSH's `200 ms` write-behind buffer can coalesce adjacent events into the same ~5 KB frame. The v0.3 two-layer implementation resolves this cleanly across all hosts:
     - **`@resido/core` (Schema v11, universal)**: `checkpoints` idempotently adds the host-agnostic logical anchor `pre_fold_seq` and `rollback_kind` alongside ~10 KB `memories_snapshot_json`—**never copying host transcripts**;
     - **`@resido/dsh` (`zstd_rollback.js` + `distill.js` + 5-language Settings UI)**: eliminates whole-file snapshots on the fold hot path by default (`rollbackMode="zero-copy"`, **0 B disk copy, 0 subprocesses**). Only on explicit rollback (when the session is not live in memory), it scans backward to locate the exact Zstd frame `F` and intra-frame index `k` of `compaction/start(compactionId)`, backs up only the small `[F.start .. EOF]` tail delta (`.tail.zstd`), truncates cleanly at `F.start` (or recompresses solely that single ~5 KB frame keeping events `0..k-1` when `k > 0`, with fail-closed magic/decode verification), and atomically restores SQLite memories while pruning orphan `latest-*.json`, legacy v1 `resident-merge-*.json`, and rotating `audit.jsonl` (>2 MB → 512 KB). Measured on a copy of the live 75.54 MB production log: full rollback completed in **`23.2 ms`** with a **`303.2 KB` (0.39%, -99.61%)** tail backup and **byte-identical** restoration from `.tail.zstd`. All multimodal and storage parameters are configurable via `/api/resido/v2/settings` and the 5-language workbench UI.

### 8.7 Strict 6-Slot Working-Set Schema v2, Online Agent Alignment & Bounded Persistence (v0.3 Hardening)

A deeper 10-day production database and live working-set audit (`2026-12-04 → 2026-12-14`) revealed that typed slots plus a global 2,500-token cap alone still suffer from two structural regressions over multi-day operation: **working-set prose/zombie drift** and **monotonically growing SQLite persistence**:

1. **Production Audit Evidence**:
   - **Working-set SNR erosion**: Inspecting an active multi-turn working set (`3,037 chars / 1,336 tok`) exposed four recurring defects: (i) the `goal` slot could silently vanish across incremental folds; (ii) obsolete milestone status (e.g., earlier-version test failures) lingered in `decisions` as "zombie entries" once auto-protected; (iii) one-off research findings leaked into `constraints` and promoted to project scope; and (iv) `progress` accumulated 9–10 verbose bullets while `open_issue` and `next_step` shared a single mixed block—and host B-path official compaction (`officialMode="preserve-official"`) reverted structured working sets back into free-form prose.
   - **Unbounded persistence growth**: Over 10 active days the single SQLite store grew to **`11.74 MB`** (`8,832 KB` main DB + `3,191 KB` WAL, peak `+1.87 MB/day`): `checkpoints` (`827` rows) accounted for **84% of all payload (`6,195 KB`)**—dominated by `memories_snapshot_json` (`3,458 KB`), `working_set` (`1,356 KB`), `diff_json` (`1,242 KB`), and `331` `skipped` rows with no global cap; `active` memories of closed sessions never archived; and SQLite's default `PRAGMA auto_vacuum = 0` (NONE) prevented deleted pages from returning to disk.
2. **Strict 6-Slot Working-Set Contract (Schema v2)**:
   - Enforces six deterministic slots with **per-slot hard cardinality caps (`DEFAULT_SLOT_CAPS`)**: `goal` (`1`), `constraints` (`≤6`, with `user_locked` and `auto_protected` exempt from eviction), `decisions` (`≤5`), `verified_state` (`≤5`, mapped to `progress` for verified file paths, metrics, and artifacts), `open_questions` (`≤5`, mapped to `open_issue`), and `next_action` (`1`, mapped to `next_step`), targeting crisp ≤70-char bullets instead of prose.
   - **Four companion mechanisms**: (i) **dual-friendly rendering + structured `schema` JSON**: keeps existing bracket anchors while exposing canonical Schema v2 keys (`〔当前目标〕 goal:`, `〔生效约束〕 constraints:`, `〔关键决策〕 decisions:`, `〔已验证进展〕 verified_state:`, `〔待确认事项〕 open_questions:`, `〔下一步〕 next_action:`), and returns a machine-readable `schema` object from `renderWorkingSet()`; (ii) **anti-zombie evolution (`retire` + `goal` continuity)**: extends Delta v2 with `retire: [{ id, reason }]` so models can cleanly retire obsolete non-`user_locked`, non-`constraint` items (audited in `curation_log`) while preserving the active `goal` if a Delta omits it; (iii) **structured B-path default (`officialMode="structured-schema"`)**: replaces host prose compaction with the structured 6-slot working set whenever structured memories exist (keeping `"preserve-official"` opt-in); and (iv) **online agent alignment**: zero-downtime cutover in DSH plus tightened per-slot caps and structured `schema` in subagent inheritance, and canonical slot aliases (`verified_state` / `open_questions` / `next_action`) plus structured `schema` JSON in `@resido/mcp`.
3. **Four-Layer Bounded SQLite Persistence (Steady-State Ceiling `~5–15 MB`)**:
   - **Tiered `checkpoints` payload pruning & global cap**: deletes `skipped` rows `>3 d`; caps rows at `50 / session` and `1,500` globally; nulls `memories_snapshot_json` beyond newest `3 / session` or `>7 d`; nulls `working_set` and `diff_json` beyond newest `10 / session` or `>14 d` while keeping lightweight telemetry columns intact for KPIs;
   - **Stale-session archival & per-project active cap**: transitions non-locked `active` session memories inactive for `>30 d` to `status='archived'` (preserving cold recall and lookup-by-ID), caps archived rows at `1,500` (`>30 d` overflow pruned), and caps non-locked `scope='project'` active rows at `30 / project_key` (`user_locked = 1` remains 100% exempt);
   - **`curation_log` TTL**: enforces a `30 d` / `1,500`-row ceiling while always preserving the newest `200` entries for undo;
   - **Incremental disk reclamation**: enables `PRAGMA auto_vacuum = INCREMENTAL` on newly created databases, executes non-blocking `PRAGMA incremental_vacuum(128)` during retention passes, and exposes `compactDatabase()` to migrate legacy `auto_vacuum = 0` databases safely.

---

## 9. Theoretical and Complexity Analysis

1. **Per-Turn and Trigger Probing Cost**: Incremental atom scoring operates over new events only (`O(|e_t|)`). Foldable-span SNR evaluation (`measureSpanSnr` + `evaluateSnrTrigger`) performs a single $O(|\text{surface}|)$ pass with $O(1)$ head/tail duplicate fingerprinting—staying **<1 ms with zero LLM cost** even on multi-MB tool outputs. Async LLM distillation fires solely when the 3-arm trigger activates, off the blocking path.
2. **Online Read/Write & Recall Latency**: In-process `node:sqlite` (`WAL + FTS5`) holds core 4-table queries at **~1.7 ms**, 6-rule constitutional gating at **~1–2 ms**, and 3-channel Push recall at **1–2 ms**. Under optional graph extensions, BM25/ANN lookups scale as $O(\log n)$ and bounded RWR (top-$m$ subgraph, 10–20 iterations) as $O(|E_{\mathrm{sub}}|)$ [15].
3. **Drift Control**: Lossy compression drift is bounded by four complementary layers: (i) Tier-0a/0b constitutional invariants and Delta v2 `O(|Δ|)` edits preventing rewrite erosion, (ii) inline workbench Diff + O(1) verbatim provenance + atomic dual-state rollback for immediate human correction, (iii) cryptographic pointer hashes converting silent drift into explicit mismatch alerts, and (iv) background dreaming sampling driving per-error survival down exponentially as $(1 - p)^n$.
4. **Worst-Case Paging Cost**: Because evicted items remain recoverable via pointers in $O(1)$ retrieval, the worst-case cost of Algorithm 3 is bounded recall latency rather than permanent information loss. Structural exemption of Tier-0 constraints plus fail-closed outbound gating drives the $\lambda_2$ constraint-violation term structurally toward zero.
5. **Attention Savings**: If resident context shrinks to fraction $\rho$ of raw history (empirically `0.02–0.25` in tool-heavy workflows, `0.2–0.4` in prose workflows), raw attention waste drops by $\approx (1 - \rho)$ while SNR triggering eliminates both *late-compaction dilution* and *premature-fold precision loss*.

---

## 10. Evaluation Protocol and Multi-Stage Empirical Results

### 10.1 Metrics, Baselines, and Benchmarks

- **Metrics**:
  - **AUR (Attention Utilization Rate)**: Token fraction of resident items whose ablation alters model output.
  - **CSR (Constraint Survival Rate)**: Compliance rate on Turn-1 canary constraints audited after $N$ turns [17].
  - **Recall-P/R@k & FPR**: Precision, recall, and false-positive rate of cue-driven recall.
  - **DR (Drift Rate)**: Fraction of early-stage canary facts corrupted or dropped across consecutive distillation stages.
  - **TSR (Net Token Savings Rate)**: Net token reduction **after deducting Resido's own distillation input and output tokens**.
  - **Trigger Precision (v0.5)**: Cold-Start A false-fold rate (target `0%`), Cold-Start B Turn-1 wakeup rate (target `100%`), high-SNR short-dialogue false-fold rate (target `0%`), and single-turn tool-storm response latency (target `≤1` turn).
  - **End-to-End Task Quality**: Rubric pass rate matched against raw full context.
- **Baselines**: (1) `raw-full`; (2) threshold sliding window + generic rolling summary; (3) MemGPT-style model-invoked paging; (4) hybrid history stack [18]; (5) fixed turn cadence (`cadence=6`); (6) component ablations (no Delta / no anchoring / no Tier-0b protection).
- **Benchmarks**: Long-session subsets of LoCoMo [10], MemBench [11], MemoryAgentBench [12], a 50+ labeled topic-switch benchmark (v0.4), and decoupled real engineering traces + live LLM suites in [`eval/`](../../eval/).

### 10.2 v0.4 Three-Stage Acceptance Results (2026-11)

| Benchmark / Check | Measured Result | Protocol / Evidence |
|---|---|---|
| Synthetic Scenarios T1–T8 | TSR `78.3%`, CSR `100%`, Recall `100%`, Dreaming detection `100%` (threshold baseline CSR `0%`) | 24-turn synthetic engineering session vs. 3 baselines |
| Real-Session Token Reduction | `81.9%` (`21,442 → 3,881`); `92.9%–99.3%` post-calibration across scales | 9 real engineering sessions |
| Live E2E Proof (Gate 0) | Folded-fact probe: treatment arm (workset + push recall) 4/4 metrics + baseline conclusion with `ptr=seq99`; control arm abstained completely | Two-arm live LLM, clean uncontaminated transcript |
| Recall Latency | `109 ms @ 3,000 atoms` (with cached tokens/vectors) | Unit performance benchmark |
| Gated Cascade (Gate 2) | `p50 = 29.8 ms` / **`p95 = 34.8 ms` @ 3,000 atoms** (`<200 ms` budget); real-session 5-Q A/B: flat hits ⊆ cascade, mean overlap `7.6/8+` (**zero regression**) | `ab_flat_vs_cascade` trace |
| `focus_cache` Fast Path | **`131×` speedup** (`14.2 µs` vs. `1,857 µs` cold), LRU-K ≤ 2 | 3,000-atom graph benchmark |
| Community Soft Hierarchy | Label propagation on 1,000 atoms / 3,549 edges in `0.005 s` (53 communities; Leiden upgrade probe) | 1k-scale benchmark |
| Topic Detector Calibration | Seed set (12 events): `P = 0.706` / `R = 1.0` / `F1 = 0.828` (`enter=0.65 / exit=0.60`, 108-grid sweep) | `switch_eval` seed set |
| Chaos Redlines (Gate 1/2) | Constraint loss `= 0`, outbound block `= 100%`, write-failure recovery `= 100%`, zero missing turns | Seeded `chaos_test` |

### 10.3 v0.5 / v0.6 Production Core, Live LLM & Multi-Arm Results (2026-12)

| Benchmark / Capability | Measured Result | Protocol / Evidence |
|---|---|---|
| Single-File SQLite & Zero-Python Core | Schema v7–v10 (`WAL + FTS5`, auto WAL TRUNCATE) cold init **`4 KB / 27.48 ms`**; retired 15,764 v1 files (`209.52 MB` reclaimed) and 2,200+ legacy lines; all 7 agent tools execute 100% pure Node + SQLite with zero `cl.py` | `smoke_v44`–`smoke_v54` |
| Must-Keep & Outbound Gate Latency | `mustkeep.js`: `4.46 ms` cold / `<0.1 ms` cached; v2 `gate`: `3.60 ms` under `1.5 MB` stress; **live avg `0.68–0.94 ms`, `p95 = 1 ms`**, zero timeouts, zero false-positive `suboptimal` on fresh sessions | `smoke_v48`, `smoke_v53`, live DB |
| Foldable-Span SNR & Production Folds | `measureSpanSnr`: **`0.351 ms`** (zero LLM); live consecutive folds compressed **`185,543 → 1,648 tok (-99.1%)`** and sub-turn **`105,705 → 1,617 tok (-98.5%)`** (**287,983 tok** saved in 36 s); shared `pruner × distill` lock eliminated self-induced `surface-changed` | `smoke_v47`, `smoke_v50`, live DB |
| Zero-Touch Protection & `project_key` Isolation | Under `user_locked=0`, auto-protected existing hard constraints and auto-promoted **3 core rules** to `scope='project'` after ≥3 folds; same-project inheritance **100%**, cross-project leakage **`0.0%` (0 items)**; cold-session scanner discovered 20 `.jsonl.zstd` archives in **`3 ms`** | `smoke_v54`, `smoke_v55` |
| Background Pre-Distillation & Sub-Turn Compaction | Pre-distill during reading window achieves **`<30 ms` zero-wait hit** on next user turn with in-flight promise coalescing; sub-turn compaction pins the original turn request with 35 s anti-amnesia timeout | `smoke_v51`, `smoke_v53` |
| Push Recall & Subagent Governance | `recall.js`: **`1.03–2.01 ms`**, live first hit (`2.62 ms`, 108 tok) closed-loop `cited=1`; `subagent.js` pushes ≤900 tok same-project parent workset and deduplicates `subagent-settled` write-backs | `smoke_v48`, `smoke_v52`, `smoke_v53` |
| **5-Arm Real-Trace Replay** *(4 long sessions, 118 turns, 4,995 steps)* | Cross-turn SNR + pruner saved `91.9%`; adding **sub-turn compaction** achieved **`98.4%` net savings** vs. `raw-full` (`220.7M` vs. `13.41B` cumulative tokens, incl. distill); 50%-wall hits dropped **`4,938 → 532 (-89.2%)`**; worst single-turn peak dropped `867,733 → 110,775 tok (-87.2%)`; **CSR `100.0%`** (vs. `51.2%` `cadence=6`), zero premature folds; Push recall **`Recall@4 = 91.7%` / `FPR = 0.0%`** | [`eval/replay_bench.mjs`](../../eval/replay_bench.mjs) |
| **Live 14-Q 3-Arm QA & Stress Ablations** *(`deepseek-v4-flash`, 42 live calls)* | **`resido`** matched `raw-full` at **`12/14` auto (`85.7%`, Rubric `91.1%`; `13/14` human-audited + 1 truncated at 600-tok cap)** while cutting mean prompt tokens **`12,606 → 2,942 (-76.7%)`** and p50 latency **`3,289 → 2,607 ms (-20.7%)`**; generic `official-compaction` scored **`4/14` (`28.6%`, Rubric `33.3%`; `0/13` on engineering Qs after auditing abstentions)**. Ablations: Day-0 60×3 KB flood head-tail anchoring **`3/3` vs. `0/3`**; 140-tok extreme cap zero-touch Tier-0b **`2/2` vs. `0/2`**; cross-project leakage **`0.0%`** | [`eval/live_llm_eval.mjs`](../../eval/live_llm_eval.mjs) (`live_llm_eval_2026-12-04T15-06-59.json`) |
| **Live 4-Arm E2E Multi-Stage Drift & Net Ledger** *(`deepseek-v4-flash`, zero pre-seeded memory)* | 3 consecutive live distillation stages + 6 canary DR checks + 10 E2E QA: **`resido-delta`** achieved **`10/10` (`100.0%`, Rubric `100.0%`)**, **`DR = 0.0%`**, **net total savings `83.8%` after deducting all `5,749` distill tokens** (`15,217` vs. `94,027` total tokens), cumulative distill time `8,972 ms` (Stage 3: `2,759 ms` / 672 chars, 3 live Push recalls); **`resido-full-rewrite`** dropped to `7/10` (`70.0%`), **`DR = 16.7%`**, Stage 3 bloated to `8,816 ms` (**3.2× slower**); **`official-live-summary`** scored `9/10` (`86.1%` net savings) but lost the rationale for dropping Redis and missed external `mustKeep`; **`raw-full`** scored `9/10` (`94,027` tok) | [`eval/e2e_drift_eval.mjs`](../../eval/e2e_drift_eval.mjs) (`e2e_drift_eval_2026-12-05T01-28-30.json`) |
| **v0.6 / Resido v0.2–v0.3 Hardening, Schema v2, Multimodal, Zero-Copy & Bounded Persistence** | Schema v11 (`supersedes_id`, real `usage`/KV-ROI, `pre_fold_seq`/`rollback_kind`), Strict 6-Slot Working-Set Schema v2 (per-slot caps + `retire` anti-zombie + `officialMode="structured-schema"` + MCP canonical aliases & `schema` JSON), 4-layer bounded SQLite persistence (tiered checkpoint payload pruning, stale-session archival, `auto_vacuum = INCREMENTAL`); cross-LLM `@resido/core/media` + batched native `image/offload` + active-turn user image protection; zero-copy Zstd frame rollback verified on a 75.54 MB live log copy at **`23.2 ms`** / **`303.2 KB` (-99.61%)**; CI **`26/26` suites green** + **`3/3` isolated `/tmp` npm tarball installs passing** | `scripts/run-tests.mjs`, `scripts/verify-tarballs.mjs`, `smoke_v61`–`smoke_v67`, `smoke_mcp` |

![Figure 4. Multi-Stage Empirical Results](./figures/fig4-empirical-benchmarks.en.svg)

*Figure 4: Summary of measured results across real-trace replay, live 3-stage continuous distillation, and live 14-question QA (all sourced from `eval/reports/`, deducting distillation tokens from all net savings).*

### 10.4 Honest Limitations

1. **Cross-Family & Ultra-Long Horizons**: Live E2E benchmarks are currently verified on `deepseek-v4-flash` (3-stage continuous distillation + 14-question QA). While 3-stage rolling summaries still reach `9/10`, extending blind coding evaluations to 10–30 stages across Claude, GPT, and open-weight long-context families remains future work.
2. **Proportional Complexity Thresholds**: At hundreds of memory entries per workspace, Delta v2 + Tier-0 auto-protection already attains **`DR = 0.0%`**, demonstrating that heavyweight graph RWR/Leiden and offline LLM dreaming are unnecessary bottlenecks on small-to-medium local stores and should remain scale-gated until multi-thousand-entry cross-project stores demand them.
3. **Sub-Turn Cooldown vs. KV-Cache Calibration**: Offline 5-arm replay modeled sub-turn cooldown at 6 steps; calibrating the production 90 s cooldown against provider prompt-cache hit rates across multi-week workloads is now instrumented via Schema v9/v10 real `usage` telemetry and remains an active empirical track.

---

## 11. Risks and Discussion

1. **Distillation Drift**: Inherent to any lossy compression. Mitigated via immutable Tier-0 locks, Delta v2 `O(|Δ|)` diffs, inline workbench inspection, O(1) verbatim provenance, atomic dual-state rollback, and optional dreaming audits.
2. **Soft-Signal Loss**: Tone and implicit style resist atomization. Mitigated by keeping the most recent `keepRecentTurns` verbatim and promoting explicit user rulings to `CONSTRAINT`.
3. **Hallucinated Writes**: Model inferences mistaken for ground truth. Mitigated by tiered `Trust` priors, explicit provenance tags, and dreaming verification.
4. **Graph Cold-Start Noise**: Sparse early graphs weaken RWR. Mitigated by running graph retrieval strictly in parallel with FTS5/dense channels and adapting weights via utility feedback.
5. **Privacy and Security**: All state stays 100% local in SQLite/JSONL with automatic secret redaction (`[REDACTED]`), CSRF/Origin guards, and cold-import path confinement.
6. **Evaluation Validity**: Benchmarks remain strictly decoupled from runtime code in `eval/`, deducting distillation overhead honestly from every reported savings figure.
7. **Positive Feedback Pollution (v0.4)**: Mispredicted focus corrupting recall and distillation. Mitigated via read-only recall surfaces, conservative switch thresholds, audit trails, and 1-hop focus rollback.
8. **Subagent Coverage Gaps (v0.3)**: Cross-tool or external-host subagents can still leave blind spots; explicit coverage indicators prevent silent omission.
9. **Over-Engineering Small Corpora (v0.4–v0.6)**: Lessons from GraphRAG show heavy graph pipelines over-engineer small corpora. Resido deliberately keeps a minimal pure-SQLite backbone and gates advanced graph/dreaming layers behind real scale needs.
10. **SNR Heuristic Edge Cases (v0.5)**: Occasionally a just-finished tool output holds exact line numbers needed on the very next turn; shrinking `keepRecentTurns` to `1` during an extreme Turn-1 storm (`≥15,000 tok`) risks rework if distillation omits a line number. Mitigated by keeping `keepRecentTurns=2` as default, triggering shrinkage only under ≥15k-tok storms, and backing every fold with O(1) provenance lookup and one-click reversible rollback.
11. **Multimodal Blindness vs. KV-Cache Trade-Off (Implemented in v0.3)**: Ignoring vision tokens leaves high-res tool screenshots accumulating indefinitely, whereas offloading one image per step thrashes prompt-cache prefixes. Mitigated by batched step-level offloading for tool screenshots (retaining latest 2 frames, triggering at ≥3,000 vision tokens or ≥3 stale images) while hard-protecting active-turn user reference images and preserving `ref` pointers across folds, all user-tunable in the 5-language Settings UI (§8.6).
12. **Cross-Platform Snapshot Copying & Truncation Boundaries (Implemented in v0.3)**: Relying on APFS `clonefile` degrades to expensive physical deep copies on Linux/Windows; moving to Zstd frame-level tail truncation must guard against `200 ms` coalesced frames and rolling back past newer turns. Mitigated by single-frame surgical trimming, `.tail.zstd` delta backups, fail-closed magic/decode verification, and exposing both `memoriesOnly` and full rollback paths (§8.6).

---

## 12. Conclusion

Grounded in the **attention-budget** first principle, this paper argued that long-session context governance is not about "fitting more tokens", but ensuring every token earns its attention rent. We presented **Resido** *(formerly ContextLedger)*: replacing reactive byte-threshold summarization with Foldable-Span SNR accounting, replacing raw history accumulation with a constitutionally protected resident working set plus lossless provenance pointers, and replacing passive loss with push-first cue-ordered recall and Delta v2 incremental evolution. Across six architectural milestones—from v0.1 formalization and seven core algorithms, v0.3 runtime-form engineering, v0.4 topic switching and gated cascade recall, v0.5 Foldable-Span SNR and zero-Python `node:sqlite` unification, to **v0.6 / Resido v0.2–v0.3** (`supersedes_id` evolution chains, script-aware token & KV-ROI telemetry, **cross-LLM two-stage multimodal image governance**, **cross-platform zero-copy Zstd frame-level rollback** in Schema v11 verified at `23.2 ms` / `-99.61%` backup size on a 75.54 MB live log copy, and the three-package `@resido/{core,mcp,dsh}` open-source ecosystem)—Resido delivers **98.4% net token savings**, **-89.2% fewer 50%-wall hits**, and **100.0% Constraint Survival Rate** on real-trace 5-arm replay; achieves **10/10 (`100.0%`), `0.0%` cumulative drift, and `83.8%` net total savings (after distillation cost)** on live 3-stage `deepseek-v4-flash` distillation; and passes **26/26 CI regression suites** plus **3/3 isolated npm tarball installs**. Future work focuses on cross-family (Claude / GPT / open-weight) ultra-long blind coding benchmarks and adaptive KV-cache cooldown calibration.

---

## References

[1] Anthropic. *Managing context on the Claude Developer Platform (context editing & memory tool)*, 2025. https://claude.com/blog/context-management

[2] Anthropic. *The components of agent memory*, 2026. https://www.anthropic.com/research/components-of-agent-memory

[3] Letta. *Sleep-time compute*, 2025. https://www.letta.com/blog/sleep-time-compute

[4] Packer C, Wooders S, Lin K, et al. *MemGPT: Towards LLMs as Operating Systems*. arXiv:2310.08560, 2023.

[5] Milvus. *Context engineering strategies that prevent context rot*, 2025. https://blog.milvus.io/keeping-ai-agents-grounded-context-engineering-strategies-that-prevent-context-rot-using-milvus

[6] *Reminiscence: A cognitive science-inspired memory architecture for AI agents*. Zenodo, 2026. https://zenodo.org/records/20088750

[7] *Integrated Memory Intelligence (IMI) system*. Zenodo, 2026. https://zenodo.org/records/20129688

[8] *PARSER: Read in parallel, reason in depth for long-context LLM agents*. arXiv:2609.06702, 2026.

[9] *CTXAgent: Self-controlled context management of LLM agents*. arXiv:2610.34425, 2026.

[10] Maharana A, Lee D, Tushar S, et al. *Evaluating very long-term conversational memory of LLM agents (LoCoMo)*. 2024.

[11] Tan T, et al. *MemBench: Towards more comprehensive evaluation on the memory of LLM-based agents*. ACL Findings, 2025.

[12] Hu C, et al. *MemoryAgentBench: Evaluating memory in LLM agents*. 2025.

[13] Yu S, et al. *Agentic memory: Learning unified memory operations for LLM agents*. 2026.

[14] Zep/Graphiti. *Temporal knowledge graph memory for AI agents*. 2024–2025.

[15] *MemGraphRAG: Memory-based multi-agent system for graph retrieval-augmented generation* (incl. HippoRAG 2 comparison). arXiv:2606.00610, 2026; Gutiérrez B J, et al. *From RAG to memory: Non-parametric continual learning for large language models*. ICML 2025. https://proceedings.mlr.press/v267/gutierrez25a.html

[16] Xu W, Liang Z, Mei K, et al. *A-Mem: Agentic memory for LLM agents*. NeurIPS 2025. https://neurips.cc/virtual/2025/loc/san-diego/poster/119020

[17] *Harness engineering, part 4: What the agent forgot*. 2026. https://argano.com/insights/articles/what-the-agent-forgot.html

[18] *Effective context management for LLM agents via hybrid chat history optimization*. IEEE, 2026. https://ieeexplore.ieee.org/document/11717333

[19] CLEO. *LLM memory systems research (session distillation patterns & compression ratios)*. 2025. https://github.com/kryptobaseddev/cleo

[20] Ebbinghaus H. *Über das Gedächtnis*. 1885; McGaugh J L. *The amygdala modulates the consolidation of memories of emotionally arousing experiences*. Annual Review of Neuroscience, 2004.

[21] Liu N F, et al. *Lost in the middle: How language models use long contexts*. TACL, 2024.

[22] Monsell S. *Task switching*. Trends in Cognitive Sciences, 2003, 7(3): 134–140.

[23] Tulving E, Thomson D M. *Encoding specificity and retrieval processes in episodic memory*. Psychological Review, 1973, 80(5): 352–373.

[24] Godden D R, Baddeley A D. *Context-dependent memory in two natural environments*. British Journal of Psychology, 1975, 66: 325–331.

[25] Collins A M, Loftus E F. *A spreading-activation theory of semantic processing*. Psychological Review, 1975, 82(6): 407–428.

[26] OpenTelemetry. *Generative AI semantic conventions (`gen_ai.*`)*. https://opentelemetry.io/docs/specs/semconv/gen-ai/

[27] Langfuse. *LLM engineering platform: traces, sessions, retrieval spans*. https://langfuse.com/docs

[28] Open Policy Agent & policy visualization UIs (*policy-as-code* governance). https://www.openpolicyagent.org/; https://hoop.dev/blog/opa-ui

[29] Traag V A, Waltman L, van Eck N J. *From Louvain to Leiden: guaranteeing well-connected communities*. Scientific Reports, 2019, 9: 5233.

[30] Edge D, et al. *From local to global: A graph RAG approach to query-focused summarization*. arXiv:2404.16130, 2024.

[31] Sarthi P, et al. *RAPTOR: Recursive abstractive processing for tree-organized retrieval*. ICLR 2024.
