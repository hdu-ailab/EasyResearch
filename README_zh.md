# EasyResearch

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./src/webui/public/brand/easyresearch-logo-dark.svg">
  <img src="./src/webui/public/brand/easyresearch-logo.svg" alt="EasyResearch" width="128" height="128">
</picture>

[![npm](https://img.shields.io/npm/v/easyresearch)](https://www.npmjs.com/package/easyresearch)
[![Release](https://github.com/hdu-ailab/EasyResearch/actions/workflows/release.yml/badge.svg)](https://github.com/hdu-ailab/EasyResearch/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md)

> **从研究问题到可验证的论文产物。**

一支会检索、实验、写作、制图和审稿的 AI 研究团队。用一条指令启动文献综述或有边界的
自动实验优化，每一步都保留可检查的来源、日志、结果与检查点。

## 安装

### 桌面版

桌面版已经内置对应的 EasyResearch 原生后端，不要求全局安装 npm 包、Node 或 Bun。

| 系统 | 下载文件 | 安装方式 |
|---|---|---|
| Windows x64 | [`EasyResearch-<version>-windows-x64.exe`](https://github.com/hdu-ailab/EasyResearch/releases/latest) | 运行安装程序。 |
| Apple Silicon macOS | [`EasyResearch-<version>-macos-arm64.dmg`](https://github.com/hdu-ailab/EasyResearch/releases/latest) | 打开 DMG，将 EasyResearch 拖入 Applications。 |
| Linux ARM64（aarch64，glibc） | [`EasyResearch-<version>-linux-arm64.AppImage`](https://github.com/hdu-ailab/EasyResearch/releases/latest) / [`.deb`](https://github.com/hdu-ailab/EasyResearch/releases/latest) | AppImage 添加执行权限后启动；Debian/Ubuntu 可安装 `.deb`。从 0.1.12 起持续提供。 |
| Linux x64 | npm CLI | 桌面构建仅供开发预览。 |

1. 打开[最新 GitHub Release](https://github.com/hdu-ailab/EasyResearch/releases/latest)。
2. 下载对应平台的安装包和 `SHA256SUMS`。
3. 打开安装包前，将文件哈希与 `SHA256SUMS` 对比：

```powershell
Get-FileHash -Algorithm SHA256 .\EasyResearch-*-windows-x64.exe
```

```bash
shasum -a 256 EasyResearch-*-macos-arm64.dmg
```

```bash
sha256sum EasyResearch-*-linux-arm64.AppImage  # 或下载的 .deb 文件
```

Linux ARM64 使用下载版本对应的文件名启动 AppImage：

```bash
version=0.1.12
chmod +x "EasyResearch-${version}-linux-arm64.AppImage"
"./EasyResearch-${version}-linux-arm64.AppImage"
```

Debian/Ubuntu 也可运行 `sudo apt install ./EasyResearch-<version>-linux-arm64.deb`，
然后从应用菜单打开 EasyResearch。AppImage 需要可用的系统沙盒；若宿主限制非特权
用户命名空间，可使用 `.deb` 安装包或恢复宿主支持。

还可以使用 GitHub CLI 核验构建来源证明：

```bash
gh attestation verify /path/to/downloaded/installer --repo hdu-ailab/EasyResearch
```

安装包目前未签名。完成校验后，如果 Windows SmartScreen 发出警告，可选择
**更多信息**和**仍要运行**；如果 macOS Gatekeeper 阻止首次启动，可右键
EasyResearch 并选择**打开**。

桌面版与 CLI 共用 `~/.easyresearch/agent` 状态，但不能同时运行。启动桌面版会停止
正在运行的 CLI 服务；桌面版持有状态期间，CLI 启动与退出命令会被拒绝。关闭窗口
只会隐藏到系统托盘或菜单栏；使用其中的**退出**才会取消活动任务并停止后端。
从 0.1.24 起，点击版本号即可使用更新控件。受支持的全局 npm 安装可直接安装并启用
已校验的新版本；Windows 当前用户桌面安装支持下载、安装和重启，macOS 和 Linux
桌面版提供校验后的下载文件供手动安装。桌面更新失败时可打开最新 Release；受支持的
npm 更新失败时会提供适用于原安装位置的手动命令。0.1.23 及更早版本需要先手动升级
一次，以获得更新控件。已有 `~/.easyresearch/agent` 状态会保留。

### npm CLI

```bash
npm install -g easyresearch@latest
easyresearch
```

EasyResearch 会打开本地 Web 工作区。选择一个工作区目录，在**设置**中连接模型
provider，然后描述你想得到的成果。

### 工作区外观

在 **设置 → 外观与语言** 中选择浅色或深色主题。紧凑的工作区提供带悬停文字提示的
操作图标、清晰的键盘焦点反馈、Work 两层分栏拖拽、文件预览和会话操作。切换主题
会保留当前草稿、已打开文件和调整后的面板宽度。浏览器标签和桌面快捷方式使用
海豚应用图标。

支持 SharedWorker 的浏览器会让多个标签页共享一条事件连接，避免多会话页面占满
连接后阻塞文件和配置加载。关闭标签页不会停止后台会话；旧浏览器采用每页一条
合并后的事件连接。

### SSH 端口转发

在远程机器启动 CLI，不打开浏览器：

```bash
easyresearch --no-open
```

在本机保持下面的隧道运行，然后打开 `http://localhost:3001`：

```bash
ssh -N -L 3001:localhost:3000 user@host
```

本地与远程端口可以不同，无需配置域名、端口或 Origin 白名单。CLI Web 信任访问
路径，没有登录鉴权或请求来源防护；请通过可信内网或 SSH 隧道访问，不要直接暴露到公网。

## 从成果出发

| 自动文献综述 | Autoresearch | 完整论文流水线 |
|---|---|---|
| **从主题到带引用的综述初稿。** 检索 OpenReview 与 arXiv，核验元数据，阅读 PDF，整理文献，并生成 Markdown、LaTeX 或 PDF。 | **在预算内持续优化一个指标。** 运行基线、提出假设、执行试验、保留改进、回滚失败方案，并记录所有结果。 | **把研究想法变成相互关联的产物。** 串联文献、实验、可编辑图表、论文正文与 PDF，而不是返回零散的聊天建议。 |

### 生成文献综述

```text
/research-project-workflow 调研近期少样本轴承故障诊断方法。
先收集并核验文献，再准备一份带引用的综述草稿。
```

### 自动优化实验

```text
/autoresearch 提升当前方法的验证集 macro-F1。固定评估划分，最多运行 20 次试验，
每次试验不超过 30 分钟。
```

Autoresearch 只会在你明确授权后启动。你负责确定目标、评估器、可修改范围、预算、
回滚规则和停止条件。探索阶段的最优结果仍需通过常规多 seed 与稳健性验证，才能
成为正式论文证据。

### 运行完整论文流程

```text
/research-project-workflow 完成一项面向域偏移的轻量故障诊断可复现研究，
从文献收集一直推进到最终 PDF。
```

每个专业智能体完成后，研究助手会检查其真实产物；只要满足已授权目标，就自动推进。
仅在缺少访问或授权、需要取舍关键证据，或涉及安全与资源决策时询问用户；不完整证据
不会被静默包装成论文结论。

## 常用命令

当前 Agent 加载的每个 Skill 都可通过 `/<skill-name>` 调用。若 Skill 名称与其他命令
冲突，候选项会显示 `/skill:<skill-name>`，且只有该显式形式会调用 Skill。

| 命令 | 用途 |
|---|---|
| `/autoresearch <目标>` | 发起有边界、由指标驱动的自动实验优化活动。 |
| `/research-project-workflow <主题>` | 启动或整理端到端论文研究。 |
| `/customize-easyresearch <需求>` | 让研究助手添加或修改 Agent、Skill。 |
| `/find-skills <需求>` | 为缺失能力查找可安装 Skills。 |
| `/skill-creator <想法>` | 为专门工作流创建可复用 Skill。 |
| `/name <名称>` | 重命名当前研究会话；单独输入 `/name` 可清空名称。 |

命令只是快捷入口，不是硬性要求；同样的成果也可以直接通过自然语言提出。

## 不是普通 AI 写作工具

研究助手会在每个会话首次执行任务前询问采用多 Agent 还是单 Agent 模式；你也可以
提前指定或随时切换。主回复直接说明结果和有用的交付物，专家交接记录保留在内部。
多 Agent 模式下，研究工作按以下责任边界划分：

| Agent | 负责 | 不负责 |
|---|---|---|
| **研究助手** | 直接向用户报告结果；每个会话选择一次多 Agent 或单 Agent 模式，协调专家或直接完成已授权任务 | 编造结果或将自检称为独立审稿 |
| **检索** | 资料检索、元数据核验、允许获取的 PDF、可读文本和逐篇事实材料笔记 | 撰写跨论文综合或论文正文 |
| **实验** | 基线、方法、受控试验、记录和正式证据 | 起草论文或编造结果 |
| **写作** | 实验/综述准备度、综述分类体系与覆盖度、引用核验、已授权写作、LaTeX 和 PDF | 运行实验或猜测缺失证据 |
| **图表** | 基于来源和结果的可编辑投稿图表 | 编造结论或数值 |
| **审稿** | 基于已验收 Markdown/TeX 源文件和证据生成独立审稿报告 | 修改手稿、运行实验或决定是否接受 |

目标和输出路径不重叠时，新专家会在隔离会话中并行工作。每个正常结束的专业 Agent
都会写一份带时间戳的交接文件，列出输入、全部工作文件、发现、缺口和下一步。

## 研究流水线

单 Agent 模式下，研究助手直接使用相应 Skills 完成工作，仍遵守证据和授权要求，
不会将自检称为独立审稿。

设置 → 对话中可调整全局 LLM 请求超时，单位为秒，默认一小时，0 表示不超时。
从下一次请求生效，工作区配置仍可覆盖全局值。配置错误会显示出错文件或目录的路径；
“重试配置加载”重新检查配置并恢复监听，无需重启正在执行的 Agent。

```mermaid
flowchart LR
    A[研究问题] --> B[文献资料包]
    B --> C{研究助手验收}
    C -->|综述| G[综述计划与手稿]
    C -->|实验论文| D[基线与实验计划]
    C -->|混合路线| D
    D --> E[受控试验与正式证据]
    E --> F{研究助手验收}
    F --> G
    G --> H[引用核验]
    H --> R{研究助手选择独立审稿？}
    R -->|是| V[Markdown/TeX 审稿报告]
    V --> C2[按负责人修正]
    C2 --> I
    R -->|否或已修正| I[LaTeX 与 PDF]
```

研究助手负责协调流程，但检索、实验、写作、图表和审稿 Agent 始终是各自产物的负责人。
审稿默认只运行一次；再次审稿需要用户明确提出。

## 直接检查产物

内置工作流默认使用透明的工作区布局；已有工作区也可以继续使用任务中明确指定的布局。

| 产物 | 可以核查什么 |
|---|---|
| `ref_papers/source.json` | 已选论文、标识符、元数据，以及获取或转换失败记录 |
| `ref_papers/pdf/` 与 `ref_papers/text/` | 合法获取的原始 PDF 和下游实际读取的文本证据 |
| `ref_papers/paper-notes.md` | 每篇论文的问题、方法、证据、局限、相关性和原文定位 |
| `experiments/experiment-record.md` 或 `experiment_ssh/experiment-record.md` | 本地或 SSH 实验的基线、假设、试验决策、命令、指标、失败和剩余预算 |
| 所选实验根下的 `results/` 与 `logs/` | 正式结果、各 seed 输出和执行历史；SSH 工作区挂载在 `experiment_ssh/` |
| `manuscript/survey-plan.md` | 综述范围、候选分类体系、最终提纲、覆盖矩阵和结论-来源计划 |
| `manuscript/citation-verification.md` | 哪些引用与结论已经核验，哪些仍不确定 |
| `manuscript/manuscript.md` | 权威手稿源文件 |
| `figures/` | 基于证据的可编辑投稿图表及导出文件 |
| `handoffs/<role>-<timestamp>.md` | 每次专业 Agent 运行的不可覆盖交接，含全部输入和创建/修改的工作文件路径 |
| `reviews/review_report-<timestamp>.md` | 针对所交接 Markdown/TeX 源文件和证据的独立审稿意见 |
| `manuscript/manuscript.pdf` | 从权威手稿派生的论文 PDF |

阶段之间通过真实磁盘文件交接。单独一条聊天消息不会被当作研究阶段已经完成的证明。

## 证据、复现与控制

- **证据优先：** 重要结论必须追溯到论文来源或实验输出；不确定引用会被明确报告，
  而不是静默补全。
- **实验可复现：** 配置、命令、指标、seed、失败、负结果和正式结果都会进入研究记录。
- **自动但有边界：** 无人值守任务必须有明确目标、评估器、可修改范围、预算、回滚
  行为和停止条件。
- **减少打扰：** 研究助手会在你最初授权的范围内自动推进已验收工作；仅当访问、授权、
  证据标准、安全或资源后果需要决定时才询问你。
- **长期任务可继续：** 受监督的后台会话、持久化状态和显式继续机制，使任务不受单次
  聊天响应限制。
- **论文级交付：** 权威 Markdown、派生 LaTeX/PDF 和可编辑图表都可直接检查。

## 模型与扩展能力

- 可为不同 Agent 指定不同模型和思考强度。
- 可连接内置 provider、OpenAI 兼容端点、本地模型服务或自定义 provider。
- 工作区文件与会话按精确本地目录隔离；内容是否发送给云端模型由你的 provider 配置
  决定。
- 无需修改框架代码即可增加领域流程：Agents 是 Markdown 文件，Skills 是
  `SKILL.md` 资源。

推荐使用 Web UI：

- 在**设置**中连接 provider 并选择 Agent 模型。
- 使用 `/customize-easyresearch`，让研究助手创建或修改 Agents 与 Skills。

需要手工配置时，请阅读：

- [模型与 provider 配置](./docs/model-configuration.zh-CN.md)
- [Agent 与 Skill 定制](./docs/agent-customization.zh-CN.md)

## 运行说明

- npm CLI 支持 Linux x64/ARM64（glibc）、Apple Silicon macOS 和 Windows x64；被选中的平台
  可执行文件本身不需要 Node 或 Bun。
- Windows 通过 PowerShell 原生运行，不需要 WSL 或 Git Bash。
- PATH 中的 Python 3 用于 PDF 转换和 arXiv SDK 功能；内置 Web 检索不依赖
  Python。缺少 Python 时，启动会降级而不是直接失败。

首次运行会解压内置 Agents 与 Skills，并创建所需 Python 环境。CLI 会在终端显示进度，
桌面版会在加载窗口显示进度；请保持当前应用运行，直至引导完成。

## CLI

```bash
easyresearch                   # 启动本地 Web 工作区并打开浏览器
easyresearch -p 4000           # 使用其他端口
easyresearch --host 0.0.0.0    # 监听其他网卡
easyresearch --no-open         # 不自动打开浏览器
easyresearch exit              # 停止后台服务
easyresearch --version
```

默认服务位于 `http://127.0.0.1:3000`，且没有 Web 身份验证。不要将其暴露到不可信
网络。

## 开发

```bash
git clone https://github.com/hdu-ailab/EasyResearch.git
cd EasyResearch
bun install --frozen-lockfile
bun run check:web
```

正式发布物是独立原生二进制。涉及运行时或打包的变更还必须通过原生编译 smoke
测试。

## 许可证

[MIT](./LICENSE)
