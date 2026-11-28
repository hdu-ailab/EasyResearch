export const researchWorkEn = {
  "research.outputs": "Session outputs",
  "research.noOutputs": "No available output files found on this branch.",
  "research.fileChanged": "That file is no longer available in these outputs.",
  "research.outputError": "Could not load session outputs.",
  "research.partial": "Showing a limited selection of recent declarations.",
  "research.stage": "Last accepted stage",
  "research.current": "Current task",
  "research.read": "Reading a file",
  "research.search": "Searching sources",
  "research.write": "Updating a file",
  "research.run": "Running a command",
  "research.failedStep": "Failed step",
  "research.interruptedStep": "Interrupted step",
  "research.recentFailure": "Recent task failure",
  "research.starters": "Research task templates",
  "research.review": "Literature review",
  "research.reviewDraft":
    "Review the literature on [topic] from [time range]. Compare the main findings and link the sources.",
  "research.reproduce": "Paper reproduction",
  "research.reproduceDraft":
    "Help me reproduce [paper or local PDF]. Use [code and dataset] to compare the baseline with the reported [metric].",
  "research.experiment": "Automatic experiments",
  "research.experimentDraft":
    "Run a bounded experiment on [question] using [data and environment]. Optimize [metric] within a budget of [trials or time].",
  "research.project": "Full research project",
  "research.projectDraft":
    "Help me take [research question] from literature to a paper. My starting materials are [files or links], my resources are [resources and budget], and the requested deliverables are [outputs].",
} as const;

export const researchWorkZh: Record<keyof typeof researchWorkEn, string> = {
  "research.outputs": "本次成果",
  "research.noOutputs": "当前分支还没有明确交付的可用文件。",
  "research.fileChanged": "所选文件已不在当前可用成果中。",
  "research.outputError": "未能读取本次成果。",
  "research.partial": "仅显示部分近期记录。",
  "research.stage": "最近验收阶段",
  "research.current": "当前任务",
  "research.read": "阅读文件",
  "research.search": "检索资料",
  "research.write": "更新文件",
  "research.run": "运行命令",
  "research.failedStep": "失败步骤",
  "research.interruptedStep": "中断步骤",
  "research.recentFailure": "最近失败的任务",
  "research.starters": "科研任务模板",
  "research.review": "文献综述",
  "research.reviewDraft": "请梳理[时间范围]内关于[研究主题]的文献，比较主要结论，并附上可核查的来源。",
  "research.reproduce": "论文复现",
  "research.reproduceDraft": "请帮我复现[论文链接或本地 PDF]，使用[代码和数据集]建立基线，对比论文报告的[指标]。",
  "research.experiment": "自动实验",
  "research.experimentDraft":
    "请针对[研究问题]开展自动实验，使用[数据和运行环境]优化[指标]，预算上限为[试验次数或时长]。",
  "research.project": "完整科研项目",
  "research.projectDraft":
    "请围绕[研究问题]，从文献调研推进到论文。已有材料是[文件或链接]，可用资源是[环境和预算]，希望交付[成果]。",
};
