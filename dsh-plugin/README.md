# dsh plugin — curator

这是 curator 的 deepseek harness（dsh）Cordis 集成。与 Kimi Code、MiniMax Code、ZCode 的零依赖安装副本不同，本目录直接调用 dsh API，因此需要单独核对 dsh 版本。

完整安装、隐私策略和其他宿主说明见仓库根目录 [README.md](../README.md)。

## 已验证环境

- dsh 上游提交 `47f9438`
- Node `>=22.18`
- pnpm 11
- 开发依赖：`dsh-agent` / `dsh-llm` / `dsh-home-paths` / `dsh-session` `0.1.0-rc.8`，`dsh-commands` / `dsh-skill` / `dsh-tools` `0.1.0-rc.6`

## 构建与验证

从仓库根目录运行：

```bash
pnpm --dir dsh-plugin install --frozen-lockfile
pnpm --dir dsh-plugin peers check
pnpm --dir dsh-plugin test
pnpm --dir dsh-plugin typecheck
pnpm --dir dsh-plugin build
```

安装到 dsh profile（将路径换成实际绝对路径）：

```bash
dsh plugin --profile <profile> add file:<absolute-path>/dsh-plugin
dsh --profile <profile>
```

必须使用 `file:` 安装并先构建 `lib/`。升级时先移除旧包，再按同一 `file:` 路径重新添加，确保 file 依赖缓存刷新。

## 外部隐私策略

当前源码在缺少有效外部策略时对所有采集 fail-closed。部署前必须提供：

- `CURATOR_PRIVATE_POLICY_PATH`：普通非 symlink JSON 文件的绝对路径，最大 64 KiB；
- `CURATOR_PRIVATE_POLICY_SHA256`：该文件字节的 64 位小写十六进制 SHA-256。

策略格式：

```json
{
  "schemaVersion": 1,
  "pathDenylist": ["replace-with-private-directory-pattern"],
  "contentDenylist": ["^<system-reminder>"]
}
```

`pathDenylist` 至少包含一个非空正则；`contentDenylist` 可以为空数组。不要把真实私有目录、密钥、策略文件或 hash 提交到公开仓库。

## 可选确定性 LLM 提取

默认 `extract.backend='seed'`。如使用本地 OpenAI 兼容端点，可在 profile 的 `cordis.patch.yml` 中启用：

```yaml
- id: curator
  name: '@p3/curator-plugin'
  config:
    extract:
      backend: llm
      llm:
        url: http://127.0.0.1:8002/v1
        model: your-local-model
```

可选值为 `seed`（默认）、`llm`、`both`。端点不可用时提取 fail-open，不阻断宿主会话。
