# Open Agent API MCP Bundle

The [MCPB preview](https://github.com/starfans0125/Open-Agent-API/releases/tag/mcp-open-agent-api-v0.0.64) connects an MCPB-capable client to an existing Open Agent API gateway over stdio. It does not install a gateway or issue a key. The bundle version is independent of the gateway and desktop version.

| Installer input | What to supply |
| --- | --- |
| `gateway_url` | Gateway origin only, without `/v1`, a query, or credentials. Use HTTPS for a remote gateway or HTTP on loopback, for example `http://127.0.0.1:8787`. |
| `token_file` | Select an absolute local path to a private file containing one scoped OAA gateway key. Use `read` to discover agents; grant `invoke` only when the client should start work. Do not paste a key as an argument or use an admin key for routine access. |

Both inputs are required. "No environment variables declared" does **not** mean anonymous access: the bundle reads its two launch arguments from MCPB installer inputs. For clients that do not support MCPB, use [`oaa integration` or `oaa mcp`](../../docs/cli.md#mcp-and-integrations) instead.

The **0.0.64 rebuild** has a new SHA-256. To install it, download the `.mcpb` and `SHA256SUMS` from the same preview release. Compare the bundle's SHA-256 with its entry in that file. The MCP client must be able to launch `node` (24.18.0 or newer within the 24.x series); it is not bundled. Import the verified file, enter the two inputs above, then call `oaa_list_agents` with the reader key. It should list only agents visible to that key. The gateway runs separately; see its [installation requirements](../../docs/install.md).

## 中文接入说明

[MCPB 预览包](https://github.com/starfans0125/Open-Agent-API/releases/tag/mcp-open-agent-api-v0.0.64)供支持 MCPB 的客户端经 stdio 连接已有网关，不会安装网关或创建密钥。它的版本与网关、桌面端分别维护。

- `gateway_url`：填写网关地址，不带 `/v1`、查询参数或凭据。远程网关使用 HTTPS，本机回环可使用 `http://127.0.0.1:8787`。
- `token_file`：选择存放受限网关密钥的本地私有文件，使用绝对路径。仅发现智能体时用 `read` 权限，需要发起运行时才授予 `invoke`。不要把密钥文本粘贴到启动参数里，也不要用管理员密钥做日常调用。

两项都必填。目录显示「未声明环境变量」不代表无需鉴权：安装器会把上述配置作为启动参数传给 MCPB。客户端不支持 MCPB 时，可改用 [`oaa integration` 或 `oaa mcp`](../../docs/zh-CN/cli.md#mcp-与集成)。

**0.0.64 重建版**使用新的 SHA-256。请从同一预览发布页下载 `.mcpb` 和 `SHA256SUMS`，核对文件摘要。客户端必须能启动 `node`（24.18.0 及以上的 24.x 版本），包里不带 Node。导入后填好上面两项，用只读密钥调用 `oaa_list_agents`，应当只看见该密钥允许访问的智能体。网关需要[单独安装](../../docs/zh-CN/install.md)。

## Published tool list / 已发布包的工具

The following is the complete `tools/list` result for **0.0.64**, grouped by use. A listed tool is not a grant. 下表列出 **0.0.64** 实际提供的全部工具；看得见工具不等于有权调用。

| Use / 用途 | Tools |
| --- | --- |
| Discover agents and routes / 发现智能体和路由 | `oaa_list_agents`, `oaa_inspect_agent`, `oaa_preview_route`, `oaa_watch_catalog` |
| Start or cancel a run / 发起或取消任务 | `oaa_invoke`, `oaa_cancel` |
| Inspect a run and its results / 查看任务与结果 | `oaa_get_run`, `oaa_wait_run`, `oaa_read_output`, `oaa_list_artifacts` |
| Upload supplied text / 上传显式提供的文本 | `oaa_upload_text` |
| Publish an agent / 发布智能体 | `oaa_publish`, `oaa_publish_native` |

Text upload requires the `files` scope; both publish tools require `admin`. There is no approval tool. The 0.0.64 release notes cover a scripted provider on macOS. With the 0.0.72 source gateway, the extracted bundle was also tested over legacy MCP for scoped discovery and invocation denial. These checks do not establish a gateway version range, desktop installation, or an end-to-end Ollama result.

上传文本需要 `files` 权限；两个发布工具都需要 `admin`，没有代为批准的工具。0.0.64 发布说明记录的是 macOS 上的脚本化提供方测试。另用解包后的桥接器经旧版 MCP 对接 0.0.72 源码网关，确认只读密钥能发现获授权的智能体，但发起任务会被拒绝。这些检查不是完整网关兼容矩阵，也没有验证桌面安装或通过此包调用 Ollama 的全链路。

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
