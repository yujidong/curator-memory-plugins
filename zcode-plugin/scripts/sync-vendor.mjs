// sync-vendor.mjs — refresh the vendored curator core from ../dsh-plugin.
//   vendor/curator-lib  <- dsh-plugin/lib (run `pnpm --dir dsh-plugin build` first)
//   vendor/seeds        <- dsh-plugin/seeds
//   vendor/nli-sidecar  <- dsh-plugin/nli-sidecar/server.py
// The vendored copy keeps the marketplace install self-contained (the plugin
// directory is copied into the ZCode cache on install — a relative reference
// back to ../../plugin/lib would not survive the copy).
import { cpSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..', '..', 'dsh-plugin')
const VENDOR = join(HERE, '..', 'vendor')

const pairs = [
  [join(PLUGIN, 'lib'), join(VENDOR, 'curator-lib')],
  [join(PLUGIN, 'seeds'), join(VENDOR, 'seeds')],
  [join(PLUGIN, 'nli-sidecar', 'server.py'), join(VENDOR, 'nli-sidecar', 'server.py')],
]
for (const [src, dst] of pairs) {
  if (!existsSync(src)) {
    console.error(`missing source: ${src} (build plugin/ first)`)
    process.exit(1)
  }
  rmSync(dst, { recursive: true, force: true })
  mkdirSync(dirname(dst), { recursive: true })
  cpSync(src, dst, { recursive: true })
  console.log(`synced ${dst} <- ${src}`)
}
