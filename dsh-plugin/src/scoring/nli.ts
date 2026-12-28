// NliBackend —— NLI 观测后端接口。宿主二选一(P0 spike 定,架构 §4.3):
//   onnx: onnxruntime-node 进程内(模型导出 ONNX,量化版本冻结)
//   sidecar: Python HTTP sidecar 加载 HF 原模型(与 DEG 数值完全同源)
export interface NliProbs {
  contradict: number
  neutral: number
  entail: number
}

export interface NliBackend {
  /** 模型 id,冻结入 config(仪器纪律) */
  readonly modelId: string
  /** premise = 新证据文本;hypotheses = 断言 text 列表(批量) */
  probs(premise: string, hypotheses: string[]): Promise<NliProbs[]>
}

/**
 * DEG 移植陷阱:标定脚本读 prob[2] 为 entail,运行时读 probs[1] 为 entail(两处不一致)。
 * curator 统一策略:初始化时解析一次模型的 id↔label 映射 → labelIndex,
 * 标定与推理全链路都经本函数构造 NliProbs,禁止裸读数组下标。
 */
export function toNliProbs(
  raw: readonly number[],
  labelIndex: { entail: number; neutral: number; contradict: number },
): NliProbs {
  return {
    entail: raw[labelIndex.entail],
    neutral: raw[labelIndex.neutral],
    contradict: raw[labelIndex.contradict],
  }
}
