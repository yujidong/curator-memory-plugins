import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
export const PRIVATE_POLICY_PATH_ENV = 'CURATOR_PRIVATE_POLICY_PATH';
export const PRIVATE_POLICY_SHA256_ENV = 'CURATOR_PRIVATE_POLICY_SHA256';
const PRIVATE_POLICY_MAX_BYTES = 64 * 1024;
/**
 * 外部私有策略的不可用最安全结果:内容规则 ^ 匹配包括空串在内的所有文本,
 * 因此缺失/损坏策略时所有采集均拒绝。空路径项仅作额外防护,不单独依赖其返回值。
 */
export function unavailableExternalPrivatePolicy() {
    return { pathDenylist: [''], contentDenylist: ['^'] };
}
/**
 * 策略是否处于"不可用 = 全拒"状态。只回答是否可用——不带路径、规则内容或 hash(README:策略值不进
 * 会话与日志)。缺省 fail-closed 是对的,但必须**可见**:2026-12-03 起 dsh 侧的入库全部被丢弃
 * (进程计数 accepted=0;最可能就是这个缺省全拒),而工具只回"被管线丢弃",status 不说原因。
 */
export function isDenyAllExternalPrivatePolicy(policy) {
    return policy.contentDenylist.includes('^') && policy.pathDenylist.includes('');
}
function validPolicyEntries(value, allowEmpty) {
    if (!Array.isArray(value) || value.length > 1024 || (!allowEmpty && value.length === 0))
        return false;
    return value.every((entry) => typeof entry === 'string'
        && entry.length > 0 && entry.length <= 256 && entry.trim() === entry && !entry.includes('\u0000'));
}
/** 只返回已验证规则;所有异常均折叠为 deny-all,错误消息不带文件路径或策略值。 */
export function loadExternalPrivatePolicy(options = {}) {
    try {
        const filePath = options.filePath ?? '';
        const expectedSha256 = options.expectedSha256?.toLowerCase() ?? '';
        if (!isAbsolute(filePath) || !/^[0-9a-f]{64}$/.test(expectedSha256))
            return unavailableExternalPrivatePolicy();
        const info = lstatSync(filePath);
        if (!info.isFile() || info.isSymbolicLink() || statSync(filePath).size > PRIVATE_POLICY_MAX_BYTES) {
            return unavailableExternalPrivatePolicy();
        }
        const bytes = readFileSync(filePath);
        if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256)
            return unavailableExternalPrivatePolicy();
        const parsed = JSON.parse(bytes.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return unavailableExternalPrivatePolicy();
        if (Object.keys(parsed).sort().join(',') !== 'contentDenylist,pathDenylist,schemaVersion') {
            return unavailableExternalPrivatePolicy();
        }
        if (parsed.schemaVersion !== 1
            || !validPolicyEntries(parsed.pathDenylist, false)
            || !validPolicyEntries(parsed.contentDenylist, true))
            return unavailableExternalPrivatePolicy();
        for (const pattern of parsed.contentDenylist)
            new RegExp(pattern, 'i');
        return { pathDenylist: [...parsed.pathDenylist], contentDenylist: [...parsed.contentDenylist] };
    }
    catch {
        return unavailableExternalPrivatePolicy();
    }
}
export function loadExternalPrivatePolicyFromEnvironment(env = process.env) {
    return loadExternalPrivatePolicy({
        filePath: env[PRIVATE_POLICY_PATH_ENV],
        expectedSha256: env[PRIVATE_POLICY_SHA256_ENV],
    });
}
export const DEFAULT_CONFIG = {
    memory: { mode: 'curator' },
    extract: {
        backend: 'seed',
        llm: { url: 'http://127.0.0.1:8002/v1', model: 'qa-answer-qwen3-4b' },
    },
    scoring: {
        // P1 用 simple(LLR 需 NLI 宿主 + 标定集,P2 接入);引擎切换即 H2 消融
        engine: 'simple',
        contradictionThreshold: 3.0,
        llr: {
            clip: 5.0,
            minPi: 0.1,
            topK: 2,
            sigmaVp: 1.17, // DEG 标定值占位;curator 标定集产出后覆盖并冻结
            sigmaRp: 4.36,
            wPrior: 1.0,
            halfLifeMs: 14 * 24 * 3600 * 1000, // 两周半衰,日用尺度
            nliModel: 'cross-encoder/nli-deberta-v3-large', // 与 DEG 同源,保证迁移可比
            nliHost: 'sidecar',
            nliSidecarUrl: 'http://127.0.0.1:8765',
            obsKind: 'diff-lex',
            fusionW: 1.0,
            minCalibrationD: 2.0,
            dedupMode: 'off',
        },
        nli: {
            mode: 'sidecar',
            url: 'http://127.0.0.1:8765',
            port: 8765,
            device: 'cpu',
            pythonPath: 'python',
            strict: false,
        },
    },
    provenance: { enabled: true },
    // A8 缺省翻转:未声明=可加。v0.6(2026-11-19)补值谓词:LAUNCH_CMD/UPDATED_WITH/
    // STATUS/PAPER_BUILD_STATUS 属于"同 (s,p) 至多一真值"的更新语义(实测并存旧值混淆:
    // dsh 启动命令 0.2.0 与 0.2.1 同 active);仍保持白名单制,叙事谓词(HAS_*/MILESTONE_DONE/
    // HAS_FINDING 等)可加不变。DEV_PORT/CACHE_BACKEND/LOGS_TO 同为单值配置项,
    // 纳入函数谓词,避免旧值与新值被误当作可加事实并存。
    governance: { tombstones: false, correctionPairs: [], functionalPredicates: ['USES_*', 'USES', 'PORT', 'PORT_*', 'DEV_PORT', 'CACHE_BACKEND', 'LOGS_TO', 'VERSION', 'VERSION_*', 'RUNS_ON', 'RUNS_ON_*', 'RUNS_WITH', 'LISTENS_ON', 'HOSTS_AT', 'PATH_IS', 'CURRENT_STATE', 'LAUNCH_CMD', 'UPDATED_WITH', 'STATUS', 'PAPER_BUILD_STATUS'] },
    operator: { viaPrompt: false },
    inject: { maxTokens: 512, topK: 5, sessionDigest: true, sessionDigestTopN: 8, excludeOwnSession: true },
    store: {},
    /** A11(P3/Tier2):值谓词冲突检测(LLM API)。缺省关闭——冻结臂不变 */
    conflictCheck: { provider: 'off' },
    // 具体私有路径只存在部署者持有的外部文件;缺失、篡改或无效时 deny-all。
    // 公开源码不包含课程、学生或其它具体私有目录词。直接嵌入选项的冻结实验配置仍可显式覆盖。
    sanitizer: loadExternalPrivatePolicyFromEnvironment(),
    freeze: { dshCommit: '47f9438', schemaVersion: 1 },
};
