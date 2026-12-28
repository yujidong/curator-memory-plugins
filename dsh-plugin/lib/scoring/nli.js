/**
 * DEG 移植陷阱:标定脚本读 prob[2] 为 entail,运行时读 probs[1] 为 entail(两处不一致)。
 * curator 统一策略:初始化时解析一次模型的 id↔label 映射 → labelIndex,
 * 标定与推理全链路都经本函数构造 NliProbs,禁止裸读数组下标。
 */
export function toNliProbs(raw, labelIndex) {
    return {
        entail: raw[labelIndex.entail],
        neutral: raw[labelIndex.neutral],
        contradict: raw[labelIndex.contradict],
    };
}
