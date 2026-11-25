# Smart Routing, Multi-Agent Orchestration & Model Evaluation

English · [简体中文](zh-CN/intelligence.md)

Once an agent is published as an API, callers can either pin a specific model route or let the gateway select routes dynamically based on **latency, quality, cost, live quota windows, and local evaluation scores**—or coordinate multi-stage pipelines across helper agents.

---

## Routing Selectors at Call Time

Across OpenAI, Claude, Gemini, and native endpoints, the `model` field accepts intuitive routing suffixes:

| `model` Value | Behavior |
| --- | --- |
| `agent/coder` (or `@auto`) | **Automatic routing**: balances configured route priority, recent latency, cooldown state, and local evaluation scores |
| `agent/coder@fast` | **Latency-first**: prefers healthy routes with the lowest measured response time |
| `agent/coder@best` | **Quality-first**: prefers top-scoring routes and, when orchestration is enabled, runs planning and review stages |
| `agent/coder@eco` | **Cost-first**: prefers lower-cost routes or subscriptions with ample remaining quota |
| `agent/coder@<route-id>` | **Pinned route**: targets a declared or discovered model directly, bypassing orchestration and never substituting another model |

### Plan-Only Mode (`recommend`)

To inspect how the gateway plans to decompose a task and which routes it would pick—without executing any tools—set `recommend` in request metadata:

```json
{
  "model": "agent/coder@best",
  "input": "Refactor the order export endpoint and add concurrency regression tests",
  "metadata": {
    "oaa.orchestration_action": "recommend"
  }
}
```

You can also pass the `X-OAA-Orchestration: recommend` header or check **Recommend plan only** in `#workbench`. The gateway requests a planning turn (`toolsDisabled`) and returns structured JSON containing `agent`, `mode`, `stages`, and `executed: false`. This flag means OAA did not dispatch the plan's execution stages. For a generic ACP adapter, OAA exposes no caller tools and denies permission requests, but this does not certify the adapter's own actions as read-only. If a planning turn or its delegated child was started and its outcome is unconfirmed, reconcile it before resuming. A saved completed result can be reused.

---

## Universal Orchestration & Multi-Agent Pipelines

Orchestration works across built-in kernel agents as well as external engines such as Codex, Antigravity, and ACP presets:

1. **Single-agent model pool (`scope: "agent"`)**: Splits `plan`, `execute`, and `review` stages across the published agent's own discovered or configured model routes.
2. **Dedicated planner agent (`orchestration.planner`)**: Binds an authorized planner agent to handle `plan` and `review` turns while keeping `execute` on the primary external engine. Use a kernel planner when OAA must control the tool set directly.
3. **Multi-agent helper pipelines (`scope: "helpers"`)**: Chains authorized `helpers` agents across stages, passing context and file deliverables via structured `handoff` envelopes.

### Publication Example (Live Discovery + Orchestration)

```json
{
  "id": "agent/my-agent",
  "engine": "antigravity",
  "models": ["default"],
  "model_policy": { "mode": "discover" },
  "access": {
    "modes": ["managed"],
    "defaultMode": "managed",
    "approval": "ask",
    "trust": "private"
  },
  "orchestration": {
    "enabled": true,
    "scope": "agent"
  }
}
```

Existing publications can be updated in place from the agent detail sheet's **API Execution Policy** dialog (`POST /v1/agents/policy`), which creates a new immutable version with updated `approval` (`ask` / `auto`) or `orchestration` settings.

---

## Five-Dimension Local Evaluation & Quota Awareness

Instead of guessing model capability from marketing names, the gateway includes an opt-in local evaluator and quota-aware router:

- **Five scored dimensions**: Arithmetic reasoning, code tracing, instruction following, strict structured data, and `tool_calling`.
- **Bounded background budget**: Disabled by default. When enabled, runs at most once every 24 hours (capped at 48 sample calls/day per agent, always yielding to live user requests). Scores and latency enter routing weights once 4 valid samples are recorded, and expire automatically after 7 days or when agent configuration changes.
- **Operator feedback & public metadata**: Admins can record pass/fail feedback on real runs via `POST /v1/local/evaluations/feedback` at zero token cost, and map context-window or pricing fields from public HTTPS JSON catalogs.
- **Live quota avoidance**: When unambiguous upstream quota snapshots indicate an exhausted window (see [Usage & Quotas](usage-monitor.md)), automatic routing steers around the depleted route while leaving pinned `@<route-id>` calls untouched.

---

## Importing EverythingACP Wrappers

Open Agent API includes [EverythingACP 0.4.0](https://github.com/jiangxingfan1-coder/EverythingACP/tree/498e7ebba3d888d8897874aeaa5685f14ed3effd). It turns a non-ACP program or service into an ACP stdio agent; it does not replace its model, install the original software, or start a network listener. For example, with Git installed and a local gateway running:

```sh
oaa wrap git --type command --args '["hash-object","--stdin"]' --out ./git-wrapper
oaa connect git-hash --client-file ./git-wrapper/oaa-client.json
```

New managed descriptors also pin `record_sha256` from generation. Import and startup check the recorded runtime, distribution and packaged assets. Unrecorded 0.0.71 descriptors retain their original recipe-only check. Use `oaa acp check-package ./git-wrapper --record-sha256 DIGEST` for an offline integrity check, `oaa acp list-bins ./git-wrapper` to see launch commands, or `oaa acp --help` for the full CLI. Discovery only checks the descriptor and its pinned recipe and record; it does not scan every asset in every candidate folder.

Use `agent/git-hash` through the normal Responses API. The operator can instead discover the output folder under **Execution machines**: import alone leaves the wrapper disabled. The bundled descriptor pins the generated recipe and passes the task text without appending workspace instructions. Changing that recipe requires a new wrapper; the executable and its own dependencies remain under the operator's control. Permissions, cancellation and output use the existing ACP worker. Cancelling an already dispatched program does not prove that its earlier effects were rolled back.

Use `oaa wrap TARGET --manifest adapter.json --out NEW_DIRECTORY` for a declared command, JSONL stream or session/job recipe. An OpenAPI JSON file can be mapped with `--operation`, `--prompt-field` and `--reply-path`. Generation sends no task and never installs dependencies; discovery of a command may run its help probe, so use trusted local programs. Ambiguous mappings stay drafts. The generated `client.json` and package also work independently after installing their dependencies. Browser, PTY and desktop mappings use this standalone route and require their own platform prerequisites. The `client_file` in the CLI result identifies which descriptor to use.

| Local Management Endpoint | Purpose |
| --- | --- |
| `GET /v1/local/evaluations?agent=...` | Reads evaluation settings, support status, dimension scores, and recent errors |
| `POST /v1/local/evaluations/settings` | Updates `{agent, revision, settings: {enabled, intervalHours, maxCallsPerDay}}` |
| `POST /v1/local/evaluations/run` | Queues an evaluation pass within the configured daily call cap |
| `POST /v1/local/evaluations/feedback` | Records operator `{run_id, passed}` feedback on a completed run |
| `POST /v1/local/everything-acp/import` | Imports a local EverythingACP `client.json` descriptor (stored disabled until explicitly enabled and published) |
