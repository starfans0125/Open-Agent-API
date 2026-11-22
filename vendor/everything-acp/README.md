# EverythingACP conversion core

This is the project-owned EverythingACP 0.3.1 runtime, distributed with Open Agent API under the repository's [Apache License 2.0](../../LICENSE). The TypeScript sources implement the upstream converter; they are not a second OAA implementation of ACP. The upstream development checkout, local data, acceptance artifacts, target applications and credentials are not part of this distribution.

`scripts/build-everything-acp.mjs` compiles this source separately into `dist/everything-acp` and generates the upstream grammar and kernel integrity records. Only public npm dependencies are resolved by the application lockfile. Optional browser and PTY dependencies remain the responsibility of the standalone wrapper when those transports are selected.

The OAA-specific changes are the `manifestAt` entry (resolve relative assets from already verified manifest bytes) and `resources/oaa-stdio.mjs` (start the pinned recipe with the installed runtime). The upstream CLI, portable wrapper entry, and permission and cancellation semantics are retained. No networking service starts by importing or generating a wrapper.
