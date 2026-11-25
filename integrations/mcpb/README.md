# Open Agent API MCP Bundle

The [MCPB preview](https://github.com/jiangxingfan1-coder/Open-Agent-API/releases/tag/mcp-open-agent-api-v0.0.64) connects an MCPB-capable client to an existing Open Agent API gateway over stdio. It does not install a gateway or issue a key. The bundle version is independent of the gateway and desktop version.

| Installer input | What to supply |
| --- | --- |
| `gateway_url` | Gateway origin only, without `/v1`, a query, or credentials. Use HTTPS for a remote gateway or HTTP on loopback, for example `http://127.0.0.1:8787`. |
| `token_file` | Select an absolute local path to a private file containing one scoped OAA gateway key. Use `read` to discover agents; grant `invoke` only when the client should start work. Do not paste a key as an argument or use an admin key for routine access. |

Both inputs are required. "No environment variables declared" does **not** mean anonymous access: the bundle reads its two launch arguments from MCPB installer inputs. For clients that do not support MCPB, use [`oaa integration` or `oaa mcp`](../../docs/cli.md#mcp-and-integrations) instead.

## 中文接入说明

[MCPB 预览包](https://github.com/jiangxingfan1-coder/Open-Agent-API/releases/tag/mcp-open-agent-api-v0.0.64)供支持 MCPB 的客户端经 stdio 连接已有网关，不会安装网关或创建密钥。它的版本与网关、桌面端分别维护。

- `gateway_url`：填写网关地址，不带 `/v1`、查询参数或凭据。远程网关使用 HTTPS，本机回环可使用 `http://127.0.0.1:8787`。
- `token_file`：选择存放受限网关密钥的本地私有文件，使用绝对路径。仅发现智能体时用 `read` 权限，需要发起运行时才授予 `invoke`。不要把密钥文本粘贴到启动参数里，也不要用管理员密钥做日常调用。

两项都必填。目录显示「未声明环境变量」不代表无需鉴权：安装器会把上述配置作为启动参数传给 MCPB。客户端不支持 MCPB 时，可改用 [`oaa integration` 或 `oaa mcp`](../../docs/zh-CN/cli.md#mcp-与集成)。

## Maintainer check

The repository now builds the separate `0.0.65` MCPB candidate from [`entry.ts`](entry.ts) and [`manifest.json`](manifest.json). On macOS or Linux, with Node 24.18 or newer within the repository's supported range and `zip`/`unzip` installed:

```sh
npm ci --include=optional --ignore-scripts
npm run package:mcpb -- /existing/directory/open-agent-api-mcp-0.0.65.mcpb
npm run verify:mcpb
```

The package command will not overwrite an existing file. The verification command builds twice in the same environment and compares the bytes. It then starts the extracted entry point over stdio against a disposable loopback gateway to check discovery and invocation denial with a scoped reader key in both the legacy and `2026-07-28` protocol flows. It does not test an MCP client installer, upload the package, or modify the Registry.

[`server.json`](server.json) is the reviewed Registry metadata for the published bundle bytes, not a Registry update receipt. The short description and setup link are discoverable in ordinary catalogs. The publisher metadata describes the required inputs; it does not add launch arguments on top of `manifest.json`.

On a machine with Node and `unzip`, regenerate the record from the exact release asset and compare it with the tracked record:

```sh
node scripts/mcpb-registry.mjs /path/to/open-agent-api-mcp-0.0.64.mcpb | diff -u integrations/mcpb/server.json -
```

The command reads the manifest and SHA-256 without running the bundle or contacting the Registry. If the bundled setup contract changes, review the metadata and instructions before publication. Registry publication is a separate action.
