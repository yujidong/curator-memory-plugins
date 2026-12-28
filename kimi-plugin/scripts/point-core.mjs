// point-core.mjs — record where the core integration lives on this machine
// (the directory that holds mcp/curator-server.mjs and vendor/curator-lib), so the installed copy
// of this plugin — which Kimi Code places under its own managed/ directory — can still find it.
// Writes mcp/core.json (machine-local; not committed).
//
//   node scripts/point-core.mjs <core directory>
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const target = process.argv[2]
if (!target) throw new Error('usage: node scripts/point-core.mjs <core directory>')
const core = resolve(target)
for (const rel of ['mcp/curator-server.mjs', 'vendor/curator-lib/config.js']) {
  if (!existsSync(resolve(core, rel))) throw new Error(`not a curator core directory (no ${rel}): ${core}`)
}
const out = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'core.json')
writeFileSync(out, JSON.stringify({ core }, null, 1) + '\n')
console.log(`core directory recorded: ${out}`)
