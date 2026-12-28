// install.mjs — put the curator plugin and the selected core into MiniMax Code's local plugin
// directory (<data dir>/plugins/curator/), so the installed copy is self-contained.
// MiniMax Code scans that directory by itself; a plugin it finds there is enabled by default.
//
//   node scripts/install.mjs [--core=<core directory>] [--data-dir=<directory>] [--force] [--dry-run]
//
// --data-dir defaults to MINIMAX_DATA_DIR, then MAVIS_DATA_DIR, then ~/.minimax — the default
// data directory of the desktop app. (A profile has its own, `~/.minimax-<profile>`: pass it.)
// --core defaults to what scripts/point-core.mjs recorded. The only thing this script ever
// creates or replaces is <data dir>/plugins/curator; with --force the copy it replaces is kept
// under the curator home (~/.curator-minimax/backup/), not deleted.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { validatePackage } from './validate-package.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const flag = (name) => process.argv.includes(`--${name}`)
const fail = (message) => {
  console.error(`install: ${message}`)
  process.exit(1)
}

const SRC = resolve(HERE, '..', 'curator')
const NAME = JSON.parse(readFileSync(join(SRC, '.minimax-plugin', 'plugin.json'), 'utf8')).name
const dataDir = resolve(arg('data-dir') ?? process.env.MINIMAX_DATA_DIR ?? process.env.MAVIS_DATA_DIR ?? join(homedir(), '.minimax'))
if (!existsSync(dataDir) || !statSync(dataDir).isDirectory()) fail(`not a directory: ${dataDir} (pass --data-dir, or set MINIMAX_DATA_DIR)`)
const isCore = (dir) => ['mcp/curator-server.mjs', 'vendor/curator-lib/config.js', 'vendor/curator-lib/store/sqlite-store.js', 'vendor/curator-lib/inject/pre-step.js'].every((rel) => existsSync(join(dir, rel)))
const recorded = existsSync(join(SRC, 'mcp', 'core.json')) ? JSON.parse(readFileSync(join(SRC, 'mcp', 'core.json'), 'utf8')).core : undefined
const core = resolve(arg('core') ?? recorded ?? '')
if (!isCore(core)) fail(`where is the core? pass --core=<directory with mcp/curator-server.mjs and vendor/curator-lib> (or run scripts/point-core.mjs first)`)

const statics = validatePackage(SRC)
const broken = statics.filter((r) => !r.ok)
if (broken.length > 0) fail(`the package does not pass its own static check:\n  ${broken.map((r) => r.label).join('\n  ')}`)

const pluginsDir = join(dataDir, 'plugins')
const target = join(pluginsDir, NAME)
const bundledCore = join(target, 'core')
const walk = (dir, base = dir, out = []) => {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, base, out)
    else out.push(full.slice(base.length + 1).replace(/\\/g, '/'))
  }
  return out
}
/** Are two copies of the package the same files (core.json included)? */
const same = (a, b) => {
  const fa = walk(a)
  const fb = walk(b)
  return fa.length === fb.length && fa.every((f, i) => f === fb[i] && readFileSync(join(a, f)).equals(readFileSync(join(b, f))))
}

const plan = [`data directory : ${dataDir}`, `plugin copy    : ${target}`, `core source   : ${core}`, `bundled core  : ${bundledCore}`]
if (existsSync(target)) {
  const manifest = join(target, '.minimax-plugin', 'plugin.json')
  if (!existsSync(manifest) || JSON.parse(readFileSync(manifest, 'utf8')).name !== NAME) fail(`${target} exists and is not a copy of this plugin; nothing was changed`)
  // the copy on disk against the package and the core pointer this install would write
  const current = existsSync(join(target, 'mcp', 'core.json')) ? JSON.parse(readFileSync(join(target, 'mcp', 'core.json'), 'utf8')).core : null
  const files = walk(SRC).filter((f) => f !== 'mcp/core.json')
  const installedFiles = walk(target).filter((f) => f !== 'mcp/core.json' && !f.startsWith('core/'))
  const identical = current === bundledCore && isCore(bundledCore) && files.length === installedFiles.length && files.every((f) => existsSync(join(target, f)) && readFileSync(join(SRC, f)).equals(readFileSync(join(target, f))))
  if (identical) {
    console.log(plan.join('\n') + '\n\nalready installed, same files: nothing to do')
    process.exit(0)
  }
  if (!flag('force')) fail(`${target} holds a different copy; pass --force to replace it (the old copy is kept under ~/.curator-minimax/backup)`)
  plan.push(`replaces       : the copy already in ${target}`)
}
console.log(plan.join('\n') + '\n')

const install = () => {
  if (!existsSync(pluginsDir)) mkdirSync(pluginsDir)
  if (existsSync(target)) {
    const backupRoot = join(process.env.CURATOR_HOME ?? join(homedir(), '.curator-minimax'), 'backup')
    mkdirSync(backupRoot, { recursive: true })
    const backup = join(backupRoot, `plugin-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    renameSync(target, backup)
    console.log(`previous copy kept at ${backup}`)
  }
  cpSync(SRC, target, { recursive: true })
  mkdirSync(join(target, 'core', 'mcp'), { recursive: true })
  cpSync(join(core, 'mcp', 'curator-server.mjs'), join(target, 'core', 'mcp', 'curator-server.mjs'))
  cpSync(join(core, 'vendor'), join(target, 'core', 'vendor'), { recursive: true })
  writeFileSync(join(target, 'mcp', 'core.json'), JSON.stringify({ core: bundledCore }, null, 1) + '\n')
  const after = validatePackage(target)
  const bad = after.filter((r) => !r.ok)
  console.log(`copied ${walk(target).length} files to ${target}`)
  console.log(`installed copy: ${after.length - bad.length}/${after.length} static checks passed${bad.length > 0 ? `\n  FAILED: ${bad.map((r) => r.label).join('; ')}` : ''}`)
  console.log('\nMiniMax Code picks the plugin up by scanning that directory (no restart needed according to its documentation);')
  console.log('it takes effect in new conversations. To remove it: delete that directory (the store and logs under')
  console.log(`${process.env.CURATOR_HOME ?? join(homedir(), '.curator-minimax')} can be deleted separately).`)
  process.exit(bad.length > 0 ? 1 : 0)
}

if (flag('dry-run')) console.log('dry run: nothing was written')
else install()
