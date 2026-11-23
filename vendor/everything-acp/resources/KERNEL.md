# Kernel Grammar and Reproducibility

The EACP v1 kernel is a declarative JSON adapter compiler, renderer and lifecycle mapper. ACP encoding uses the pinned official SDK. This is not an independent ACP implementation, a general programming language, or a guarantee that an arbitrary model will perform a task correctly.

## Compile Before Execution

```sh
everything-acp compile adapter.json --json
everything-acp kernel --json
```

`compile` is offline: no target, model, shell, login or network request is started. It validates the full manifest and returns a grammar version and SHA-256 configuration fingerprint. `schema` is the structural JSON Schema; semantic constraints and template checks are enforced by `compile` / `parseManifest` as well. A compiled `ready` manifest is configured, not live-certified.

The effective configuration includes defaults, with object keys recursively sorted by JavaScript string comparison. Arrays retain their declared order. Reordered object keys and omitted-versus-explicit defaults therefore compile identically. Object insertion order must not be used as a backend protocol signal; array order must be used instead. Changing a literal, a limit, a mapping or an array position changes the fingerprint. Environment values and package-relative path resolution are deliberately not part of this portable configuration fingerprint; a reproduction receipt must identify the actual runtime, target, workspace and environment separately.

Only finite JSON data is accepted: no undefined, functions, BigInt, getters, symbol keys, class instances, sparse arrays or cycles. Integer numbers must be within JavaScript's safe integer range; larger integer identifiers/values must be strings. Fractional numbers use IEEE 754 doubles, not arbitrary-precision decimal arithmetic. Limits are 64 levels, 100,000 values and a 4,000,000-byte traversal budget (UTF-8 strings/keys plus structural accounting). Shared non-cyclic values are copied as ordinary JSON. Invalid manifests fail before any original software is called.

## Grammar v1

- Recipe bindings, response fields, polling fields and native JSONL event mappings use RFC 6901 JSON Pointer. `""` selects the entire value, `/` selects an empty key, `~0` decodes to `~`, and `~1` to `/`. Other `~` escapes are rejected, not silently treated as literals. Only own properties are traversed. Missing data stays missing; no guessed fallback is inserted.
- Legacy `command.textPath` retains its separate dot-separated field syntax, such as `message.text` or `items.0.text`. It is not a JSON Pointer. Empty segments and prototype traversal are rejected.
- A JSON object with exactly one key, `{"$eacp":"root.path"}`, substitutes a typed value. The roots are `prompt`, `task`, `history`, `sessionId`, `state`, `response`, `peerResult`, and `requestId`. Further segments are identifiers or zero-based decimal array indices, with no leading zeros. Arbitrary JSON keys can still be selected with response JSON Pointers.
- A `$eacp` object with sibling keys is literal data, not a substitution. Strings in JSON bodies are always literal, including strings containing `{{...}}`. User input is data, never parsed again as template syntax.
- Recipe paths and argv support `{{root.path}}` scalar interpolation. Malformed reserved braces and invalid variables fail compilation. URL values are component-encoded; argv is passed without a shell. This version has no brace-escape syntax in these fields; use structured bodies for literal brace-containing data.
- `__proto__`, `prototype` and `constructor` cannot be template keys or traversal segments. A valid variable whose data is unavailable fails at execution, rather than silently yielding undefined. Traversal through null yields null, preserving an absent optional `peerResult`.

Rules are ordered arrays. Explicit error/halt rules take priority over normal result and done mappings. An accepted request or ACK is not completion. Native tool starts and ends must be configured together and correlate; ambiguous or incomplete native lifecycles fail rather than claim success. No output normalization, trimming, guessed tool result, automatic submission retry or success-on-silence is part of the conversion contract.

Generic recipe, JSON/NDJSON command and native JSONL decoding enforce the same finite/safe-integer and depth/node rules. Their output bytes remain bounded by `maxOutputBytes`; the traversal budget scales up for explicitly larger responses. Invalid values fail before mapping instead of rounding large integers or serializing Infinity as null. Native JSONL requires valid UTF-8 and LF/CRLF record framing; malformed bytes and an unterminated final record fail, never become replacement characters or guessed events.

For native JSONL, the byte limit counts each record without its LF or CRLF delimiter, regardless of how stdout fragments the bytes. A malformed later record does not invalidate an earlier fully framed record.

For ACP response text, the limit counts UTF-8 bytes of the joined text, not JSON framing or the sum of independently encoded fragments. A Unicode character split across adapter notifications counts once. Local turns, link envelopes and remote result collection apply the same rule; a limit error is not a successful partial answer.

File-based manifest compilation, generation and execution require valid UTF-8 JSON in a regular file (a leading UTF-8 BOM is accepted). The serialized limit is 32,000,000 bytes before parsing; the grammar limits still apply to the parsed value. An explicitly supplied manifest symlink is read from its resolved file, but wrapper-relative arguments continue to use the directory of the supplied path. Pinned package inspection separately requires the recorded package files themselves to match.

The PTY adapter also enforces `maxOutputBytes` on terminal input to the adapter, before stripping display controls, echoes or line endings. The startup phase and each submission have separate budgets. POSIX uses the actual terminal bytes; when node-pty supplies decoded text on Windows, the adapter charges its UTF-8 size. Excess input stops the owned terminal, even if little of it would have become visible reply text.

PTY marker matching and plain command output use a line-oriented projection, not screen emulation. CSI, OSC (including titles and hyperlinks), and ST-terminated control strings can span reads; their payloads are never searched or emitted as reply text. PTY CRLF becomes one newline even across reads; commands keep their original line endings. An unterminated control at EOF or unsupported nested escape in a control string is an error, not a guessed completion. Display controls alone do not constitute a command answer. Cursor movement and redraws are not interpreted as screen edits.

Streaming HTTP chat reads UTF-8 SSE events with LF, CRLF or CR line endings. Only a blank line dispatches an event. A disconnected stream with a partial `[DONE]` or finish-reason event cannot use that event as proof of completion.

HTTP chat JSON (including streamed events) follows the same numeric and structural limits as recipe JSON. Both HTTP adapters reject invalid UTF-8 rather than silently substituting replacement characters in answers or job handles. An empty HTTP 202 body is still permitted when polling a recipe job.

Command JSON, NDJSON, command recipes and Claude stream-json also reject invalid UTF-8 on stdout. Plain-text command output and diagnostic text retain their existing replacement-character behavior.

## Build Identity and Isolation

`npm run build` compiles into an owned staging directory, verifies its complete file inventory, then publishes an immutable `.builds/<artifactFingerprint>` directory. `dist` is an atomically switched symlink. Under normal Node ESM realpath resolution, an already running process and its later lazy imports stay on the old build; new processes see the new build. Do not run with Node's preserve-symlinks overrides. A failed or simultaneous build does not overwrite the published files. The first migration preserves the original generated `dist` as `.builds/legacy-*`, refusing unknown files.

`kernel-build.json` records hashes and executable bits, without timestamps or absolute paths. `kernelFingerprint` covers executable runtime files, native source, schema and frozen dependency metadata; `artifactFingerprint` additionally covers docs and type declarations. `kernel` verifies those published files, not just a version label. A generated macOS helper cache at `native/.cache` is excluded and is not certified by this inventory. Node, OS, native optional dependencies and the target software still need their own acceptance evidence. The build lock fails closed; after a crashed build inspect its PID before removing a stale lock.

Independent wrappers include the verified runtime, its identity and a dependency lock. Install with `npm ci --omit=dev` to retain the recorded dependency graph; `npm install` is not the frozen-install contract. Original targets, models, UI state, credentials and OS permissions are not bundled or made deterministic by this lock.

The bundled macOS desktop helper compiles in a private staging directory on the cache volume. A successful compile publishes its executable with a no-overwrite hard link. Concurrent wrappers can reuse the complete winner; compiler failure leaves no partial executable at the cache path and a later session can retry without restarting the host. This publication check is not code signing or attestation of an existing cache.

## Acceptance Boundary

The reproducibility gate compares conversion of fixed inputs and fixed original events in cold processes, including text bytes, stop/error categories, session separation, tool correlation, cancellation and peer delivery. Only protocol-generated session/request/correlation identifiers may be compared by an explicit bijection at their known fields. Never strip arbitrary UUID-looking text, rewrite model answers or ignore a wrong artifact.

Recorded original Pi events are replay evidence, not new live Pi/model executions. Synthetic drivers test lifecycle invariants, not vendor compatibility. A finite passing kernel matrix cannot certify all software, GUI selectors, physical cross-machine operation or model correctness. Previous real failures remain failures until their original contracts pass. Project status must remain incomplete while those boundaries are unresolved.

Run `npm run accept:kernel` for the declared gate: regression tests, three identical recorded builds, 20 cold processes per driver/replay mode and three independent network restarts. It saves raw events, exact behavioral transcripts, corpus hashes and a new receipt under `output/kernel-repro-*`. Success accepts only that matrix. Smaller `--runs` / `--network-runs` diagnostics cannot satisfy the gate.
