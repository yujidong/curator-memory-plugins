// cli.mjs — governance & demo CLI over the embedded curator (v0.5).
// Works on any machine with Node ≥ 22.5 against the same ~/.curator store
// the hooks/servers write — for students and scripts, no MCP client needed.
//
//   node cli.mjs status
//   node cli.mjs search "gateway port"
//   node cli.mjs context "毕业设计项目"
//   node cli.mjs audit "gateway"
//   node cli.mjs revoke-content "forget the 8081 thing"        # dry-run plan
//   node cli.mjs revoke-content --yes "forget the 8081 thing"  # confirmed
//   node cli.mjs revoke --yes sess_abc123
//   node cli.mjs tombstone "gateway -> 8081"
//   node cli.mjs ingest --session s1 --seq 1 --text "..." [--cwd ...]
import { CuratorMemory } from './curator-embed.mjs'

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (f) => {
  const i = argv.indexOf(f)
  return i >= 0 ? argv[i + 1] : undefined
}
const positional = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--session' && argv[i - 1] !== '--seq' && argv[i - 1] !== '--text' && argv[i - 1] !== '--cwd' && !['--yes'].includes(a))
const mem = new CuratorMemory()

const cmd = positional[0] ?? 'status'
const arg = positional.slice(1).join(' ')

try {
  let r
  switch (cmd) {
    case 'status':
      r = await mem.status()
      break
    case 'search':
      r = await mem.search(arg || ' ')
      break
    case 'context':
      r = await mem.contextBlock(arg || ' ')
      console.log(r.block || '(no matching memory)')
      process.exit(0)
    case 'audit':
      r = await mem.audit(arg)
      break
    case 'revoke':
      r = await mem.revoke({ sessionId: arg, confirmed: has('--yes') })
      break
    case 'revoke-content':
    case 'revokeContent':
      r = await mem.revokeContent({ query: arg, confirmed: has('--yes') })
      break
    case 'tombstone':
      r = await mem.tombstone(arg)
      break
    case 'untombstone':
      r = await mem.untombstone(arg)
      break
    case 'ingest':
      r = await mem.ingest({
        sessionId: val('--session') ?? 'cli',
        seq: Number(val('--seq') ?? 1),
        text: val('--text') ?? '',
        cwd: val('--cwd'),
      })
      console.log(JSON.stringify(r))
      process.exit(0)
    default:
      console.error(`unknown command: ${cmd}`)
      process.exit(2)
  }
  console.log(r.text || JSON.stringify(r))
} finally {
  await mem.close()
}
