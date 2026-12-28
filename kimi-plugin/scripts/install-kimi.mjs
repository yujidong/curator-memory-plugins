// install-kimi.mjs — put this plugin into Kimi Code the way its own /plugins install does (read
// from its program, 0.29.1): copy the directory into <Kimi Code home>/plugins/managed/<id>/ through
// a staging directory, then add a record {id, root, source: "local-path", enabled, installedAt,
// updatedAt, originalSource} to plugins/installed.json. The registry is backed up beside itself
// first and rewritten atomically; its existing entries come out byte for byte (the program
// serialises the file with two-space indentation and no trailing newline, and so does this).
// Nothing else of Kimi Code is touched.
//
//   node scripts/install-kimi.mjs             install, or update an earlier copy of this plugin
//   node scripts/install-kimi.mjs --remove    undo: drop the record and the managed copy (the
//                                             store under ~/.curator-kimi is kept)
//   node scripts/install-kimi.mjs --check     only report what is installed
//
// A running Kimi Code reads the registry when it starts and on /reload: run /reload (or start a
// new session) after installing. The managed copy includes the selected core, so it does not
// depend on the source checkout afterward.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const KIMI_HOME = process.env.KIMI_CODE_HOME ? resolve(process.env.KIMI_CODE_HOME) : join(homedir(), '.kimi-code')
const PLUGINS = join(KIMI_HOME, 'plugins')
const REGISTRY = join(PLUGINS, 'installed.json')
const mode = process.argv.includes('--remove') ? 'remove' : process.argv.includes('--check') ? 'check' : 'install'
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)

const manifest = JSON.parse(readFileSync(join(HERE, 'kimi.plugin.json'), 'utf8'))
const id = manifest.name
if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new Error(`the manifest name "${id}" is not a valid Kimi Code plugin id`)
const managed = join(PLUGINS, 'managed', id)

const readRegistry = () => (existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, 'utf8')) : { version: 1, plugins: [] })
if (!Array.isArray(readRegistry().plugins)) throw new Error(`${REGISTRY} is not a Kimi Code plugin registry`)
const writeRegistry = (data) => {
  const tmp = `${REGISTRY}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, REGISTRY)
}
const backup = () => {
  if (!existsSync(REGISTRY)) return null
  const target = `${REGISTRY}.pre-${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`
  cpSync(REGISTRY, target)
  return target
}

if (mode === 'check') {
  const entry = readRegistry().plugins.find((p) => p.id === id)
  if (!entry) {
    console.log(JSON.stringify({ id, installed: false, registry: REGISTRY }))
    process.exit(0)
  }
  const installedManifest = existsSync(join(entry.root, 'kimi.plugin.json')) ? JSON.parse(readFileSync(join(entry.root, 'kimi.plugin.json'), 'utf8')) : null
  console.log(JSON.stringify({ id, installed: true, enabled: entry.enabled, source: entry.source, version: installedManifest?.version ?? null, thisVersion: manifest.version, root: entry.root, installedAt: entry.installedAt, updatedAt: entry.updatedAt, originalSource: entry.originalSource }))
} else if (mode === 'remove') {
  const data = readRegistry()
  const before = data.plugins.length
  data.plugins = data.plugins.filter((p) => p.id !== id)
  if (data.plugins.length === before) {
    console.log(JSON.stringify({ id, removed: false, reason: 'not in the registry' }))
    process.exit(0)
  }
  const kept = backup()
  writeRegistry(data)
  rmSync(managed, { recursive: true, force: true })
  console.log(JSON.stringify({ id, removed: true, registryBackup: kept, managedCopyRemoved: !existsSync(managed), storeKept: join(homedir(), '.curator-kimi') }))
} else {
  const recorded = existsSync(join(HERE, 'mcp', 'core.json')) ? JSON.parse(readFileSync(join(HERE, 'mcp', 'core.json'), 'utf8')).core : undefined
  const core = resolve(arg('core') ?? process.env.CURATOR_CORE ?? recorded ?? join(HERE, '..', 'zcode-plugin'))
  for (const rel of ['mcp/curator-server.mjs', 'vendor/curator-lib/config.js', 'vendor/curator-lib/store/sqlite-store.js', 'vendor/curator-lib/inject/pre-step.js']) {
    if (!existsSync(join(core, rel))) throw new Error(`not a curator core directory (no ${rel}): ${core}`)
  }
  if (!existsSync(PLUGINS)) throw new Error(`${PLUGINS} does not exist: is ${KIMI_HOME} Kimi Code's home directory? (set KIMI_CODE_HOME)`)
  const sourceRoot = realpathSync(HERE)
  const staging = mkdtempSync(join(PLUGINS, 'managed', `${id}-`))
  let pluginBackup = null
  try {
    cpSync(sourceRoot, staging, { recursive: true })
    mkdirSync(join(staging, 'core', 'mcp'), { recursive: true })
    cpSync(join(core, 'mcp', 'curator-server.mjs'), join(staging, 'core', 'mcp', 'curator-server.mjs'))
    cpSync(join(core, 'vendor'), join(staging, 'core', 'vendor'), { recursive: true })
    writeFileSync(join(staging, 'mcp', 'core.json'), JSON.stringify({ core: join(managed, 'core') }, null, 1) + '\n')
    if (existsSync(managed)) {
      pluginBackup = join(PLUGINS, 'backups', `${id}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
      cpSync(managed, pluginBackup, { recursive: true })
      cpSync(staging, managed, { recursive: true })
      rmSync(staging, { recursive: true, force: true })
    } else {
      renameSync(staging, managed)
    }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
  const root = realpathSync(managed)
  // the record
  const data = readRegistry()
  const existing = data.plugins.find((p) => p.id === id)
  const now = new Date().toISOString()
  const record = { id, root, source: 'local-path', enabled: existing?.enabled ?? true, installedAt: existing?.installedAt ?? now, updatedAt: now, originalSource: sourceRoot }
  data.plugins = existing ? data.plugins.map((p) => (p.id === id ? record : p)) : [...data.plugins, record]
  const kept = backup()
  writeRegistry(data)
  const count = (dir) => readdirSync(dir, { withFileTypes: true }).reduce((n, entry) => n + (entry.isDirectory() ? count(join(dir, entry.name)) : 1), 0)
  console.log(JSON.stringify({ id, installed: true, updated: !!existing, version: manifest.version, root, registryBackup: kept, pluginBackup, files: count(managed), coreRecorded: existsSync(join(root, 'mcp', 'core.json')), coreBundled: existsSync(join(root, 'core', 'vendor', 'curator-lib', 'store', 'sqlite-store.js')), pluginsInRegistry: data.plugins.length }))
}
