import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const INSTALLER = join(HERE, 'install-kimi.mjs')
const HOME = mkdtempSync(join(tmpdir(), 'curator-kimi-install-smoke-'))
const KIMI_HOME = join(HOME, 'kimi')
const CORE = join(HERE, '..', '..', 'zcode-plugin')
let busy
try {
  mkdirSync(join(KIMI_HOME, 'plugins', 'managed'), { recursive: true })
  const install = () => spawnSync(process.execPath, [INSTALLER, `--core=${CORE}`], {
    env: { ...process.env, KIMI_CODE_HOME: KIMI_HOME },
    encoding: 'utf8',
  })
  const managed = join(KIMI_HOME, 'plugins', 'managed', 'curator')
  const first = install()
  if (first.status !== 0) throw new Error(`first install failed: ${first.stderr || first.stdout}`)
  busy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: managed, stdio: 'ignore' })
  const second = install()
  if (second.status !== 0) throw new Error(`online update failed while the host occupied the plugin directory: ${second.stderr || second.stdout}`)
  const result = JSON.parse(second.stdout)
  if (!result.updated || !result.coreBundled || !existsSync(join(managed, 'core', 'mcp', 'curator-server.mjs'))) {
    throw new Error(`incomplete online update: ${second.stdout}`)
  }
  const backups = readdirSync(join(KIMI_HOME, 'plugins', 'backups'))
  if (!backups.some((name) => name.startsWith('curator-'))) throw new Error('online update did not preserve the previous plugin copy')
  console.log('PASS online update succeeds while the host occupies the plugin directory')
  console.log('PASS the previous plugin copy and the bundled core are preserved')
} finally {
  if (busy) {
    busy.kill()
    await new Promise((resolve) => busy.once('exit', resolve))
  }
  rmSync(HOME, { recursive: true, force: true })
}
