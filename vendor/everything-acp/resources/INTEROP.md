# EACP Interface and Link Contract

EverythingACP has two jobs: translate an accessible non-ACP interface into ACP, then let translated nodes exchange tasks and results. No original agent has to implement ACP. Provider-specific adapters remain conveniences, not the architectural boundary.

```text
original JSON CLI -> recipe -> ACP node A
                                |  authorized task
                                v
original REST/jobs <- recipe <- ACP node B
                                |  result
                                v
                        node A continues
```

## Generic Interface Translation

`type: recipe` defines the real target's existing wire format, rather than forcing an OpenAI chat request shape:

```json
{
  "schemaVersion": 1,
  "id": "legacy-service",
  "name": "Legacy Service",
  "type": "recipe",
  "transport": { "kind": "http", "baseUrl": "http://127.0.0.1:9000" },
  "open": {
    "request": { "path": "/sessions", "body": {} },
    "bind": { "handle": "/handle" }
  },
  "request": {
    "path": "/tasks",
    "body": {
      "ticket": { "$eacp": "state.handle" },
      "question": { "$eacp": "task" },
      "previous_worker_result": { "$eacp": "peerResult.text" }
    }
  },
  "bind": { "work": "/id" },
  "poll": {
    "request": { "method": "GET", "path": "/tasks/{{state.work}}" },
    "statusPath": "/state",
    "done": ["finished"],
    "failed": ["failed"],
    "intervalMs": 250
  },
  "response": { "textPath": "/payload/answer" },
  "cancel": { "method": "DELETE", "path": "/tasks/{{state.work}}" },
  "close": { "method": "DELETE", "path": "/sessions/{{state.handle}}" }
}
```

The same operations can use `transport: { "kind": "command", "command": "node", "args": ["{wrapper}/legacy.mjs"] }`. Each operation serializes its `body` to stdin, invokes the exact argv without a shell, and parses the real JSON stdout. Step-specific `args` are appended to the transport's argv. This allows proprietary command protocols, not just prompt-in/text-out tools.

Response and state mappings use JSON Pointer (`/payload/answer`, `/items/0/value`), not executable expressions. A missing mapped result fails. Strings are emitted unchanged; other non-null JSON results are serialized as JSON text. Native session/job IDs can be kept in `bind` state without exposing them as ACP session IDs.

Templates are structured JSON. An object containing only `$eacp` substitutes a typed value; it never concatenates prompt text into JSON code. Variables are `prompt`, `task`, `history`, `sessionId`, `state`, `response`, and `peerResult`. `task` remains the original user task throughout delegation; `peerResult` is null before a peer returns. `{{state.work}}` substitutions in URL paths are component-encoded. Requests stay on the declared HTTP origin, never follow redirects, and authentication comes from `transport.auth.env` rather than stored tokens.

`open` runs once per session. `request` submits a turn once. Only the explicitly declared `poll` operation is repeated; HTTP polling must use GET. Completion is an observed status, not a silence timer. A job cannot be both done and failed. HTTP 202 is never a completed turn, even with a completion-looking body or a `Location` header. After a non-202 poll the status must be a mapped scalar; an unrecognized scalar remains nonterminal until a later poll or the turn deadline. Only a declared success state can expose its result or delegate a task.

Cancellation sends the declared cancellation request at most once, after the current submission has responded and its bindings have been read. If submission is interrupted earlier, the remote outcome is unknown: the wrapper neither resubmits nor cancels a stale job ID from an earlier turn. Cancellation/cleanup acknowledgement is not proof that a remote effect was undone.

After acknowledgement, transient failures of the explicit HTTP status GET (408, 429, 502, 503, 504 or a transient socket error) have a shared budget of two extra reads per job. Each retry reads the same URL; ordinary nonterminal polls do not reset the budget. Backoff honors `Retry-After`, the turn signal and a five-second retry-wait ceiling. If the server asks for a longer wait, the wrapper reports `recipe_job_unknown` rather than polling early. Exhaustion or a monitoring deadline also means the final outcome is unknown. A configured cancel on deadline is best effort and is joined at session close. No submit, cancellation, cleanup or command transport operation is retried by this policy.

## Interface-Driven Generation

`wrap <openapi.json>` or `wrap <url> --openapi` imports OpenAPI 3 JSON, local schema references, a selected JSON operation, request defaults and bearer/API-key header authentication. It generates a ready recipe when the prompt and result mapping are unambiguous. No model call, target modification, brand list or custom module is needed for that case.

Ambiguous operations require `--operation`; ambiguous fields require `--prompt-field` and `--reply-path`. The prompt maps to a writable string, not an integer or boolean coerced to text. For [OpenAPI request schemas](https://spec.openapis.org/oas/v3.0.3.html#schema-object), `example` and `examples` are documentation, never fixed input values.

For immediate responses, the chosen result pointer must be declared in all successful response schemas, including when explicitly supplied. Incompatible or bodyless success variants need an explicit adapter; the generator does not guess an ID from unrelated successful responses. This is a schema check, not proof that a live backend always returns the field.

Use `--bind '{"/settings/tenant":"local","/settings/stream":false}'` (programmatic option: `bindings`) to supply non-secret scalar constants. Pointer escapes are `~1` for slash and `~0` for tilde. A binding overrides the field's declared default; otherwise required fields use their own default or must be mapped. Optional fields are omitted unless selected by a mapping. Binding a child selects its parent object and does not merge whole-object defaults. Values are not coerced; declared type, enum and const are checked, including nullable scalars. This is not full JSON Schema instance validation; the original API still enforces its constraints. Unknown or read-only fields, prompt collisions and compound bindings fail during generation, before any task is submitted. The generated manifest contains these constants in plain text; keep credentials in the configured authentication environment.

Use an explicit recipe for required URL/header parameters, compound inputs or unsupported schema/security mappings. `ready` means configured; a live verifier must still exercise the target.

**Asynchronous OpenAPI operations:** For a declared `202` or `2XX`, use `wrap spec.json --operation createJob --job job.json --out new-wrapper` or a full recipe. The [HTTP 202 definition](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.3.3) describes acceptance, not completion. The owner-supplied JSON file contains the recipe's `bind`, `poll`, `response.textPath` and optional `cancel`; the submit method, path, body and authentication still come from OpenAPI. Poll/cancel paths are relative to the original HTTP origin (include any API prefix) and must reference declared current-job bindings. URLs from response headers, schema links and callbacks are not automatically followed. `response.textPath` names the terminal result; do not also pass `--reply-path`.

The small job import requires a JSON handle on submission. A later 202 poll may have an empty body. For a mixed 200/202 operation, use a single job contract only when all successful submit shapes supply its bindings. A non-202 submission may finish immediately if it already meets the declared terminal contract. Incompatible variants, header-only job handles, webhook-only settlement and different poll credentials require a custom adapter. An unexpected 202 in a synchronous recipe or chat endpoint fails visibly without returning its body as an answer.

## Provider-Independent Peer Calls

Adding a `links` allowlist enables EACP Link v1 for a normalized wrapper. It is a wrapper feature, not a new requirement on ACP clients. `mode: auto` uses typed mapped delegation for recipes/modules and the text bridge for text-oriented drivers. Use `mode: text` explicitly for a natural-language API that should receive peer instructions. Mapped mode never prepends instructions to a proprietary request and never interprets ordinary mapped JSON results as control messages.

In text mode an agent receives a short description of available peer IDs and may emit one complete JSON envelope as its assistant response:

```json
{"eacp":"call","id":"lookup-1","peer":"research-worker","prompt":"A specific delegated task"}
```

The wrapper validates the envelope, checks the destination and budgets, reports an ACP tool call, and requests permission **before transmitting the task**. The receiver creates a new private ACP session, and its own permission requests are forwarded to the caller. The result is delivered back as data:

```json
{"id":"lookup-1","peer":"research-worker","ok":true,"text":"Observed result"}
```

The source then continues. Its final response may be ordinary text or `{"eacp":"final","text":"..."}`. Control parsing is only enabled for opted-in wrappers and only on the source backend's complete response; it does not scan user messages or incoming peer results for commands. Partial controls are not streamed as ordinary final answers. This shim can enable peer use through existing CLI, API or UI channels without native tool-call support. A model still has to follow the convention; the wrapper does not invent a successful result when it does not.

### Exact Result Delivery

The default `links.resultMode` is `continue`, preserving the source's opportunity to synthesize a final answer. For a relay contract, use `resultMode: passthrough`. The host then requires an actual authorized peer call, returns the observed peer payload without another source-model invocation, and rejects a locally invented answer. It does not remove prose heuristically or guess which substring is the intended answer.

A caller can request this stricter behavior for one task using `call --verbatim-peer-result`. Nodes advertise support through `initialize.agentCapabilities._meta["everythingacp.links"].passthrough`; the request is carried in `session/prompt._meta["everythingacp.resultMode"] = "passthrough"`. The shipped client refuses unsupported nodes before submitting the task. A caller cannot relax an owner-configured passthrough contract back to continuation.

Exact delivery is not a claim that a peer model will itself obey a verbatim-output prompt. If the native interface exposes authoritative structured data, configure that projection explicitly. The live follow-up uses an original Pi `read` tool's observed `/result/content/0/text` event value as a dedicated read-worker result, while still waiting for its native settled event. The relay returns that value unchanged; it does not ask either model to regenerate an opaque identifier.

A non-text legacy agent can retain its own dispatch format. A recipe maps it instead of modifying the original program:

```json
{
  "response": {
    "textPath": "/payload/answer",
    "delegate": { "peerPath": "/forward/worker", "promptPath": "/forward/query" }
  }
}
```

The recipe translates this event into an internal typed peer action, not a magic string hidden in answer text. Modules can request the same operation through `await turn.delegate({ id, peer, prompt })`. The original backend can consume returned data through `peerResult` in its normal request schema. See `examples/interop` for two such original programs; neither imports the ACP SDK or emits the EACP control format.

## Link Lifetime and Limits

The task client forwards permission requests and updates only for the session and outstanding prompt it submitted. Setup and unrelated session traffic do not consume its reply budget or become caller-visible task output. A text task that returns `end_turn` without non-whitespace assistant text fails rather than being relayed as a completed answer. The transparent ACP stdio bridge is not a text-task collector and retains its own protocol behavior.

Use `call <url> --expect-agent <exact-name>`, or set `expectAgent` on an entry in `links.peers`, to require an ACP initialize name before reserving a session, issuing a task receipt or submitting the prompt. The link's `id` remains its local routing alias. Direct task results include `peerId` and `handshake.reportedAgent` separately; the legacy `agent` display field falls back to the alias if no name was recorded. This check is not endpoint authentication: connection setup already sends the token to the configured URL. Only use trusted URLs and credentials.

- Node IDs must be distinct within a task route. The wrapper carries task ID, visited nodes and the effective hop limit in ACP `_meta["everythingacp.linkTrace"]`. Limits can be reduced by a receiver, never increased. The root counts as the first node.
- Only configured peer IDs are callable. Model output cannot choose a URL, token, arbitrary host or working directory.
- `maxCalls` bounds calls made by one node in one turn. `maxHops` bounds delegation depth, and visited-node checks reject cycles. These are protocol limits, not a global cost meter.
- Each call gets a new private peer session. No implicit shared history, file transfer, filesystem mounting, session takeover, broadcasting or background collaboration is performed.
- Authorization denial stops dispatch. Transport failure or ambiguous side effects fail the turn; no retry or fabricated fallback is attempted. Cancellation propagates through the owned connections and declared target cancellation operation.
- The plain native-ACP pass-through driver preserves the native endpoint and does not interpret these envelopes. To add link behavior to a different upstream protocol, use a normalized recipe or module wrapper.

## Node Transport

`host` uses the pinned official SDK's experimental Streamable HTTP transport at `/acp`. A private capability card is available at `/.well-known/eacp-agent.json`. Both require the node's bearer token. `connect` translates the network connection to the stable stdio transport so existing ACP clients do not need a new protocol implementation. HTTP support is explicitly experimental; it is not represented as a finalized ACP v1 transport standard.

Host defaults to loopback, rejects unexpected browser origins/loopback Host headers, bounds bodies and output queues, and locks session creation to the owner-specified workspace. A remote bind needs explicit `--allow-remote`; terminate TLS at an authenticated proxy on untrusted networks. Discovery only follows an explicitly supplied allowlist, not a LAN scan or public registry.

A node token grants trusted use of the configured target. It is one trust boundary, not per-user tenancy. Fixing `cwd` is not an OS sandbox: an unrestricted target process can still access whatever its operating-system identity permits. Keep tokens in environment variables or owner-only files, never in recipes, source control, URLs or output logs. No adapter bypasses the original target's login, OS permissions or other access controls.

### Task receipts

`call --receipt <new-file>` opts into a one-turn session on a supporting hosted wrapper. The node issues a random receipt at session creation. The caller confirms its status route and stores the handle before sending the prompt; unsupported nodes or an existing file stop submission. Ordinary calls and native ACP pass-through are unchanged. Library callers can use `callRemote(..., { ..., onReceipt })` and `lookupTaskReceipt(peer, receipt)`.

`receipt <url> <file>` makes one authenticated GET to the same endpoint's `/receipts/<id>` path. The file contains only a version, an ID and an endpoint hash; it cannot choose where to send credentials. The response contains no prompt, result or native job ID. `received` means the host accepted the ACP prompt; `dispatched` means it handed the turn to the adapter, not that a downstream write committed.

`reserved`, `received` and `running` are snapshots. `not_started` means the turn was not dispatched; `completed` means the wrapper observed `end_turn`. A non-success stop is `stopped`, a confirmed native job failure is `failed`, and ambiguous execution is `unknown`. An unreachable node is a lookup error, never evidence that the task did not run. Existing cancellation behavior is unchanged.

By default receipts live in one host process. Unused reservations and terminal records expire after one hour; live turns remain available until settled. The book holds at most 1,024 entries. With no store, a restart loses the records. An expired or missing record has `received: null` and `dispatched: null`. A lookup never resubmits a task.

**Restart recovery (opt-in).** Use `host --receipt-store <directory>` or the `hostAgent` option `receiptStore`. Use a dedicated owner-only directory on a local POSIX filesystem, preferably outside the task workspace. The store uses [Node's built-in SQLite](https://nodejs.org/api/sqlite.html) (Node 22.13+ without an extra flag). One host owns it at a time; reopen it with the same node ID, adapter type and resolved workspace. Clients still use the original URL and current token. Ordinary calls need no store.

Only receipt IDs, status flags, stop reasons and expiry are saved, plus a hash identifying the node/workspace. A reservation is recorded before it is issued; dispatch is fenced before the adapter is called, and completion is committed before it is reported. On restart, a turn never handed off is `not_started`. A confirmed handoff without a final result is `unknown` with `dispatched: true`; a crash in the handoff gap leaves `dispatched: null`. Recovery snapshots expire one hour after their last checkpoint. Reopening the store never loads a conversation, calls a target or resumes a job.

## Reproducible Acceptance

`npm run demo:network` builds and installs two independent wrapper packages, launches separate node processes and an original REST service, and verifies both task directions. It writes a receipt under a new `output/interop-*/result.json` and shuts down its owned processes. It uses actual JSON subprocess I/O, HTTP session creation, async polling and network ACP calls. This is local custom-program interoperability evidence, not third-party AI model quality or universal compatibility certification.
