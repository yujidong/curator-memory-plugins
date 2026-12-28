// rebuild-view.mjs — one-shot view rebuild under CURRENT store semantics (maintenance op).
// 用途:视图语义升级(如 F1 additive 门控、F4 seed 去重)后,把历史 curator_log
// 按新语义重放,治愈视图层的历史误压制/伪证据。日志(事实源)一字不改——
// 这正是事件溯源的自愈路径。用法:node rebuild-view.mjs [--dry]
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = process.env.CURATOR_HOME ?? join(homedir(), '.curator')
const STORE_PATH = process.env.CURATOR_STORE ?? join(HOME, 'store.db')
const DRY = process.argv.includes('--dry')

const lib = (p) => import(pathToFileURL(join(HERE, '..', 'vendor', 'curator-lib', p)).href)
const { SqliteCuratorStore } = await lib('store/sqlite-store.js')
const { SimpleScorer } = await lib('scoring/simple.js')
const { DEFAULT_CONFIG } = await lib('config.js')

const scorer = new SimpleScorer({ recencyHalfLifeMs: DEFAULT_CONFIG.scoring.llr.halfLifeMs })
const store = SqliteCuratorStore.open(STORE_PATH, {
  aggregate: (e) => scorer.aggregate(e),
  functionalPredicates: DEFAULT_CONFIG.governance.functionalPredicates, // A8:函数白名单;未声明=可加
})
const before = store.list()
const summary = {
  before: {
    total: before.length,
    superseded: before.filter((a) => a.status === 'superseded').length,
    revoked: before.filter((a) => a.status === 'revoked').length,
    evidence: before.reduce((n, a) => n + a.evidence.length, 0),
  },
}
if (DRY) {
  console.log(JSON.stringify({ ...summary, dry: true, note: 'dry 模式只读不重建' }, null, 2))
  store.close?.()
  process.exit(0)
}
store.rebuild()
const after = store.list()
summary.after = {
  total: after.length,
  superseded: after.filter((a) => a.status === 'superseded').length,
  revoked: after.filter((a) => a.status === 'revoked').length,
  evidence: after.reduce((n, a) => n + a.evidence.length, 0),
}
store.close?.()
console.log(JSON.stringify(summary, null, 2))
