# 智能选路、多智能体编排与模型评测

[English](../intelligence.md) · 简体中文

当你把一个智能体发布成 API 后，调用方不仅能固定走某一条模型线路，还可以让网关根据**速度、质量、成本、实时配额与本地实测得分**自动选路，或把复杂任务拆解给多个智能体协同完成。

---

## 调用时的选路语法

在 OpenAI、Claude、Gemini 等所有兼容入口中，`model` 字段支持统一的选路后缀：

| `model` 写法 | 行为说明 |
| --- | --- |
| `agent/coder`（或 `@auto`） | **自动选路**：综合配置的线路优先级、近期延迟、上游冷却状态与本地评测分数动态选择可用模型 |
| `agent/coder@fast` | **速度优先**：优先选择实测响应延迟最低的合格模型线路 |
| `agent/coder@best` | **质量优先**：优先选择评测得分更高、并在启用编排时附带规划与质量复核的线路 |
| `agent/coder@eco` | **成本优先**：优先选择单位成本更低或订阅配额充裕的线路 |
| `agent/coder@<具体模型名>` | **固定线路**：直接指定已声明或已发现的模型标识，跳过自动编排，且绝不暗中更换模型 |

### 仅输出执行方案（`recommend` 规划模式）

如果你想先看网关打算怎么拆解任务、选哪个模型，而不实际执行工具调用，可以在请求中开启 `recommend` 模式：

```json
{
  "model": "agent/coder@best",
  "input": "重构订单导出接口并补齐并发回归测试",
  "metadata": {
    "oaa.orchestration_action": "recommend"
  }
}
```

也可以通过请求头 `X-OAA-Orchestration: recommend`（或在控制台「对话工作台」勾选「仅生成编排建议」）触发。网关请求规划轮次（`toolsDisabled`），返回包含 `agent`、`mode`、`stages` 与 `executed: false` 的结构化 JSON 方案。这个标记表示 OAA 没有派发方案中的执行阶段。对通用 ACP 适配器，OAA 不提供调用方工具，并拒绝权限请求，但这不能证明适配器自身的行为是只读。如果规划回合或受委托的子运行已启动、结果未确认，需要先核对再恢复；已落盘的完成结果可以复用。

---

## 跨引擎智能编排与多智能体流水线

无论底层是内置内核智能体，还是 Codex、Antigravity、Qoder 等外部智能体，均可在发布时开启编排能力：

1. **单智能体多模型池编排（`scope: "agent"`）**：在同一个智能体挂载的多条模型线路之间分工完成规划（`plan`）、执行（`execute`）与复核（`review`）。
2. **专职规划器绑定（`orchestration.planner`）**：可显式指定另一个已授权智能体负责规划与复核，主执行阶段仍留在目标引擎。需要 OAA 直接约束工具集合时，可绑定内核规划器。
3. **跨智能体协作流水线（`scope: "helpers"`）**：在发布配置中声明可协作的 `helpers` 智能体集合，由编排器按阶段自动拆分子任务、通过结构化 `handoff` 传递上下文与文件产物。

### 发布配置示例（自动模型发现 + 编排开启）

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

对于已发布的智能体，可在控制台智能体详情页打开 **「API 执行策略」** 弹窗（底层调用 `POST /v1/agents/policy`），一键切换人工审批 / 自动批准（`ask` / `auto`）或启停自动编排，网关会自动生成新的不可变版本。

---

## 本地五维模型评测与配额感知

为了避免只靠模型名字盲猜强弱，网关内置了可选的轻量级本地评测器与配额快照联动：

- **五大实测维度**：涵盖算术推理、代码推演、指令遵循、结构化数据输出与工具调用（`tool_calling`）五个维度。
- **克制的后台预算**：默认关闭；手动开启后每 24 小时最多运行一轮（单智能体每日上限 48 次样本调用，正常业务请求始终优先插队）。累积满 4 个有效样本后，实测准确率与耗时才会纳入自动选路权重；模型配置变更或超过 7 天后旧样本自动失效。
- **人工反馈与公开参数源**：管理员可通过 `POST /v1/local/evaluations/feedback` 对真实运行结果标记通过/未通过（不额外消耗模型调用），也可配置无凭据公开 HTTPS JSON 数据源映射上下文窗口与参考单价。
- **实时配额避障**：当上游账号提供明确的额度快照（见 [用量与额度](usage-monitor.md)）且某条线路配额耗尽时，自动选路会主动绕开该线路。

---

## 导入 EverythingACP 本地适配器

Open Agent API 已内置 [EverythingACP 0.4.0](https://github.com/jiangxingfan1-coder/EverythingACP/tree/498e7ebba3d888d8897874aeaa5685f14ed3effd)。它把原本不支持 ACP 的程序或服务包装为 ACP stdio 智能体，不替换原软件的模型，不安装原软件，也不自动开放网络端口。以下示例只需要本机 Git 和正在运行的网关：

```sh
oaa wrap git --type command --args '["hash-object","--stdin"]' --out ./git-wrapper
oaa connect git-hash --client-file ./git-wrapper/oaa-client.json
```

新托管描述文件还会固定生成时返回的 `record_sha256`。导入和启动前都会核对记录中的运行时、发布文件和随包资产；0.0.71 没有包记录的旧描述文件仍按原规则核对配方。用 `oaa acp check-package ./git-wrapper --record-sha256 摘要` 可离线核验，用 `oaa acp list-bins ./git-wrapper` 可查看入口，完整命令见 `oaa acp --help`。发现列表只核对描述文件、配方和记录摘要，不逐份扫描所有候选目录里的资产。

按现有 Responses 接口调用 `agent/git-hash` 即可。也可以在原有的「执行机器」页选择生成目录；只导入不会启用或发布。内置描述文件校验生成配方的摘要，传给程序的任务文本不追加工作区说明。修改配方后需要重新生成；原程序和它的依赖仍由操作者管理。权限请求、取消和输出沿用现有 ACP 工作节点。取消已派发的程序，不等于回滚它可能已产生的副作用。

命令、JSONL 流或有会话、轮询的服务可用 `oaa wrap TARGET --manifest adapter.json --out 新目录`；OpenAPI JSON 可通过 `--operation`、`--prompt-field`、`--reply-path` 映射。生成时不提交任务、不自动安装依赖；自动识别命令可能读取其帮助输出，只对受信任的本机程序使用。无法确定的映射保留为草稿。生成的 `client.json` 和独立包在安装自身依赖后也可单独运行；浏览器、PTY、桌面类型走独立包，并需满足对应平台条件。使用 CLI 结果的 `client_file` 即可选中正确的描述文件。

| 本机管理接口 | 用途 |
| --- | --- |
| `GET /v1/local/evaluations?agent=...` | 查询指定智能体的评测配置、支持状态、各维度得分与最近记录 |
| `POST /v1/local/evaluations/settings` | 更新评测开关、周期间隔与每日调用上限 |
| `POST /v1/local/evaluations/run` | 在每日预算范围内立即排入一次后台评测 |
| `POST /v1/local/evaluations/feedback` | 记录管理员对某次真实任务（`run_id`）的质量反馈 |
| `POST /v1/local/everything-acp/import` | 按本机绝对路径导入 EverythingACP 的 `client.json` 描述文件（导入后默认停用，确认启用并发布后生效） |
