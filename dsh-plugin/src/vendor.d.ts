// 宿主运行时依赖的环境声明(类型检查用;运行时经 profile 的 healed
// profiles/node_modules 回退解析到宿主安装,见 index.ts 头注)。
// 契约对照 dsh packages/llm/llm 的 createUserMessage 与 time-context 的调用样例;
// 上游升级时此处随 pin 核对(冻结纪律)。
declare module '@deepseek-ai/dsh-llm' {
  export interface PluginMessageSource {
    kind: `plugin:${string}`
    plugin: string
    form: string
    sections: Array<{ name: string; text: string }>
  }
  export function createUserMessage(input: {
    content: ReadonlyArray<{ type: 'text'; text: string }>
    source: PluginMessageSource
  }): unknown
}

// A13:schemastery 最小类型面(Config schema 用;运行时 healed fallback 解析)
declare module '@deepseek-ai/schemastery' {
  interface ZType<T> {
    default(v: T): ZType<T>
    description(s: string): ZType<T>
  }
  const z: {
    object(shape: Record<string, unknown>): ZType<Record<string, unknown>>
    string(): ZType<string>
    number(): ZType<number>
    boolean(): ZType<boolean>
    union<T extends readonly string[]>(options: T): ZType<T[number]>
  }
  export default z
}
