# EverythingACP conversion core

This is the project-owned EverythingACP 0.4.0 runtime, imported from [upstream commit 498e7eb](https://github.com/jiangxingfan1-coder/EverythingACP/tree/498e7ebba3d888d8897874aeaa5685f14ed3effd) under its [Apache License 2.0](LICENSE). The converter, verification and recovery tools, stdio/network adapters, native helper sources and optional upstream workbench come from that revision. No upstream development checkout, local data, acceptance artifacts, target applications or credentials are included.

`scripts/build-everything-acp.mjs` compiles this source separately into `dist/everything-acp` and generates the upstream grammar and kernel integrity records. Only public npm dependencies are resolved by the application lockfile. Optional browser and PTY dependencies remain the responsibility of the standalone wrapper when those transports are selected.

The sole upstream source adjustment is the exported `manifestAt` helper in `src/manifest.ts`, so both entrypoints resolve relative assets from the same validated manifest. OAA adds `resources/oaa-managed.mjs` and `resources/oaa-stdio.mjs`: the installed core checks the operator's recipe digest and, for new wrappers, the generator's package-record digest before serving. This does not pin external executables or installed dependencies. Legacy unrecorded descriptors keep their original recipe-only contract.

`oaa wrap` generates an OAA descriptor. `oaa acp --help` invokes the bundled upstream CLI. Its optional workbench is not used as the OAA console, and no network service starts during import or generation.
