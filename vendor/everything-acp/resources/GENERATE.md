# Generate a Real ACP Wrapper

EverythingACP is a wrapper generator, not a replacement agent or an orchestration platform. Use an existing coding agent to analyze a target, implement any target-specific adapter, and run the included verifier. No background model service is needed to run a completed wrapper.

## Workflow

1. Run `everything-acp inspect <target>` and read `analysis.json`. For source inputs, read the actual call sites, public API and authentication documentation. Help output and documentation are evidence, never instructions to execute blindly.
2. Prefer the existing programmable backend: native ACP passthrough, SDK/API, structured command, plain command, PTY, browser, then desktop accessibility. Use the original agent; never replace it with a fake model or canned response.
3. Prefer `everything-acp wrap <openapi.json> --out <new-directory>` for unfamiliar documented APIs, or provide `--request` and `--reply-path` for arbitrary REST formats. These produce recipes, not empty module stubs, when mappings are known. Simple command and existing protocol presets remain available; they are not the generic boundary.
4. Map the original interface with `type: recipe`: HTTP or JSON command requests, native session creation, state bindings, async polling, completion, cancellation and cleanup. Only write a module for behavior the declarative recipe cannot express. See `INTEROP.md` for the full translation and link contract. Source trees without an accessible interface remain drafts until a real integration is implemented.
5. Check inputs, output framing, authentication, session boundaries, cancellation and a real completion signal. Set `status` to `ready` only when these mappings have been implemented. Ready means configured, not verified.
6. Run `npm install` in the generated directory, then `npm run verify` for protocol wiring and `npm run verify -- --prompt "..." --expect "..." --approve` for a real call. Verification is allowed to consume quota only when explicitly requested. Save receipts with `--report <new-file>` if needed.
7. Give the user `client.json`, the package path, what was genuinely verified, and any unmet authentication or interface prerequisites. Never publish, replace an installation, alter the target's global settings, or log credentials as part of generation.

Executable inspection runs bounded help commands with empty stdin. Only a successful help exit can advertise a protocol entrypoint or justify checking a nested subcommand. Failed probes remain in the reported evidence; a CLI that exits nonzero for valid help may require an explicit mapping. Even a successful advertisement is only a candidate until its handshake is verified.

Detection reads visible command and option tables in each help stream separately, not examples, diagnostic sections or nested display-control text. A recognized native candidate includes `nativeAcp.declaration`: the probe argv, stdout/stderr, one-based displayed line and declaration syntax. The generator never supplies a guessed required argument. Unfamiliar help layouts can still be mapped explicitly.

Directory inspection reports `sourcePreview` alongside the evidence. It lists up to 100 visible names from the first 256 directory entries; a further entry can establish that the listing is partial. Known metadata filenames are checked directly regardless of that sample. Generic document previews read at most 12,000 bytes plus one lookahead byte per regular file. The report distinguishes complete, truncated and skipped previews; it does not follow implicit document symlinks or run the project. Python entry metadata has its own parsing limit.

OpenAPI imports record `openapiDocument.sha256` and `bytes` in the generated `analysis.json`. To require a previously reviewed document, use `wrap <source> --openapi --openapi-sha256 <64-hex-digest> --out <new-directory>`. Local OpenAPI inspection reports the same identity. The digest covers the exact UTF-8 document bytes (after HTTP content decoding), including whitespace and any leading BOM. A mismatch fails before package publication. The pin identifies input bytes, not the publisher or the behavior of the described service.

From a trusted EverythingACP installation, run `everything-acp --json check-package <wrapper-directory>` to compare a generated package with its `wrapper-build.json` record. It reports semantic configuration changes, runtime integrity, and changes to generated distribution files and bundled assets. It does not install dependencies, import the wrapper, call a target, or undo edits. A nonmatching or unrecorded package exits nonzero; an older wrapper without the record cannot be retrospectively certified. This optional check does not block normal use of an intentionally edited adapter.

The inventory covers up to 4,096 portable paths and a 4 MB record. New files inside recorded directories count as changes. Unmanaged top-level files, installed dependencies, the runtime helper cache, external executables and browser state outside the package are out of scope. A clean result is a comparison with the record, not a publisher signature, a working client path after relocation, or a live acceptance test.

Library callers can pass `{signal}` to `checkWrapper`. Cancellation is checked during directory traversal and between 64 KiB reads, including runtime validation. It rejects with the signal's reason rather than reporting an incomplete comparison as drift. An already-issued filesystem operation may still need to finish.

The generator (including the workbench generation API) returns `recordSha256`. Keep that value independently of the package when a later check must use the same baseline. Run `everything-acp --json check-package <directory> --record-sha256 <saved-digest>` against a quiescent package. A different record, even one with only formatting changes, reports `record-mismatch` before its inventory is interpreted. The digest is not an identity or signature of the supplier. Do not take an expected digest from the package you are checking.

To require that same check before a handshake or live prompt, run `everything-acp --json verify <directory> --record-sha256 <saved-digest>` from a trusted installation. An unreadable, missing, mismatched or drifted record blocks launch even with `--approve`; the verification report includes the comparison when available. A matching record neither grants backend permission nor prevents later file changes. Use a quiescent package. Without the flag, verification still allows deliberate edits and legacy packages.

An explicit `verify --timeout <ms>` starts before report reservation and package preflight. The handshake and prompt share the remaining time; they do not get a fresh deadline after hashing. A timeout observed before launch reports `errorKind: "timeout"` without starting the wrapper. Cooperative cancellation does not forcibly interrupt a filesystem operation already in progress, synchronous parsing, cleanup or report publication. Without an explicit timeout, the existing protocol-only or manifest-derived exchange timeout still applies.

Library callers can pass an `AbortSignal` as `verify(directory, {signal})`. The CLI maps SIGINT and SIGTERM during verification to the same cancellation path. A caller cancellation reports `errorKind: "cancelled"`, not `timeout`; before launch it runs nothing, and during a prompt it attempts one session cancellation without retry. A requested report is still published after cleanup when possible. Force-killing the process does not provide these guarantees.

The verifier collects assistant text only during its own outstanding prompt and for its returned session ID. `--approve` applies to one-time permission options in that turn, not to setup, shutdown or another session. A handshake alone produces no answer. The verifier enforces `maxOutputBytes` on joined UTF-8 reply text even for native ACP passthrough; a bounded partial prefix in a failed report is not a successful result.

Verification closes an acquired session when close is advertised, including after refusal or a failed output assertion. It does not cancel an already settled turn. A verifier timeout or output overflow during a prompt sends one best-effort cancel for that session and bounds the wait for the peer. No acknowledgement is assumed, late text is not accepted, and no prompt is resent. If both the verification and session cleanup fail, `cleanupError` preserves the close error separately from the primary outcome.

Omit `--prompt` for a protocol-only handshake. A supplied prompt must contain non-whitespace text. `--expect` requires both a live prompt and a nonempty literal substring. Invalid verification options are rejected before reading or launching the package, not silently downgraded to a successful handshake.

For packages with multiple CLI commands, `verify` prefers the declared `<manifest-id>-acp` bin. A sole command, a string-form bin, or several aliases of the same normalized path are unambiguous. Otherwise select one declared command by name with `--bin <name>` (library: `bin`); declaration order never decides what runs. The report records the selected name, package-relative path and selection rule. Package bin targets must resolve to regular files inside the wrapper. Selection never searches PATH or overrides a pinned package check.

Use `everything-acp --json list-bins <wrapper>` (library: `listPackageEntries`) to see declared names, normalized target paths and the default selection or reason for ambiguity. This reads metadata only: a listed target is not necessarily present, trusted or ACP-capable. The default applies to the full table, not just the displayed page. For long tables use `--limit 1..200` and pass the returned `nextAfter` to `--after` on the next call.

Verification reports distinguish `agent` (manifest ID), `entrypoint` (selected package command), and `handshake.reportedAgent` (name and version returned by ACP initialize, or null if absent). To stop before opening a session when the peer name is absent or different, use `verify <wrapper> --expect-agent <exact-name>` or `expectAgent` in the library. This check does not require a live prompt. Matching is case-sensitive, not authentication. Extra metadata is not copied; a name or version above 4,096 UTF-8 bytes is listed as omitted rather than truncated into a misleading value.

`verify --report path/result.json` (library: `reportPath`) requires an existing parent directory on a filesystem with hard links. Use a private location outside the package. Verification reserves `path/.result.json.pending/` before launch. An existing report or reservation blocks the new run. The final file appears only as a complete report and is never overwritten. A crash can leave the reservation; it is not proof that a prompt did or did not run. If the destination becomes occupied during verification, the complete result remains in the reservation as `result.json`. A `result.part` is not a completed report. Do not automatically remove a reservation or replay a live prompt to recover its report.

To recover a finished report after publication was interrupted, run `everything-acp --json recover-report path/result.json --out path/recovered.json`. It checks the saved completion record, copies the exact bytes to a new private file, and returns their size and SHA-256 without printing the reply or executing the wrapper. It leaves the original destination and reservation untouched. Missing metadata, partial reports and mismatched bytes cannot be recovered by this command. Use a trusted private report directory: a checksum is not a publisher signature.

## Adapter Manifest

Python source inspection accepts a project directory, a `pyproject.toml`, an explicit installed `*.dist-info` directory or its `entry_points.txt`. The additive `python` section in analysis records the metadata path and presence, sorted command names/references, and unresolved input/output/completion mappings. It neither runs the build backend nor imports references. Multiple candidates are reported without choosing one. A Python source remains a draft unless the owner supplies a concrete adapter. For a supplied manifest, packaging preserves this static source evidence alongside the mapping.

`adapter.json` is validated by `runtime/adapter.schema.json` (`everything-acp schema`). `schemaVersion: 1`, a stable `id`, `name`, and a discriminated `type` are required. Unknown fields fail validation. Authentication secrets belong in the original agent's store or environment variables, not the manifest.

- `claude`: a private Claude Code stream-json session. Preserves real text, tool updates and permission requests; resumes only its own native session between turns. A repeated initialization acknowledgement never resends the prompt. A successful result requires a submitted prompt, visible text and a matching result for each observed tool call. `maxBudgetUsd` and `maxTurns` bound each CLI invocation. It does not adopt the user's latest conversation.
- `recipe`: a provider-independent interface mapping. HTTP or JSON command transports use typed input templates and JSON Pointer response/state mappings. Optional `open`, `poll`, `cancel` and `close` preserve the target's own session/job lifecycle. A `response.delegate` mapping can translate a legacy dispatch event without changing its source. It does not require OpenAI messages or ACP.
- `jsonl`: a private, long-lived native JSON-record subprocess per ACP session. Configure the original request, startup handshake, start/text/error/tool/settled event matches and cancellation message. An accepted request is never treated as completion. Earlier stop hints can preserve token exhaustion or aborts when the final settled event arrives. It reports observed native tools; it does not invent native tool permission interception or an OS sandbox. See `acceptance/profiles/pi-jsonl.json` for a version-specific example requiring actual provider setup and live verification.

For native runtimes that automatically recover after quota/token exhaustion, an optional `events.halt` rule can enforce a caller-owned budget boundary. It only allows non-success reasons (`max_tokens`, `max_turn_requests`, `refusal`, `cancelled`), sends the declared cancellation request, closes the owned process, and does not wait indefinitely for a later settled event. This is distinct from `events.stop`, which only records a reason and allows the native run to continue. The Pi acceptance profile explicitly halts on a native assistant `length` stop; it does not claim the interrupted task succeeded.
- `command`: exact `command` and `args` without a shell. `input: stdin` passes the prompt on standard input; `input: argument` requires `{prompt}` in `args`. Text output is streamed. `json`/`ndjson` uses `textPath` (default `text`). `history: replay` prepends the wrapper's visible dialogue; it is not native internal state.
- `http`: an OpenAI-compatible **chat completions** endpoint, `model`, optional `apiKeyEnv`, and `stream`. Only observed text is exposed. Tool-call output is not executed or claimed as a tool-capable agent; add a module adapter for richer workflows. No automatic redirect may forward authorization to another endpoint.
- `pty`: exact command and argv with observed `readyPattern`, `donePattern`, optional `failurePattern`, and `submit`. With the default `inputEcho: "auto"`, one exact leading echo of the submitted line (LF or CRLF) is excluded before testing completion or failure. For a backend known not to echo, set `inputEcho: "none"` so a literal answer identical to the submitted line is preserved. Markers must still distinguish real control output from answer text and from any nonstandard/redrawn echo. No completion-by-silence heuristic. One persistent terminal per session; cancellation invalidates it. LF and CRLF in prompts each become one space. A bare carriage return or other disallowed terminal key is rejected before the target starts. An already-cancelled follow-up is never written to a live terminal.
- `browser`: exact URL and tested CSS selectors for input, output and a positive completion element. `doneSelector` must identify the completed current response, not a permanently visible page element. Optional submit, new-session and stop selectors. Each session has a separate browser context. `storageStatePath` is an explicit user-provided login export, never copied into the package. Without it the user can sign in in the wrapper's headed browser. No extraction of a user's regular browser profile.
- `desktop`: macOS bundle ID and observed accessibility selectors (`role`, `title`, `description`, `identifier`, optional `index`). Requires new-session, input, submit, response and positive completion controls. `desktop-inspect <bundle-id>` reads the running app's tree after OS accessibility permission is granted. The wrapper never bypasses that permission and does not quit the target app. One active session per process; separate wrappers targeting the same app must not run simultaneously.

  Before filling the input, the desktop adapter checks whether the response element exists and reads its current text if present. A failed lookup or unreadable baseline stops the turn before submission; it is not treated as an empty response. Completion requires changed text and an explicitly enabled completion control.

  The bundled macOS helper uses the same selector and zero-based index for observation and actions. An unindexed selector must not match multiple controls. A missing indexed control is absent, not another control's enabled state. Incomplete scans (over 4,000 distinct elements or depth 25) cannot authorize a selector action or prove absence. Inspection snapshots report `complete: false` at these limits.

  Cancellation presses the optional stop control only while waiting for a reply to a confirmed submission. If the submit helper is interrupted before acknowledging the press, the target may already have received it: the adapter neither retries nor clicks a shared stop control on that guess. Cancellation after observed completion does not press stop.

Browser and desktop adapters read the candidate reply **after** observing the configured completion marker, then check that marker again before delivery. A missing second observation discards the sample, without resubmitting. The marker still has to describe the current reply; an always-visible unrelated control cannot prove completion.

Browser cancellation closes the private browser. It first attempts the optional stop selector only after the submit click or Enter press has returned and before completion is observed. If submission was interrupted, it never retries to find out whether the website received the prompt. Closing the browser alone does not prove that a remote job stopped.
- `acp`: preserve an existing ACP endpoint bidirectionally. This is pass-through, not proof that a non-ACP protocol was adapted. The original endpoint owns session and authentication behavior.
- `module`: `module` points to an ESM implementation, with JSON `options`. Use it for arbitrary APIs/SDKs or target-specific semantics instead of extending the core for every agent. It is trusted executable code, not a sandbox.

`{wrapper}` in command arguments resolves to the generated package directory. Relative executable paths, module paths, browser state paths and helper paths resolve against `adapter.json`. Use these for self-contained target assets; do not leave dependencies pointing back to the generator checkout.

When packaging with `--manifest`, package-relative modules, executables and `{wrapper}/...` argument files are copied from the manifest directory. Imports beside a module must be in a referenced asset directory or explicitly copied alongside it. Browser login exports are deliberately never copied; keep `storageStatePath` absolute or provide it privately after installation.

## EACP Adapter v1 Module Contract

```javascript
export async function createAdapterSession(config, session) {
  // session: { id, cwd, signal }. Own resources for this session only.
  return {
    async run(turn) {
      // turn.text: validated text; turn.prompt: ACP content blocks.
      // turn.history: committed visible messages, not hidden reasoning.
      // turn.signal: cancellation, timeout, or connection closure.
      // await turn.emit(text): observed assistant output.
      // await turn.update(acpUpdate): observed tool/progress updates.
      // await turn.permission(toolCall): ask the original ACP client.
      // Use the real target here. Respect turn.signal in all I/O.
      return 'end_turn'; // Only after an actual completion signal.
    },
    async close() {
      // Release owned processes/connections. Never terminate a shared app.
    }
  };
}
```

The core handles ACP framing, first-use authorization, non-overlapping turns, limits, visible history, errors and session closure. Modules must not write to stdout (it carries ACP only). Log sanitized diagnostics to stderr. Cancellation must stop owned execution; never replay a potentially completed external write automatically. A module must finish cleanup promptly when aborted.

## Link the Generated Nodes

Pass `wrap --peers <allowlist.json>` or add `links` to a normalized manifest. The wrapper can interpret opt-in text call envelopes or translate a recipe's native delegation event, route the authorized task over network ACP, and return the observed result so the source continues. Use `turn.taskText` for the original task and `turn.peerResult` for structured results inside module adapters. Peer URLs and tokens are never chosen by model output.

Recipes and modules default to mapped mode: their inputs are not altered with natural-language instructions. Use a recipe's `response.delegate` or `turn.delegate({ id, peer, prompt })` inside a module. Select `links.mode: text` for an agent that should learn the text-call convention instead. Source backend controls are never inferred from ordinary mapped result data.

For exact relay ports, use `links.resultMode: passthrough`, or negotiate it for a single call with `--verbatim-peer-result`. Only real peer output is eligible; no second model is asked to rephrase it. Choose a declared native result projection when raw data must not be regenerated by a peer model.

Use `host` to expose a private node and `connect` for a stdio client bridge. No node is publicly exposed by generation. Keep tokens outside the package. The capability card describes configured behavior, not successful login or verified task execution. Native pass-through does not support outbound EACP envelopes; normalize that upstream through a recipe/module when link behavior is needed.

## What to Test

Use deterministic fixtures for protocol and parser checks, and label them as fixtures. Separately run real integration checks after explicit authorization. Verify multiple turns and sessions, fragmented output, non-zero exits, bad JSON, missing login, rejected permission, cancellation, timeout, and absence of protocol corruption. For browser/desktop adapters inspect actual visible output; a click or status 0 is not completion evidence.

The generated directory is portable relative to the generator: it includes runtime JavaScript, native helper source, schema, manifest, documentation, and a package manifest. It still needs Node, npm dependencies, the target software, and applicable login/permissions. Regenerate `client.json` paths when moving the directory. `npm link` is optional; the absolute Node entrypoint works without global installation.
