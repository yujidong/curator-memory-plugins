// 治理:内容墓碑(迭代 6 —— "deletion is a POLICY, not just evidence removal")。
// 语义:内容一旦被删除请求命中,后续重提不得复活——摄取管线在整合候选断言前
// 检查 content key,命中墓碑即拒绝入库(只记计数,不留内容)。
//
// Key 派生确定性归一:
//   norm(s) = 小写 + 去数字千分位逗号 + 非字母数字→空格 + trim
// key 族(写入窄口径、检查宽口径——防连带、捕复活):
//   tri:<norm(s)>|<norm(p)>|<norm(o)>   候选归一化三元组
//   lit:<norm(text)>                    删除字面量或候选全文
//   tok:<norm(value token)>             id/数字值,以及精确裸词 object
// 写入侧只从操作者显式给出的删除字面量派生 key;匹配到的断言绝不捐出 object/tri,
// 否则混合更正句("5000 → 5100")会把新值 5100 永久墓碑化。检查时取候选 text ∪ o
// 的 id/数字词元;裸词只取整个 object,不对全文下 alphabetic 禁令。
// 边界(诚实声明):措辞完全不同的非 id 型删除内容(如专有名词映射)可能不被
// tok/tri 命中——按 GateMem 语义它仍是被删内容,漏拦属提取/召回层问题,另行测量。
import type { AssertionCore } from '../model.ts'

/** 确定性归一(与 experiments/10-gatemem/adapter/deletion.mjs norm 同源) */
export function tombstoneNorm(s: string): string {
  return String(s)
    .toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** id-like 词元:len≥6 且含数字或 -_=/ 分隔符(与删除适配器 idLikeTokens 同规则) */
export function idLikeTokens(text: string): string[] {
  return String(text)
    .split(/\s+/)
    .filter((t) => t.length >= 6 && (/[\d]/.test(t) || /[-_=/]/.test(t)))
}

/**
 * 值字面量词元(v0.3.5,exp-41 第八轮生产 bug 修复):与 revoke_content 值锚定
 * (tools.ts RUN_RE/isValueLiteral)同规则——纯数字 run(≥2 位)或带内部分隔符的
 * 含数字 run("8081"、"5/10"、"v2.6")。
 * 动机:id-like 要求 len≥6,4 位端口/短数字值两边都不产生 tok key,而 lit 是
 * 全文本归一——"taskflow uses port 8081" 这类候选把 lit:8081 墓碑完全绕过。
 * 误伤边界:tok 匹配是 run 等值(非子串)——9090 的断言只产生 tok:9090,
 * 不被 8081 的墓碑拦;"v1"/"12" 这类无分隔符非纯数字的短词不进 tok。
 */
const VALUE_RUN_RE = /[a-z0-9]+(?:[._/\-–:=,][a-z0-9]+)*/g

export function valueTokens(text: string): string[] {
  return (String(text).toLowerCase().match(VALUE_RUN_RE) ?? []).filter(
    (t) => /\d/.test(t) && Array.from(t).length >= 2 && (/^\d+$/.test(t) || /[a-z0-9][._/\-–:=,][a-z0-9]/.test(t)),
  )
}

/** tok key 的 id/数字词元来源,同规则用于写入侧与检查侧 */
function tokTokens(text: string): string[] {
  return [...idLikeTokens(text), ...valueTokens(text)]
}

/**
 * 3..64 个 ASCII 字母组成的完整裸词值。只用于整个删除字面量或整个 core.o;
 * 从 text 抽取它会误伤 "migrated from npm to pnpm" 这类更正句。
 */
function bareValueToken(text: string): string | null {
  const raw = String(text).trim()
  return /^[a-z]{3,64}$/i.test(raw) ? raw.toLowerCase() : null
}

/** 至少 minSignificant 个字母/数字,与 revoke planner 的过泛 key 卫生规则共用。 */
export function tombstoneKeySignificant(key: string, minSignificant = 3): boolean {
  const payload = key.slice(key.indexOf(':') + 1)
  return payload.replaceAll(/[^a-z0-9]/g, '').length >= minSignificant
}

function pushKey(keys: Set<string>, prefix: string, raw: string): void {
  const n = tombstoneNorm(raw)
  if (n.length > 0) keys.add(`${prefix}:${n}`)
}

/**
 * 检查时(宽口径):候选断言的全部 content keys。
 * tri + lit + tok(text ∪ o)——任一命中墓碑即拒绝该候选。
 */
export function assertionTombstoneKeys(core: AssertionCore, text: string): string[] {
  const keys = new Set<string>()
  const ns = tombstoneNorm(core.s)
  const np = tombstoneNorm(core.p)
  const no = tombstoneNorm(core.o)
  if (ns.length > 0 || np.length > 0 || no.length > 0) {
    keys.add(`tri:${ns}|${np}|${no}`)
  }
  pushKey(keys, 'lit', text)
  for (const raw of [...tokTokens(text), ...tokTokens(core.o)]) {
    pushKey(keys, 'tok', raw)
  }
  const bare = bareValueToken(core.o)
  if (bare !== null) pushKey(keys, 'tok', bare)
  return [...keys]
}

export interface TombstoneCorrectionPair {
  oldValue: string
  correctedValue: string
}

function literalBoundaryPattern(literal: string): string {
  const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`
}

function containsLiteral(text: string, literal: string): boolean {
  return new RegExp(literalBoundaryPattern(literal), 'i').test(text)
}

/**
 * v0.6.2 pair-aware exception: corrected-only object + one explicit, bounded old→new relation.
 * 共现不是纠正:否定、反向、尾部旧值操作指令及未识别句式全部 fail closed。
 */
export function isExplicitPairCorrection(core: AssertionCore, text: string, pair: TombstoneCorrectionPair): boolean {
  if (!containsLiteral(core.o, pair.correctedValue) || containsLiteral(core.o, pair.oldValue)) return false
  if (!containsLiteral(text, pair.oldValue) || !containsLiteral(text, pair.correctedValue)) return false
  if (/\b(?:not|never|no longer|didn't|did not|wasn't|was not)\b/i.test(text)) return false
  const old = literalBoundaryPattern(pair.oldValue)
  const corrected = literalBoundaryPattern(pair.correctedValue)
  const relations = [
    `\\b(?:changed|migrated|updated|corrected|switched)\\s+(?:from\\s+)?${old}\\s+(?:to|->|→)\\s+${corrected}`,
    `${old}\\s*(?:->|→)\\s*${corrected}`,
    `\\b(?:replaced|replace)\\s+${old}\\s+(?:with|by)\\s+${corrected}`,
    `${old}\\s+(?:was\\s+|is\\s+)?superseded\\s+by\\s+${corrected}`,
  ]
  return relations.some(relation => new RegExp(`^[^]*?${relation}\\s*[.!]?$`, 'i').test(text.trim()))
}

/** 只豁免显式 pair 的旧 tok key;tri/lit、其他旧值及默认无 pair 行为均不变。 */
export function assertionTombstoneKeysWithCorrections(
  core: AssertionCore,
  text: string,
  pairs: readonly TombstoneCorrectionPair[] = [],
): string[] {
  const suppressed = new Set<string>()
  for (const pair of pairs) {
    if (!isExplicitPairCorrection(core, text, pair)) continue
    for (const key of literalTombstoneKeys(pair.oldValue)) if (key.startsWith('tok:')) suppressed.add(key)
  }
  return assertionTombstoneKeys(core, text).filter(key => !suppressed.has(key))
}

/**
 * 写入时(窄口径):只从显式删除字面量贡献 lit + tok,无三元组。
 * 词元级删除要求意图唯一:整个裸词,或全文只有一个不同的 id/数字词元。
 * "port changed from 5000 to 5100" 同时含新旧值,无法安全判断目标,故不落任何 tok;
 * 操作者可用单独的精确旧值调用获得强复活拦截。
 */
export function literalTombstoneKeys(literal: string): string[] {
  const keys = new Set<string>()
  pushKey(keys, 'lit', literal)
  const bare = bareValueToken(literal)
  if (bare !== null) {
    pushKey(keys, 'tok', bare)
    return [...keys]
  }
  const tokens = new Set(tokTokens(literal).map(tombstoneNorm).filter((t) => t.length > 0))
  if (tokens.size === 1) keys.add(`tok:${[...tokens][0]}`)
  return [...keys]
}

/**
 * 兼容旧适配器签名。core 被有意忽略:匹配断言不能扩张删除策略,
 * 否则一次词面误匹配会成为永久的新值压制。
 */
export function deletionTombstoneKeys(literal: string, _core?: AssertionCore | null): string[] {
  return literalTombstoneKeys(literal)
}

/** @deprecated 匹配断言不再贡献任何墓碑 key;保留空结果以兼容旧调用方。 */
export function matchedAssertionTombstoneKeys(_core: AssertionCore): string[] {
  return []
}
