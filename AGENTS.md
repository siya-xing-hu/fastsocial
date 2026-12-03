# Fast Social 开发约定

本文件约束本仓库内的 Codex 开发工作。先读 [开发 Wiki](docs/wiki/README.md)，再阅读与任务相关的规范。用户当前明确要求优先；改变已有约定时同步更新文档，不能静默绕过。

## 开始工作

- 先查看 `git status`，保留用户及其他任务的未提交修改。
- 查明当前入口和真实调用链；`docs/superpowers/` 是历史方案，不能替代当前代码与 Wiki。
- 只完成当前任务需要的修改。用户已经明确授权的实现和常规验证直接继续，不反复要求确认。

## 必须遵守

1. **界面统一**：[交互规范](docs/wiki/ui-and-interactions.md)。操作按钮使用 `ActionButton`，只显示图标，`label` 同时提供悬停提示和无障碍名称。开关使用 `ToggleSwitch`，多选使用 checkbox。导航、选择项和 Skill 快捷卡片保留必要文字并标注 `data-ui`，不要用这些例外伪装普通操作按钮。
2. **请求前确认**：手动 AI 操作、内容抓取、Profile / 关系查询、画像更新和包含这些步骤的任务，调用统一 `confirmOperation`，确认通过后才能发送请求。右侧聊天框发送消息（含键盘发送、Skill 快捷生成与重试）直接执行，不二次确认；保持防重复提交和账号／会话校验。其他操作的键盘、快捷方式、重试必须经过同一确认入口。取消不能消费请求额度、改变任务状态或清空草稿；不能让一次确认授权多个点击。
3. **配置和身份边界**：[架构与数据](docs/wiki/architecture.md)。浏览器基础能力可离线使用；后端管理账号、凭证、关联和任务。列表筛选只是显示条件，执行账号从当前记录确定。稳定 actor ID 隔离请求额度、关注关系；聊天记录按账号隔离。
4. **AI 与 X 行为**：Skill 正文保存为完整文件，数据库保存元信息。监听 AI 判断按批提交，只输出命中项，完整校验后才补齐未命中记录；失败、截断、无效结果不推进进度。完整 AI 判断后先原子保存整轮所有命中项和统计，再执行动作；重试沿用原轮次与累计统计，跳过完成项，继续失败和未执行项，重启保留断点。指定用户监听不自动生成或更新画像，仅通过画像弹窗手动更新；与关注列表共用取材和生成逻辑，关注列表新增关注后的自动画像保留。不确定的关注／回复结果不得自动重发。关注后回复仅允许本次新关注成功的目标；已关注仅跳过关注步骤，点赞和通知继续，缺少本次新关注证明的关联回复跳过；主动取消关注、删除或待核对记录仍阻止后续自动动作，按执行账号隔离。外部读取和写入均经过账号限额；监听和连续批量任务中只有确定需要发送的 X 点赞、关注、回复、取消关注请求进入共享串行队列，前一次实际排队写入结束后至少间隔 10 秒。通知、Post、状态和 Profile 等读取直接发送，不等待或重置写入间隔；AI、本地判断、概率跳过和已完成步骤不排队。写入等待结束后重新校验账号身份、取消条件和额度，只有发送前才扣额度；取消或跳过不占用写入间隔。手动单次操作继续直发，仍检查每日额度；手动执行整轮监听仍适用任务写入间隔，动作层不叠加休眠。四种动作监听来源每个新轮次均从最新首屏读取，最多配置页数，本轮跨页按 ID 合并，不按历史已处理 ID 或旧边界过滤，不跨轮续页。每轮目标内容页数可设 1–5，通知／首页默认 1，指定用户／自己 Post 的 Reply 默认 5；Profile 和自己的原帖准备读取不计页数，原帖列表每轮刷新。指定用户仍只请求 Post 时间线、不请求 Reply。已完成动作逐步防重；未成功或未抽中的内容可在新轮次重新尝试，结果不确定仍先核对。同轮恢复沿用冻结队列与概率，不重新抓取或抽样。
5. **数据保护**：尽量保留已有配置，但不为旧结构增加无必要的兼容层。改表前备份并验证保留的数据。用户明确要求本地请求追踪日志保留完整 curl 和凭证用于手动排错，遵循 [日志约定](docs/wiki/development.md#请求链路日志)；真实凭证不得复制进截图、测试夹具、文档或提交。生成文件写 `dist`，不要手工改产物代替源码。
6. **验证**：[开发与验证](docs/wiki/development.md)。功能先使用模拟账号、模拟 AI / X 验证；不得为测试操作真实关注、取消关注、回复或发送通知。只有用户明确要求该实际操作时才执行。复用现有工具链，不为简单改动引入新框架。
7. **文档维护**：行为、接口、存储、组件规范或流程有变化，同步修改对应 Wiki 页。通用约束写本文件，细节和例子写 Wiki，避免复制多份相互矛盾的规范。
8. **AI 公共工具**：[新增 AI 操作](docs/wiki/development.md#新增-ai-操作)。新增或修改 AI 操作必须复用公共调用链和通用格式解析，不能在业务模块中另写 AI 请求、协议正文提取或 JSON／Skill 包装解析。模型格式兼容在公共工具中维护并补模拟回归；字段、ID、枚举、证据、结果完整性和动作条件等业务校验仍由各业务保留。

## 交付前

- 执行 `pnpm lint:ui`、相关测试和相关构建；跨模块改动执行 `pnpm check`。
- UI 改动在模拟页面检查布局、悬停／键盘可用性、取消和确认路径；不要只依赖类型检查。
- 检查请求先后顺序、重复点击、账号切换、服务离线、异常后的状态恢复。
- Docker 使用镜像内代码，更新需重建镜像；重启前检查运行任务，完成后验证 `/health` 和实际导出的产物。
- 最终说明改动、验证结果，以及用户需要刷新页面还是重新加载插件；未验证的部分如实说明。

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tool** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` prints the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->
