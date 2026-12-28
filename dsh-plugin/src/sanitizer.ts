// sanitize 关卡(架构 §8)——采集入口,默认拒绝语义:黑名单命中即丢弃,只记计数不记内容。
// 关卡规则是仪器:变更记 DEVIATIONS。

export interface SanitizeInput {
  cwd?: string
  filePaths?: string[]
  content: string
}

export interface SanitizeDecision {
  ok: boolean
  /** 拒绝原因(不含内容本身) */
  reason?: string
}

export interface SanitizerOptions {
  pathDenylist: string[]
  contentDenylist: string[]
}

function normalize(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase()
}

/** 路径关卡:cwd 或任何涉及的文件路径命中黑名单段 → 整个事件拒绝 */
function pathHit(input: SanitizeInput, denylist: string[]): string | null {
  const paths = [input.cwd ?? '', ...(input.filePaths ?? [])]
  for (const p of paths) {
    const n = normalize(p)
    for (const deny of denylist) {
      if (n.includes(normalize(deny))) return deny
    }
  }
  return null
}

/** 内容关卡:正则命中 → 拒绝(初版空,规则补充记 DEVIATIONS) */
function contentHit(content: string, denylist: string[]): string | null {
  for (const pattern of denylist) {
    if (new RegExp(pattern, 'i').test(content)) return pattern
  }
  return null
}

export function sanitizeEvent(input: SanitizeInput, opts: SanitizerOptions): SanitizeDecision {
  const p = pathHit(input, opts.pathDenylist)
  if (p) return { ok: false, reason: `path-denylist:${p}` }
  const c = contentHit(input.content, opts.contentDenylist)
  if (c) return { ok: false, reason: `content-denylist:${c}` }
  return { ok: true }
}

/** 导出关卡:同一规则二次执行(架构 §8 导出强制关卡),任何命中即拒绝导出 */
export function assertExportClean(input: SanitizeInput, opts: SanitizerOptions): void {
  const d = sanitizeEvent(input, opts)
  if (!d.ok) throw new Error(`export blocked by sanitizer (${d.reason})`)
}
