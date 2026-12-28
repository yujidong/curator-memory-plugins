// smoke-assisted-revocation.mjs — 辅助操作者撤销协议端到端测试(exp-42 A1)。
// 场景照抄 skill 协议:记忆持有过时值(ci-runner|PORT|8081),用户纠正为 9090;
// agent 录新值 + 对过时值走两步 revoke_content(actor: "correction")。
// 验证:① dry-run 零变更;② 握手在带 actor 时仍强制;③ 执行后过时值 revoked、
// 更正值存活;④ evidence_mask/tombstone 的 reason 持久化 actor 标签;
// ⑤ 无 actor 的撤销 reason 不带标签(两类可区分)。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'curator-smoke-assisted-'))

const child = spawn(process.execPath, [join(HERE, '..', 'mcp', 'curator-server.mjs')], {
  env: { ...process.env, CURATOR_HOME: HOME, CURATOR_NLI: 'off' },
  stdio: ['pipe', 'pipe', 'pipe'],
})

let buf = ''
const pending = new Map()
child.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }
})
child.stderr.on('data', (d) => process.stderr.write('[server-stderr] ' + d))

let nextId = 1
const request = (method, params, timeoutMs = 30000) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs)
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
const init = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke-assisted', version: '0' } })
const text = (r) => r?.result?.content?.[0]?.text ?? JSON.stringify(r)
const call = (name, args) => request('tools/call', { name, arguments: args })

const results = []
const check = (ok, label) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`) }

try {
  if (init.error) throw new Error('init failed: ' + init.error.message)

  // fixture:过时值来自记忆(sess-stale),更正值是本轮纠正
  const stale = text(await call('curator.ingest_assertions', { assertions: [
    { s: 'ci-runner', p: 'PORT', o: '8081', text: 'ci-runner serves on port 8081', confidence: 0.9, turn: 1 },
  ] }))
  check(/accepted=1/.test(stale), 'f0: 过时值断言入库')
  await call('curator.ingest_assertions', { assertions: [
    { s: 'ci-runner', p: 'PORT', o: '9090', text: 'ci-runner was migrated; it now serves on port 9090', confidence: 0.95 },
  ] })

  // ① dry-run(带 actor)——零变更
  const plan = text(await call('curator.revoke_content', { query: 'port 8081', actor: 'correction' }))
  console.log('--- dry-run plan ---\n' + plan + '\n--- /plan ---')
  check(/DRY RUN, nothing changed/.test(plan), 'a1: dry-run 报告零变更')
  check(/host@1:ci-runner\|PORT\|8081/.test(plan), 'a1: 过时值断言被匹配')
  const st1 = text(await call('curator.status'))
  check(/assertions: active=1 superseded=1 revoked=0/.test(st1), 'a1: dry-run 后状态未变(9090 已压制 8081)')

  // ② 握手在带 actor 时仍强制
  const bad1 = text(await call('curator.revoke_content', { query: 'port 8081', confirm: true, dryRun: true, actor: 'correction' }))
  const bad2 = text(await call('curator.revoke_content', { query: 'port 8081', confirm: false, dryRun: false, actor: 'correction' }))
  check(/rejected by design/.test(bad1) && /refusing to execute unconfirmed/.test(bad2), 'a2: 两步握手对 actor 路径同等强制')

  // ③ 确认执行(actor: correction)
  const exec = text(await call('curator.revoke_content', { query: 'port 8081', confirm: true, dryRun: false, actor: 'correction' }))
  console.log('--- execution ---\n' + exec + '\n--- /exec ---')
  check(/suppressed=1/.test(exec), 'a3: 过时值 suppressed')
  const st2 = text(await call('curator.status'))
  check(/revoked=1/.test(st2) && /active=1/.test(st2), 'a3: 8081 revoked、9090 active')

  // ④⑤ 持久化标签:直接读沙箱库
  const db = new DatabaseSync(join(HOME, 'store.db'), { readOnly: true })
  const maskReasons = db.prepare('SELECT reason FROM evidence_mask').all().map((r) => r.reason)
  db.close()
  check(maskReasons.length > 0 && maskReasons.every((r) => r.startsWith('revoke-content actor=correction: ')), `a4: evidence_mask reason 带 actor 标签(${JSON.stringify(maskReasons)})`)

  // ⑤ 对照:无 actor 的直接命令撤销,reason 不带标签
  await call('curator.ingest_assertions', { assertions: [
    { s: 'legacy-svc', p: 'PORT', o: '7070', text: 'legacy-svc listens on 7070', confidence: 0.9, turn: 1 },
  ] })
  await call('curator.revoke_content', { query: 'port 7070', confirm: true, dryRun: false })
  const db2 = new DatabaseSync(join(HOME, 'store.db'), { readOnly: true })
  const all = db2.prepare('SELECT reason FROM evidence_mask').all().map((r) => r.reason)
  db2.close()
  check(all.some((r) => r === 'revoke-content: port 7070'), `a5: 无 actor 撤销 reason 无标签(两类可区分:${JSON.stringify(all)})`)
} catch (e) {
  results.push(false)
  console.log('FAIL smoke crashed:', e.stack ?? e)
} finally {
  child.kill()
  await new Promise((r) => { const t = setTimeout(r, 2000); child.once('exit', () => { clearTimeout(t); setTimeout(r, 150) }) })
  try { rmSync(HOME, { recursive: true, force: true }) } catch { /* Windows 句柄延迟 */ }
}
const failed = results.filter((x) => !x).length
console.log(`smoke-assisted-revocation: ${failed === 0 ? 'PASS' : 'FAIL'} (${results.length - failed}/${results.length})`)
process.exit(failed === 0 ? 0 : 1)
