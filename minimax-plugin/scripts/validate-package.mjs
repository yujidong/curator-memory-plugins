// validate-package.mjs — static check of a MiniMax Code local plugin package against the rules
// MiniMax Code documents for local plugins (its plugin-creator references local-plugin-v1.md and
// local-plugin-hooks.md): manifest fields, paths and package limits, the MCP file, the skill, the
// hook document and the scripts its commands run, and a look for anything that resembles a secret.
// Nothing is executed except `node --check` / `node --version`. Prints PASS/FAIL per check.
//
//   node scripts/validate-package.mjs [<package directory>]      (default: ../curator — the
//                                                              directory install.mjs copies)
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'SubagentStart', 'SubagentStop', 'Stop', 'PreCompact', 'PostCompact']
const CATEGORIES = ['Office', 'Studio', 'Design & Sites', 'Code', 'Business', 'Sales', 'Productivity', 'Tools', 'Science & Healthcare', 'Education', 'Other']
const MANIFEST_KEYS = ['$schema', 'schemaVersion', 'name', 'displayName', 'version', 'description', 'author', 'icon', 'darkIcon', 'category', 'exampleQueries', 'apps', 'mcpServers', 'skills', 'hooks', 'agents']
const NAME_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const IMAGE_MAGIC = { '.png': (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47, '.jpg': (b) => b[0] === 0xff && b[1] === 0xd8, '.jpeg': (b) => b[0] === 0xff && b[1] === 0xd8, '.webp': (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' }
const SECRET_RE = /(sk-[A-Za-z0-9_-]{16,})|(Bearer\s+[A-Za-z0-9._-]{16,})|((?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["'][^"'\s]{8,}["'])/i
const MAX = { entries: 2048, files: 1024, fileBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, pathBytes: 512, segmentBytes: 128, segments: 16 }

/** The duplicate keys of a JSON object text, as paths. A strict parser is not needed: JSON.parse has already accepted the text. */
function duplicateKeys(text) {
  const dups = []
  const stack = []
  let i = 0
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++ }
  const string = () => {
    let s = ''
    i++
    while (text[i] !== '"') {
      if (text[i] === '\\') { s += text[i] + text[i + 1]; i += 2 } else { s += text[i]; i++ }
    }
    i++
    return JSON.parse(`"${s}"`)
  }
  const value = () => {
    ws()
    const c = text[i]
    if (c === '{') {
      i++
      const here = { keys: new Set(), path: stack.length > 0 ? `${stack[stack.length - 1].path}.{}` : '{}' }
      stack.push(here)
      ws()
      if (text[i] === '}') { i++; stack.pop(); return }
      for (;;) {
        ws()
        const key = string()
        if (here.keys.has(key)) dups.push(`${stack.slice(0, -1).map((s) => s.path).join('')}${key}`)
        here.keys.add(key)
        ws()
        i++ // ':'
        value()
        ws()
        if (text[i] === ',') { i++; continue }
        i++ // '}'
        stack.pop()
        return
      }
    }
    if (c === '[') {
      i++
      ws()
      if (text[i] === ']') { i++; return }
      for (;;) {
        value()
        ws()
        if (text[i] === ',') { i++; continue }
        i++
        return
      }
    }
    if (c === '"') return string()
    while (i < text.length && !/[\s,}\]]/.test(text[i])) i++
  }
  value()
  return dups
}

/** Checks a package directory. Returns [{ok, label, detail?}]; prints nothing. */
export function validatePackage(dir) {
  const root = resolve(dir)
  const results = []
  const check = (ok, label, detail = '') => results.push({ ok: !!ok, label, ...(ok || detail === '' ? {} : { detail: String(detail).slice(0, 300) }) })

  // ---- walk -------------------------------------------------------------------------------
  const files = []
  const dirs = []
  const walk = (d, rel) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name)
      const r = rel === '' ? name : `${rel}/${name}`
      const st = lstatSync(full)
      if (st.isSymbolicLink()) { check(false, `no links in the package: ${r}`); continue }
      if (st.isDirectory()) {
        dirs.push(r)
        walk(full, r)
      } else if (st.isFile()) {
        files.push({ full, rel: r, size: st.size })
      } else {
        check(false, `only regular files and directories: ${r}`)
      }
    }
  }
  walk(root, '')
  const entries = [...files.map((f) => f.rel), ...dirs]
  check(entries.length <= MAX.entries, `at most ${MAX.entries} entries (${entries.length})`)
  check(files.length <= MAX.files, `at most ${MAX.files} files (${files.length})`)
  check(files.every((f) => f.size <= MAX.fileBytes), 'no file above 16 MiB')
  check(files.reduce((a, f) => a + f.size, 0) <= MAX.totalBytes, `at most 64 MiB in total (${files.reduce((a, f) => a + f.size, 0)} bytes)`)
  const lower = new Set()
  for (const p of entries) {
    const segs = p.split('/')
    const okPath = /^[\x20-\x7e]+$/.test(p) && Buffer.byteLength(p) <= MAX.pathBytes && segs.length <= MAX.segments && segs.every((s) => /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..' && !s.endsWith('.') && Buffer.byteLength(s) <= MAX.segmentBytes && !RESERVED_RE.test(s))
    check(okPath, `portable path: ${p}`)
    const key = p.toLowerCase()
    check(!lower.has(key), `no case-insensitive collision: ${p}`)
    lower.add(key)
  }
  const fileSet = new Set(files.map((f) => f.rel.toLowerCase()))
  for (const d of dirs) check(!fileSet.has(d.toLowerCase()), `a directory is not also a file: ${d}`)

  // ---- text files ---------------------------------------------------------------------------
  const textOf = new Map()
  for (const f of files) {
    if (!/\.(json|mjs|js|md|txt)$/.test(f.rel)) continue
    const buf = readFileSync(f.full)
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    } catch {
      check(false, `UTF-8 text: ${f.rel}`)
      continue
    }
    textOf.set(f.rel, text)
    check(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `no byte-order mark: ${f.rel}`)
    check(text.endsWith('\n'), `ends with a newline: ${f.rel}`)
    if (basename(f.rel) !== 'core.json') check(!SECRET_RE.test(text), `nothing that looks like a secret: ${f.rel}`, (text.match(SECRET_RE) ?? [''])[0].slice(0, 24))
  }
  const json = (rel) => {
    const text = textOf.get(rel)
    if (text === undefined) return undefined
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      check(false, `${rel} parses as JSON`, error?.message ?? error)
      return undefined
    }
    check(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), `${rel} is a JSON object`)
    const dups = duplicateKeys(text)
    check(dups.length === 0, `${rel} has no duplicate keys`, dups.join(', '))
    return parsed
  }

  // ---- manifest -----------------------------------------------------------------------------
  const manifestPath = '.minimax-plugin/plugin.json'
  const manifest = json(manifestPath)
  let hookDocs = []
  if (manifest === undefined) {
    check(false, 'the package has .minimax-plugin/plugin.json')
  } else {
    const unknown = Object.keys(manifest).filter((k) => !MANIFEST_KEYS.includes(k))
    check(unknown.length === 0, 'manifest has only documented fields', unknown.join(', '))
    check(manifest.schemaVersion === 1, 'schemaVersion is 1')
    check(typeof manifest.name === 'string' && NAME_RE.test(manifest.name), `name is a lowercase machine name (${manifest.name})`)
    check(manifest.name === basename(root), 'name equals the package directory name')
    check(typeof manifest.version === 'string' && SEMVER_RE.test(manifest.version), `version is SemVer (${manifest.version})`)
    check(manifest.displayName === undefined || (typeof manifest.displayName === 'string' && manifest.displayName.trim() !== '' && Buffer.byteLength(manifest.displayName) <= 1024), 'displayName, when given, is a short non-empty string')
    check(typeof manifest.description === 'string' && manifest.description.trim() !== '', 'description is a non-empty string')
    check(typeof manifest.author === 'string' && manifest.author.trim() !== '' && Buffer.byteLength(manifest.author) <= 1024, 'author is a non-empty string')
    check(CATEGORIES.includes(manifest.category), `category is one of the fixed list (${manifest.category})`)
    const queries = manifest.exampleQueries
    check(Array.isArray(queries) && queries.length <= 3 && queries.every((q) => typeof q === 'string' && q.trim() !== '' && q.length <= 4096), 'exampleQueries: 0–3 non-empty strings')
    check(['apps', 'mcpServers', 'skills'].every((k) => Array.isArray(manifest[k]) && manifest[k].every((x) => typeof x === 'string')), 'apps / mcpServers / skills are arrays of strings')
    check(['hooks', 'agents'].every((k) => manifest[k] === undefined || (Array.isArray(manifest[k]) && manifest[k].every((x) => typeof x === 'string'))), 'hooks / agents, when given, are arrays of strings')
    for (const iconField of ['icon', 'darkIcon']) {
      const ref = manifest[iconField]
      if (ref === undefined) { check(iconField === 'darkIcon', 'icon is given'); continue }
      const f = files.find((x) => x.rel === ref)
      const ext = (ref.match(/\.[^.]+$/) ?? [''])[0].toLowerCase()
      const magic = f !== undefined && (IMAGE_MAGIC[ext] ?? (() => false))(readFileSync(f.full).subarray(0, 12))
      check(f !== undefined && magic, `${iconField} is a package image whose bytes match its extension (${ref})`)
    }
    const refs = [...(manifest.apps ?? []), ...(manifest.mcpServers ?? []), ...(manifest.skills ?? []), ...(manifest.hooks ?? []), ...(manifest.agents ?? [])]
    for (const ref of refs) {
      const portable = !ref.startsWith('/') && !ref.includes('\\') && !ref.split('/').includes('..') && /^[A-Za-z0-9._/-]+$/.test(ref)
      check(portable && files.some((f) => f.rel === ref), `referenced file exists, as a portable relative path: ${ref}`)
    }
    for (const ref of manifest.skills ?? []) check(/^skills\/[a-z0-9._-]+\/SKILL\.md$/.test(ref), `skill reference has the form skills/<name>/SKILL.md: ${ref}`)
    for (const ref of manifest.mcpServers ?? []) check(ref.endsWith('.mcp.json'), `MCP reference ends in .mcp.json: ${ref}`)
    for (const ref of manifest.apps ?? []) check(ref.endsWith('.app.json'), `app reference ends in .app.json: ${ref}`)
    for (const ref of manifest.agents ?? []) check(/^agents\/[a-z][a-z0-9_-]*\.md$/.test(ref), `agent reference has the form agents/<name>.md: ${ref}`)
    hookDocs = manifest.hooks ?? []

    // ---- MCP files --------------------------------------------------------------------------
    let servers = 0
    for (const ref of manifest.mcpServers ?? []) {
      const doc = json(ref)
      if (doc === undefined) continue
      check(Object.keys(doc).every((k) => ['schemaVersion', 'mcpServers', '$schema'].includes(k)), `${ref}: only schemaVersion, mcpServers and $schema`)
      check(doc.schemaVersion === 1, `${ref}: schemaVersion is 1`)
      const names = Object.keys(doc.mcpServers ?? {})
      check(names.length > 0, `${ref}: at least one server`)
      for (const name of names) {
        servers++
        const server = doc.mcpServers[name]
        check(NAME_RE.test(name), `${ref}: server name is a lowercase machine name (${name})`)
        check(['stdio', 'streamable-http', 'sse'].includes(server?.type), `${ref}/${name}: transport is stdio, streamable-http or sse`)
        check(server !== null && typeof server === 'object' && Object.keys(server).every((k) => ['type', 'command', 'args', 'env', 'description', 'timeout', 'url', 'headers'].includes(k)), `${ref}/${name}: only documented fields (no auth, no credentials)`)
        if (server?.type === 'stdio') {
          check(typeof server.command === 'string' && server.command.trim() !== '' && !/[\\/]/.test(server.command), `${ref}/${name}: command is a bare executable name`)
          check(Array.isArray(server.args) && server.args.every((a) => typeof a === 'string'), `${ref}/${name}: args is an array of strings`)
          check(server.env === undefined || (server.env !== null && typeof server.env === 'object' && Object.values(server.env).every((v) => typeof v === 'string')), `${ref}/${name}: env is a string map`)
          for (const arg of server.args ?? []) if (arg.startsWith('./')) check(files.some((f) => f.rel === arg.slice(2)), `${ref}/${name}: package script exists (${arg})`)
        } else {
          check(typeof server.url === 'string' && /^https?:\/\//.test(server.url), `${ref}/${name}: a real http(s) URL`)
        }
        check(server.timeout === undefined || (Number.isInteger(server.timeout) && server.timeout > 0), `${ref}/${name}: timeout is a positive integer in milliseconds`)
      }
    }

    // ---- skills ------------------------------------------------------------------------------
    for (const ref of manifest.skills ?? []) {
      const text = textOf.get(ref)
      const fm = text === undefined ? null : text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
      const field = (k) => fm?.[1].match(new RegExp(`^${k}:\\s*(.+)$`, 'm'))?.[1]?.trim().replace(/^["']|["']$/g, '')
      check(fm !== null, `${ref}: starts with YAML front matter`)
      check(field('name') === ref.split('/')[1], `${ref}: front-matter name equals the directory name (${field('name')})`)
      check(typeof field('description') === 'string' && field('description') !== '', `${ref}: non-empty description`)
    }

    // ---- hook documents ---------------------------------------------------------------------
    let handlers = 0
    const scripts = new Set()
    for (const ref of hookDocs) {
      const doc = json(ref)
      if (doc === undefined) continue
      check(Object.keys(doc).every((k) => k === 'hooks'), `${ref}: only a "hooks" group`)
      for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
        check(EVENTS.includes(event), `${ref}: supported event (${event})`)
        if (!Array.isArray(groups)) { check(false, `${ref}/${event}: event groups are an array`); continue }
        for (const group of groups) {
          check(group !== null && typeof group === 'object' && Object.keys(group).every((k) => k === 'matcher' || k === 'hooks'), `${ref}/${event}: a group has only matcher and hooks`)
          if (group.matcher !== undefined) {
            const m = String(group.matcher)
            check(typeof group.matcher === 'string' && m.length <= 256 && !/\(\?<[=!]|\(\?<[A-Za-z]|\\[1-9]|\\k</.test(m), `${ref}/${event}: matcher is a short exact name or alternation, without look-around, backreferences or named groups`)
            if (['UserPromptSubmit', 'Stop'].includes(event)) check(group.matcher === undefined, `${ref}/${event}: no matcher (it would not filter)`)
          }
          check(Array.isArray(group.hooks) && group.hooks.length > 0, `${ref}/${event}: at least one handler`)
          for (const h of group.hooks ?? []) {
            handlers++
            check(h !== null && typeof h === 'object' && Object.keys(h).every((k) => ['type', 'command', 'commandWindows', 'name', 'timeout'].includes(k)), `${ref}/${event}: handler has only type, command, commandWindows, name, timeout`)
            check(h?.type === 'command', `${ref}/${event}: a synchronous command handler`)
            for (const cmd of [h?.command, h?.commandWindows].filter((c) => c !== undefined)) {
              const okCmd = typeof cmd === 'string' && cmd.trim() !== '' && !/[A-Za-z]:[\\/]/.test(cmd) && !/(?:^|\s)=?\//.test(cmd)
              check(okCmd, `${ref}/${event}: command is non-empty and carries no absolute path`, cmd)
              for (const m of String(cmd).matchAll(/\$\{PLUGIN_ROOT\}[\\/]+([^"\s]+)["\s]/g)) scripts.add(m[1].replace(/\\/g, '/'))
            }
            check(h?.timeout === undefined || (Number.isInteger(h.timeout) && h.timeout >= 1 && h.timeout <= 10), `${ref}/${event}: timeout is an integer from 1 to 10 seconds`)
            if (h?.name !== undefined) check(typeof h.name === 'string' && h.name.trim() !== '' && h.name.length <= 64, `${ref}/${event}: name is at most 64 characters`)
          }
        }
      }
    }
    check(handlers <= 64, `at most 64 handlers (${handlers})`)
    for (const script of scripts) {
      const f = files.find((x) => x.rel === script)
      check(f !== undefined, `hook script is in the package: ${script}`)
      if (f !== undefined && /\.mjs$/.test(f.rel)) {
        try {
          execFileSync(process.execPath, ['--check', f.full], { stdio: 'pipe' })
          check(true, `node --check: ${script}`)
        } catch (error) {
          check(false, `node --check: ${script}`, String(error?.stderr ?? error?.message ?? error).slice(0, 200))
        }
      }
    }
    try {
      const version = execFileSync('node', ['--version'], { stdio: 'pipe', shell: process.platform === 'win32' }).toString().trim()
      check(/^v\d+/.test(version), `"node" resolves on PATH (${version})`)
    } catch (error) {
      check(false, '"node" resolves on PATH', error?.message ?? error)
    }
    check((manifest.apps ?? []).length + servers + (manifest.skills ?? []).length + (manifest.agents ?? []).length + handlers > 0, 'at least one capability')
  }
  return results
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ?? fileURLToPath(new URL('../curator', import.meta.url))
  const results = validatePackage(dir)
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.label}${!r.ok && r.detail ? `\n       ${r.detail}` : ''}`)
  const failed = results.filter((r) => !r.ok).length
  console.log(`\n${results.length - failed}/${results.length} checks passed`)
  process.exit(failed > 0 ? 1 : 0)
}
