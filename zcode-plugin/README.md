# ZCode plugin — curator v0.6.1

ZCode 的完整 curator 插件：SessionStart 摘要、UserPromptSubmit 采集、MCP 工具、宿主模型记录协议和 `/curator` 命令。核心及 seeds 已 vendored，安装副本不需要 npm 依赖或原源码路径。

统一安装说明见仓库根目录 [README.md](../README.md)。

## 安装

在 ZCode 的 Plugin Marketplace 添加包含根目录 `marketplace.json` 的 marketplace，然后安装并启用 `curator memory`。重载插件或重启 ZCode 后，新会话生效。

手动验证：

```bash
npm --prefix zcode-plugin run smoke
```

从安装缓存运行全套 smoke 时，两个 embedded 转发检查需要显式指向仓库中的独立 embedded kit：

```bash
CURATOR_EMBED="$PWD/embedded/curator-embed.mjs" npm --prefix zcode-plugin run smoke
```

Windows PowerShell：

```powershell
$env:CURATOR_EMBED="$PWD/embedded/curator-embed.mjs"
npm --prefix zcode-plugin run smoke
```

## 数据与配置

- 默认存储：`~/.curator/store.db`
- 原始 hook inbox：`~/.curator/inbox/`
- 注入记录：`~/.curator/injections.jsonl`
- 默认 `CURATOR_NLI=off`，不需要 Python、NLI 模型或网络服务
- `CURATOR_HOME`、`CURATOR_STORE` 可改变存储位置；不要让不同宿主共享同一个 store

MCP 入口为 `mcp/curator-server.mjs`，提供 search、ingest_assertions、repair、audit、revoke、revoke_content、tombstone、untombstone、status 九个工具。

核心更新流程：先在 `dsh-plugin/` 构建，再运行 `node zcode-plugin/scripts/sync-vendor.mjs`，最后重新运行 smoke。
