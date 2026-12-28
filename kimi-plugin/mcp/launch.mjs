// launch.mjs — starts the curator MCP server for Kimi Code from the core integration directory
// (mcp/curator-server.mjs of the ZCode integration; this plugin keeps no copy of it). The only
// thing it adds is the store location: Kimi Code has a curator store of its own, never the one
// ZCode or dsh writes to. CURATOR_CORE / CURATOR_HOME / CURATOR_STORE override, as everywhere.
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { CORE, HOME } from '../hooks/_lib.mjs'

process.env.CURATOR_HOME = HOME
await import(pathToFileURL(join(CORE, 'mcp', 'curator-server.mjs')).href)
