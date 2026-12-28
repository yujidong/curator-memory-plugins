# curator memory plugins

带出处的跨会话记忆，面向 Kimi Code、MiniMax Code、ZCode、deepseek harness（dsh）、pi 和自研 agent。

curator 把持久事实保存为 `(subject, predicate, object)` 断言，每条证据都带 `session#turn`、原文和时间戳。新会话自动召回相关记忆；更正时保留证据链；删除内容前先给出 dry-run 计划，确认后精确撤销，并用 tombstone 阻止旧内容重新写入。

默认 **lite 模式**不需要本地模型、Python、GPU 或外部服务。核心使用 Node 内置 SQLite，Kimi/MiniMax/ZCode 安装副本均已包含所需核心，不需要另外安装 dsh。

## 支持矩阵

| 接入方式 | 当前包版本 | 已验证的宿主/接口 | 自动注入 | 独立安装器 |
|---|---:|---|---|---|
| Kimi Code | `0.2.1` | Kimi hook 契约（最初按 `0.29.1` 核验，并在当前桌面版复验） | 每条用户提示 | 是 |
| MiniMax Code | `0.2.2` | MiniMax local-plugin v1 / command hooks | SessionStart + 每条用户提示 | 是 |
| ZCode | `0.6.1` | ZCode marketplace、hooks、MCP | SessionStart | marketplace |
| dsh | `0.6.3` | 上游提交 `47f9438` | agent pre-step | `file:` 安装 |
| pi | `0.6` | `before_agent_start` / `input` / extension tools | 每轮 | 复制扩展 |
| JS/TS embedded | 同核心 | `CuratorMemory` | 由宿主调用 | 直接 import |
| Python/其他 agent | 同核心 | 本地 JSON HTTP 桥 | 由宿主调用 | 启动本地进程 |

**运行要求：Node `>=22.13`；dsh 使用 Node `>=22.18`。建议统一使用 Node 22.18+ 或 Node 24。**

相同宿主的其他版本可能兼容，但未列出的版本需要先运行本文的 smoke。其他 harness 可通过 embedded/MCP 适配，不能只假设字段和 hook 行为一致。

## 获取代码

```bash
git clone https://github.com/yujidong/curator-memory-plugins.git
cd curator-memory-plugins
node --version
```

以下命令均从仓库根目录运行。Windows 用户可在 Git Bash 中执行相同命令；PowerShell 专用的环境变量写法见下文。

---

## 1. Kimi Code

### 安装或更新

```bash
node kimi-plugin/scripts/install-kimi.mjs
```

安装器会：

- 写入 `<Kimi Code home>/plugins/managed/curator/`；
- 将同一版 MCP server 和 compiled core 复制到安装目录的 `core/`；
- 备份旧插件到 `<Kimi Code home>/plugins/backups/`；
- 备份插件注册表；
- 注册并启用 `curator`。

然后在 Kimi Code 中执行 `/reload`，或新建会话。

默认 Kimi Code home 为 `~/.kimi-code`。自定义时：

```bash
KIMI_CODE_HOME=/path/to/kimi-home node kimi-plugin/scripts/install-kimi.mjs
```

也可以显式选择核心：

```bash
node kimi-plugin/scripts/install-kimi.mjs --core=/absolute/path/to/zcode-plugin
```

### 验证

```bash
node kimi-plugin/scripts/install-kimi.mjs --check
node kimi-plugin/scripts/smoke-kimi.mjs --plugin="$HOME/.kimi-code/plugins/managed/curator" --require-bundled-core
node kimi-plugin/scripts/smoke-install.mjs
```

预期：manifest 为 `0.2.1`，MCP 为 `0.6.1`，安装副本 `43/43` 检查通过，在线占用目录的升级回归通过。

### 卸载

```bash
node kimi-plugin/scripts/install-kimi.mjs --remove
```

默认保留 `~/.curator-kimi/` 中的记忆库。需要彻底遗忘时再单独删除该目录。

---

## 2. MiniMax Code

### 安装或更新

```bash
node minimax-plugin/scripts/install.mjs --core=zcode-plugin
```

如果目标目录已有不同版本，安装器会要求显式更新：

```bash
node minimax-plugin/scripts/install.mjs --core=zcode-plugin --force
```

旧插件保存在 `~/.curator-minimax/backup/`。MiniMax Code 会扫描本地插件目录，新会话生效。

默认安装到 `~/.minimax/plugins/curator/`。指定数据目录或 profile：

```bash
node minimax-plugin/scripts/install.mjs --core=zcode-plugin --data-dir=/path/to/minimax-data
```

也支持 `MINIMAX_DATA_DIR` 和 `MAVIS_DATA_DIR` 环境变量。

### 验证

```bash
node minimax-plugin/scripts/smoke-minimax.mjs --package="$HOME/.minimax/plugins/curator" --require-bundled-core
```

预期：全部静态检查和 `55/55` 动态检查通过，包含自然语言召回、隐私门槛、真实 MCP 写入与读取，以及 bundled-core 检查。

开发源码副本的验证可先记录核心位置：

```bash
node minimax-plugin/scripts/point-core.mjs zcode-plugin
npm --prefix minimax-plugin run validate
npm --prefix minimax-plugin run smoke
```

`mcp/core.json` 是机器本地文件，已被 `.gitignore` 排除。

### 卸载

删除 `<data dir>/plugins/curator/`。默认保留 `~/.curator-minimax/`；需要彻底遗忘时再单独删除。

---

## 3. ZCode

### 从 marketplace 安装

1. 在 ZCode 打开 **Plugin Marketplace → Add → Add Plugin Marketplace**。
2. 填入本仓库的本地克隆目录，即包含 `marketplace.json` 的目录。
3. 在 **Personal → dev-curator-integrations** 中安装 **curator memory**。
4. 在 **Settings → Plugins** 中确认启用。
5. 重载插件或重启 ZCode。

当前验证的是本地目录 marketplace 方式。克隆仓库后即可使用该目录，不需要复制核心或安装 npm 依赖。

### 验证

在 ZCode 新任务中让模型调用 `curator.status`：应报告 `0.6.1`、`nli: mode=off (curator-lite)` 和 `extract: mode=skill`。

从仓库运行全套 smoke：

```bash
npm --prefix zcode-plugin run smoke
```

从 ZCode 安装缓存运行同一套 smoke 时，两个 embedded 转发检查需要指定独立 embedded kit：

```bash
CURATOR_EMBED="$PWD/embedded/curator-embed.mjs" npm --prefix zcode-plugin run smoke
```

PowerShell：

```powershell
$env:CURATOR_EMBED="$PWD/embedded/curator-embed.mjs"
npm --prefix zcode-plugin run smoke
```

### 卸载

在 ZCode 插件管理中移除 `curator memory`。默认保留 `~/.curator/`；需要彻底遗忘时再单独删除。

---

## 4. deepseek harness（dsh）

dsh 集成直接调用 Cordis/dsh API，与上面三个零依赖宿主不同。当前充分验证的是上游 `47f9438`；其他 dsh 版本请先运行测试并核对事件与 pre-step 契约。

### 构建和测试

```bash
pnpm --dir dsh-plugin install --frozen-lockfile
pnpm --dir dsh-plugin peers check
pnpm --dir dsh-plugin test
pnpm --dir dsh-plugin typecheck
pnpm --dir dsh-plugin build
```

预期：`235/235` 测试、peer 检查、类型检查和构建通过。

### 配置外部隐私策略

当前 dsh 源码在缺少有效外部隐私策略时对所有采集 **fail-closed**。请在仓库外创建策略文件，例如 `curator-private-policy.json`：

```json
{
  "schemaVersion": 1,
  "pathDenylist": ["replace-with-private-directory-pattern"],
  "contentDenylist": ["^<system-reminder>"]
}
```

`pathDenylist` 至少包含一个非空正则；`contentDenylist` 可为空数组。把示例值替换为自己的隐私目录规则。不要提交真实私有目录、学生数据、密钥或策略文件。

计算文件 SHA-256：

```bash
# macOS
shasum -a 256 /absolute/path/curator-private-policy.json
# Linux
sha256sum /absolute/path/curator-private-policy.json
```

PowerShell：

```powershell
(Get-FileHash -Algorithm SHA256 C:\path\curator-private-policy.json).Hash.ToLower()
```

设置环境：

```bash
export CURATOR_PRIVATE_POLICY_PATH=/absolute/path/curator-private-policy.json
export CURATOR_PRIVATE_POLICY_SHA256=<64位小写sha256>
```

PowerShell：

```powershell
$env:CURATOR_PRIVATE_POLICY_PATH="C:\path\curator-private-policy.json"
$env:CURATOR_PRIVATE_POLICY_SHA256="<64位小写sha256>"
```

### 安装到 profile

必须使用 `file:`，并先完成 `lib/` 构建：

```bash
dsh plugin --profile <profile> add file:<absolute-path>/dsh-plugin
dsh --profile <profile>
```

升级时先移除旧包，再按同一 `file:` 路径重新添加，避免 file 依赖缓存继续使用旧版本。数据默认在 `$DSH_HOME/curator/`。

可选的确定性 LLM 提取配置见 [`dsh-plugin/README.md`](dsh-plugin/README.md)。

---

## 5. pi coding-agent

要求：Node `>=22.13`、已安装并能运行 `@earendil-works/pi-coding-agent`。

```bash
npm install -g @earendil-works/pi-coding-agent
mkdir -p "$HOME/.pi/agent/extensions"
cp pi-extension/curator-memory.ts "$HOME/.pi/agent/extensions/"
cp -R pi-extension/seeds "$HOME/.pi/agent/extensions/"
export CURATOR_EMBED="$PWD/embedded/curator-embed.mjs"
export CURATOR_HOME="$HOME/.curator-pi"
```

PowerShell：

```powershell
New-Item -ItemType Directory -Force "$HOME/.pi/agent/extensions"
Copy-Item pi-extension/curator-memory.ts "$HOME/.pi/agent/extensions/"
Copy-Item -Recurse pi-extension/seeds "$HOME/.pi/agent/extensions/"
$env:CURATOR_EMBED="$PWD/embedded/curator-embed.mjs"
$env:CURATOR_HOME="$HOME/.curator-pi"
```

`CURATOR_EMBED` 必须是仓库中 `embedded/curator-embed.mjs` 的绝对路径。然后正常启动 pi。扩展通过 `before_agent_start` 注入记忆，通过 `input` 采集，并注册 curator 工具。

也可使用项目级 `.pi/extensions/`。删除扩展文件即可卸载；记忆默认保留在所选 `CURATOR_HOME`。

---

## 6. JS/TS embedded

```js
import { CuratorMemory } from './embedded/curator-embed.mjs'

const mem = new CuratorMemory({ home: '/absolute/path/to/.curator-embedded' })
const { block } = await mem.contextBlock('acme-api test runner', { k: 5 })
// 将 block 放入宿主的 system prompt

await mem.ingestAssertions({
  sessionId: 'my-session',
  project: 'acme-api',
  assertions: [{
    s: 'acme-api',
    p: 'USES_TEST_RUNNER',
    o: 'node --test',
    text: 'acme-api tests with node --test',
    confidence: 0.9,
  }],
})

await mem.close()
```

主要接口：`contextBlock`、`search`、`ingest`、`ingestAssertions`、`audit`、`revoke`、`revokeContent`、`repair`、`tombstone`、`untombstone`、`status`、`close`。

## 7. Python 或其他 agent：本地 JSON 桥

```bash
CURATOR_HOME="$HOME/.curator-embedded" node embedded/serve.mjs
```

默认只监听 `127.0.0.1:8790`。在模型调用前：

```http
POST /context
Content-Type: application/json

{"query":"acme-api test runner","k":5}
```

把返回的 `block` 加入 system prompt。持久事实记录：

```http
POST /ingest_assertions
Content-Type: application/json

{
  "sessionId": "my-session",
  "project": "acme-api",
  "assertions": [{
    "s": "acme-api",
    "p": "USES_TEST_RUNNER",
    "o": "node --test",
    "text": "acme-api tests with node --test",
    "confidence": 0.9
  }]
}
```

其他端点：`/ingest`、`/search`、`/audit`、`/revoke`、`/revoke_content`、`/tombstone`、`/untombstone`、`/status`。撤销必须先 dry-run，再由用户明确确认。

## 数据位置和隐私

| 宿主 | 默认位置 |
|---|---|
| Kimi Code | `~/.curator-kimi/` |
| MiniMax Code | `~/.curator-minimax/` |
| ZCode | `~/.curator/` |
| dsh | `$DSH_HOME/curator/` |
| pi / embedded | 由 `CURATOR_HOME` 或 `CuratorMemory({home})` 决定 |

**记忆库保存在本机，但对话会发送到模型提供商。** 注入的记忆行会随 system prompt、用户提示或工具结果一起发送给当前模型服务。每个宿主应使用独立 store，不要通过 `CURATOR_HOME` 把不同云端宿主指向同一记忆库。

`CURATOR_DENY_CWD` 可为 Kimi/MiniMax 增加工作区排除规则，格式为正则字符串组成的 JSON 数组；无法解析时门槛 fail-closed。dsh 使用上文的外部策略文件。

## 日常使用

- 记录：告诉助手“记住：本项目测试使用 `node --test`”。宿主模型在回合末提交持久事实。
- 查询：使用短而具体的问题，并带项目名，例如“acme-api 使用哪个测试运行器？”。
- 审计：调用 `curator.audit`，查看断言、证据来源、时间和 supersession/contradiction 链。
- 删除：先说“忘掉关于 8081 的那条错误记忆”。工具返回计划后，只有用户明确确认才执行。
- 子代理：主代理应在派发前检索并贴入相关记忆，在返回后记录子代理的持久结论；hook 不一定覆盖子代理会话。

Lite 检索是词面和内容词排序，不是完整语义检索。宽查询可能混入无关事实；项目名和值字面量（端口、版本、工具名）能提高准确度。可选 NLI sidecar 是独立升级路径，默认关闭。

## 故障排查

- **`ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite`**：Node 版本过低，升级到 22.18+ 或 Node 24。
- **MCP 工具不可见**：先运行对应安装副本 smoke；Kimi 执行 `/reload`，ZCode 重载插件，MiniMax 新建会话。
- **只有摘要、没有按问题召回**：升级到 Kimi/MiniMax `0.2.1` 和共享 MCP `0.6.1`；使用具体项目名和值字面量。
- **MiniMax 写入提示 unstamped**：PreToolUse hook 未运行。检查插件启用状态和 `~/.curator-minimax/ingest-gate.jsonl`；不要手工伪造 `sessionId`。
- **Kimi 写入缺少 provenance**：按错误信息补上当前 `sessionId` 和 `project`。
- **ZCode 缓存版 smoke 找不到 embedded kit**：设置 `CURATOR_EMBED` 为仓库中 `embedded/curator-embed.mjs` 的绝对路径。
- **dsh 所有采集被拒绝**：检查外部策略路径、普通文件/symlink 状态、JSON 格式和 SHA-256。
- **诊断日志**：Kimi `~/.curator-kimi/hook-errors.log`，MiniMax `~/.curator-minimax/hook-errors.log`，ZCode `~/.curator/hook-errors.log`。

## 开发与验证

```bash
npm --prefix kimi-plugin run smoke
npm --prefix minimax-plugin run validate
npm --prefix minimax-plugin run smoke
npm --prefix zcode-plugin run smoke
pnpm --dir dsh-plugin install --frozen-lockfile
pnpm --dir dsh-plugin peers check
pnpm --dir dsh-plugin test
pnpm --dir dsh-plugin typecheck
pnpm --dir dsh-plugin build
```

Kimi/MiniMax/ZCode 的核心更新：先构建 `dsh-plugin`，再运行 `node zcode-plugin/scripts/sync-vendor.mjs`，重新执行 smoke，并更新各安装副本。

本仓库不包含真实记忆库、实验数据、用户会话或本机 `core.json`。反馈检索遗漏、误记录、撤销计划或安装问题时，请开 Issue，并附宿主版本、Node 版本、查询词、预期结果和 smoke 输出；不要附私密记忆内容。

## License

MIT，见 [LICENSE](LICENSE)。
