# 创作助理的执行范围

本地分支更新于 2026 年 12 月 14 日。启动、迁移、故障定位和历史回放见[运行手册](DURABLE_RUNBOOK.md)。上一版设计基线的 15 个反例、测试对应表和当时的部署记录保存在[十月实施记录](STATUS_2026_10_23.md)。历史部署记录不代表本版已经上线。

## 从对话完成一条创作流程

1. 在作品中打开创作对话，引用当前项目文件或上传原件。预计有多轮生成或长时间等待时，在发送前选择长流程。有明确约束时，选择是否使用自己的项目记忆。
2. 先让助理查找已有素材、故事和分镜，核对缺口并提出计划。确认改动的目标、引用、数量与点数。仅在需要执行代码且环境允许时启用沙箱，单独检查并批准代码和输入。
3. 观察各步骤的实际进度。关闭浏览器不影响已保存的任务。审批、用户补充信息、暂停和异常核查都会中止相应的自动推进。回到同一账号和项目后，查看任务详情，按需补充、调整或继续。
4. 对工程候选先看差异和预览，再退回或采用。需要发布字幕、提交审阅、采用生成结果或定剪时分别确认。保留候选和导出文件不会自动改动作品基线。

可以一次提出相连的目标，例如“先保存小说和首章，再关联这章改成一场剧本，接着给这个场次加两镜，最后给我两段视频的总报价，确认后制作”。展开对话中的创作进度可以看到后续步骤。如果目标是成片，也可以在同一请求中说明如何剪辑和导出。审批只允许当前提案，退回后等待你的补充。实际顺序仍取决于模型是否正确理解要求，首份提案就应检查有无漏项。

## 可调度的操作

| 请求 | 操作与结果 | 使用条件 |
| --- | --- | --- |
| 找到并检查项目文件 | `project.browse`、`project.read`、`media.search`、`media.inspect` | 分页，按项目与来源权限读取。媒体按预算抽样 |
| 编辑选中的对象 | `object.read`、`object.propose_edit` | 仅能批准授权范围内的可编辑字段。审批前重新核对权限、版本和上级状态 |
| 调整多条分镜 | `story.update_shots` | 一次最多 24 镜，可同时检查运镜、时长、台词与素材绑定。按实际变化审阅后一起保存 |
| 维护故事、分镜和资料 | `story.create_novel`、`story.append_chapter`、`story.edit_chapter`、`story.create_script`、`story.append_shots`、`project.create_setting`、`project.create_asset` | 变更先出候选。已修改的引用需重新确认 |
| 管理画布、场景、提示词与技能 | `project.create_canvas`、`project.update_canvas`、`project.create_director_scene`、`project.update_director_scene`、`project.save_prompt`、`project.update_prompt`、`project.create_skill`、`project.update_skill` | 按已实现的数据结构和授权操作，不能运行任意插件 |
| 查模型和价格 | `media.models`、`media.estimate`、`media.quote` | 纯询价只读。检查各项数量、请求数与预估积分，不预留制作费用 |
| 生成图片、视频和音频 | `media.plan`、`media.generate`、`media.target_plan`、`media.inpaint_plan`、`canvas.plan` | 以当前账号的真实路由能力和审批额度为准。局部重绘要核对原图、蒙版与目标 |
| 追踪生成和恢复收件 | `media.job_observe`、`media.resume_receipt` | 使用已核实的原始句柄。是否受理不明时停下核单 |
| 原件入库、视频加工和转写 | `project.import_attachment`、`media.process`、`media.transcribe`、`media.transcription_status`、`project.update_transcription`、`project.publish_transcription` | 私有附件转为项目素材要确认。转写需要自托管服务。详见[媒体工具](../../HARNESS_MEDIA_TOOLS.md) |
| 编辑、预览及选择性修改 | `work.prepare`、`engineering.compose`、`engineering.propose`、`engineering.read`、`engineering.preview`、`engineering.feedback`、`engineering.selective_edit` | 依据固定的文档修订和预览定位。选择性替换限于受支持的引用 |
| 送审和交付 | `project.adopt_media`、`project.request_review`、`project.decide_review`、`project.add_comment`、`project.create_timeline`、`media.read_timeline`、`project.update_timeline`、`media.export_timeline`、`project.create_cut`、`project.finalize_cut` | 校验操作者、目标状态与修订。导出前检查素材一致性和预算 |
| 找回长流程中较早保存的文件 | `production.read_result`、`production.read_history` | 回查本步骤、直接依赖、已完成子任务或本对话历史。使用前按当前权限核对对象和版本 |
| 保持上下文、执行短时计算 | `memory.search`、`memory.propose`、`sandbox.run` | 私人记忆可控。沙箱默认关闭，执行有时限和配额 |

### 可以直接试的请求

- “只询价，分别生成两段日出和一段夜航视频要多少积分？不要提交。” 查价成功后可以核对模型、每项小计和总价。目录受账号与项目范围限制。
- “用项目里的视频模型做两段视频，一段灯塔亮起，一段渡轮入港。先给我合计报价，确认后制作。” 计划确认前不会发起制作。待批期间价格、路线或生成要求有变化，会刷新报价并再次请求确认。
- “做一段 2 秒的灯塔亮灯和一段 4 秒的渡轮靠岸。先核价，我确认再做。都完成后按顺序组成时间线《归港初剪》，我确认剪辑后再导出 9:16、720p、静音的 MP4。” 报价时可以调整剪辑名称和导出选项。两段原片都通过技术检查后，在剪辑提案里打开“调整片段”。可以前移或后移原片，设置入点与出点。选择“更新提案”后核对新顺序和总时长，确认后才会保存并导出。需要模型和通道支持这些时长。
- “把刚才的两段视频按交付顺序剪进时间线《归港初剪》，确认后再导出静音 MP4。” 可以先拿到整组原片，下一轮再决定剪辑。核对剪辑提案里的原片、时长和输出参数。沿用原片时不另报视频生成费用。
- “读取当前剪辑，把第二条字幕改成‘最后一班渡轮’，先让我检查。确认后重新读取并导出。” 先核对时间线修订和具体条目。导出需要可用的素材及其引用权限。

## 成片检查

计划明确列出创意验收要求时，助理还需要用支持相应输入的模型查看固定产物。系统核对检查范围、媒体引用、观察记录和技术回执。视频抽帧仅支持抽样检查。完整动作流畅性仍需人工观看。要求人工采用时，需要先审阅工程候选及其预览。没有创意验收要求的剪辑，在导出并通过技术检查后可直接交付，即使此时语言模型离线。

## 可靠性怎么判断

业务状态保存在 PostgreSQL。可选的 Temporal 持久化计时、信号和协调历史，生成执行器单独跟踪异步媒体。活动执行前后检查当前租约和权限。成本、模型选择、上游提交和回执有独立记录。过期租约不能授权迟到执行器覆盖结果。确认未受理的失败才能按适用协议选择备用通道。前端断线重新取快照，重复的业务指令以请求键和参数校验。

[长流程复验](VALIDATION_2026_12.md)记录了真实计时、加速时间与故障恢复各自的证据。[本地调度演练](../../WORKFLOW_RECOVERY.md)保留了历史基线。技术校验检查可读性、时长等可测条件。内容质量、角色跨场景一致性、复杂动画、通用视频延长、逐字对齐与外部模型可用性仍需分别评估。回放通过不能代替真实供应商的费用对账或生产多机容灾验收。
