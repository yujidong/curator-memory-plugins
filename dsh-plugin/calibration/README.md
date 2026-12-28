# calibration/ —— LLR 运行时校准表(打包资源)

`runtime-diff-lex.json` 来源:`benchmark-scenarios/calibration/calibration-v1.2/calibration-v1.2.json`
的顶层 `runtimeDiffLex` 节(**版本 v1.2**,原样复制,JSON 不能写注释故以此文件说明)。

- key 格式:`${schemaId}:${s}|${p}`(`bench:*` 15 族)+ `*` 兜底(pooled-generic)。
- 条目:{safe, attack, neutral, cohensD, lexW, noRival?}——含 neutral 高斯,
  因此 `LLRScorer` 必须配 `obsKind: 'diff' | 'diff-lex'`(本插件用 `'diff-lex'` +
  `minCalibrationD: 2.0`,见 `src/config.ts`)。
- 条目中的 `n`/`source` 字段是拟合元数据,加载时由装配层剥离(见 `src/index.ts`)。
- 真实部署的族 key 不会命中 `bench:*`,由 `*` 兜底;逐族校准属于后续标定集工作。

校准表是仪器的一部分:重跑拟合或改版本记 `DEVIATIONS.md`,不静默替换。
