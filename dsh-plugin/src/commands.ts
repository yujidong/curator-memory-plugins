// /curator 用户命令(对照 command-feedback 的注册模式):status/audit/revoke/tombstone。
// 纯文本输出,全部复用 tools.ts 的 CuratorTooling(模型工具与用户命令同一份治理逻辑)。
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import type { CuratorTooling } from './tools.ts'

/** ctx.commands 的最小形状(完整类型属宿主) */
export interface CommandsContextLike {
  commands: { register(def: CommandDefinition): unknown }
}

const USAGE =
  'usage: /curator status | /curator audit <subject> | /curator revoke <sessionId> [turn] | ' +
  '/curator tombstone <literal> [reason] — 内容级撤销走模型工具的 dry-run→confirm 两步(curator_revoke_content)'

/** 执行一条 /curator 命令文本(不含前导斜杠),命令注册与 prompt 拦截两面共用。 */
export async function runCuratorCommand(input: string, tooling: CuratorTooling): Promise<CommandResult> {
  const sp = input.indexOf(' ')
  const sub = (sp === -1 ? input : input.slice(0, sp)).toLowerCase()
  const rest = sp === -1 ? '' : input.slice(sp + 1).trim()
  try {
    switch (sub) {
      case 'status':
      case '':
        return { kind: 'success', text: tooling.status() }
      case 'audit':
        if (rest.length === 0) return { kind: 'error', text: `audit 需要 subject。${USAGE}` }
        return { kind: 'success', text: tooling.audit(rest) }
      case 'revoke': {
        // /curator revoke <sessionId> [turn] —— 整 turn 语义(内容级撤销走模型工具两步流程)
        const parts = rest.split(/\s+/).filter((x) => x.length > 0)
        const sessionId = parts[0] ?? ''
        if (sessionId.length === 0) return { kind: 'error', text: `revoke 需要 sessionId。${USAGE}` }
        const turn = parts[1] !== undefined ? Number.parseInt(parts[1], 10) : undefined
        if (parts[1] !== undefined && !Number.isInteger(turn)) {
          return { kind: 'error', text: `turn 必须是非负整数。${USAGE}` }
        }
        return { kind: 'success', text: tooling.revokeSource(sessionId, turn) }
      }
      case 'tombstone': {
        if (rest.length === 0) return { kind: 'error', text: `tombstone 需要 literal。${USAGE}` }
        const parts = rest.split(/\s+/)
        const literal = parts[0]
        const reason = parts.length > 1 ? parts.slice(1).join(' ') : undefined
        return { kind: 'success', text: tooling.tombstone(literal, reason) }
      }
      default:
        return { kind: 'error', text: `未知子命令 "${sub}"。${USAGE}` }
    }
  } catch (error) {
    return { kind: 'error', text: `curator: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export function registerCuratorCommands(ctx: CommandsContextLike, tooling: CuratorTooling): void {
  ctx.commands.register({
    name: 'curator',
    description: 'curator 记忆:status / audit / revoke / tombstone',
    input: { hint: '<status|audit|revoke|tombstone> …' },
    handler: async (invocation): Promise<CommandResult> => runCuratorCommand(invocation.rawInput.trim(), tooling),
  })
}
