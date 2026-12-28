# Seeds（种子模板抽取）

`seeds.json` 是 curator-lite 的模板抽取种子（当前为空数组 = 不做种子抽取；
持久事实记录走 `curator` 工具的 record 动作，由宿主模型按协议记录——这是主路径）。

想要"提到某话题就自动断言一组项目约定"？把约定写成种子条目放进来：

```json
[
  {
    "s": "你的项目名",
    "p": "HAS_CONVENTION",
    "o": "convention-id",
    "text": "项目名:约定的完整表述",
    "schemaId": "project-conventions@1"
  }
]
```

注意（实测教训）：种子族按关键词触发，输入文本里出现 s 字段的词就可能注入整族约定。
学生的课程项目建议保持为空，用 record 动作记录约定即可。

参考：ZCode 插件自带的 curator 项目约定种子在
`integrations/zcode-plugin/vendor/seeds/curator-conventions.json`（自用/dogfooding）。
