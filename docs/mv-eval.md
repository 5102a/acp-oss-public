# MV 离线审片台

在评测页进入 `/mv-eval`。本机桌面 Web 使用 React 18、Vite、现有唱片主题和 `apps/web/src/design-system` 的布局、表单、播放器、表格和确认框。页面按需加载，独立于画布和带费用的工作台外壳。全程使用同源代理和页面凭证。视觉与焦点沿用 `tokens.css`、`components.css`。盲片徽标只显示尺寸与比例，解盲后才显示模型。图表用 SVG 补足散点和前沿的表达，保留可用键盘操作的同数据表，宽表只在局部滚动。

## 验收路径

1. 空批次可刷新。本人从匿名单片开始，先锁可看度，再填其他四维与至多两个首要问题。提交失败保留选择，成功回到服务端指定的下一项。任何提前曝光或重复提交计作阻断。
2. 单播放器依次播放两片，结束再投票。跳过须记录并补边，无有效对局时提示局限。测试中断重载、越权、长标签与横向溢出。
3. 本人解盲后先看隔离和退回，再看分歧与前沿。按失败时间定位，核对修订摘要后单独签署。缺测保持空白，禁止凭分数签署或发布。若图表与表格冲突，以复算结果修正两处。

移除页面入口可回退 UI，保留账本、封卷和历史快照。

## 同曲矩阵

把同一首歌、同一版本的横屏方向放进一次 `MvMatrixService.executeMatrixBatch` 调用的 `variants`。B1 使用 `rhythm.spectrum_bars`，过渡镜使用 `rhythm.pulse_rings` 和 `beat_pulse` 音频响应。B2 使用 `typo.lyric_focus`，B3 使用 `rhythm.geometric_tunnel`，B4 使用 `plate.ken_burns_image`。四个方向通过复验并完成匿名单评后，审片台自动生成六组对局。竖屏走独立回执检查，模拟片段与真实片段分组。G07 归一化改变母带摘要时，按同轮实际参与人数另建 `_norm_r2` 或 `_norm_r3` 组，保留原评测证据。

B4 需要显式选择。每张授权插画都要声明唯一的 `asset_id`、工作区相对路径 `relpath`、文件字节的 64 位小写十六进制 `sha256` 和 `source: "local_licensed_image"`。来源由调用方确认。服务检查路径、符号链接、摘要、格式与尺寸，接收 PNG、JPEG 和 WebP，失败返回 `VALIDATION_FAILED`（422）。同一组图片可用于横屏和竖屏。

```ts
const variants = [
  { preset_id: "B1_spectrum_rhythm" },
  { preset_id: "B2_dynamic_lyrics" },
  { preset_id: "B3_geometric_atmos" },
  { preset_id: "B4_illustrated_story", story_plates: boards },
  { preset_id: "B4_illustrated_story", delivery_aspect: "9:16", story_plates: boards },
] as const;
```

插画按输入顺序随乐段和强拍切换，运镜依次为 `push_in`、`pan_right`、`pull_out`、`pan_left`。图片少时循环，多时在长镜头中增加切点。B2、B4 通过 `overlay_layer` 传递白字、黑描边和高阴影不透明度，深色磨砂底板由 AVS 绘制。横屏矩阵读取 L1 的 A09 原始对比度，低于 4.5 时即使 L0 已通过也会改用纯白字、黑描边、全强度阴影并重渲复验。超出修订预算仍低于 4.5 的样片隔离为返工项。普通审片台注册继续锁定首个 L0 通过版本。

每个镜头用渲染画布上的固定舞台区域作为 `framing_targets`，由评测器读取区域内的像素计算 A06 边缘清晰度。A06 的目标是归一分至少 60，缺测时保留空值。U03 (a_box) 单独限制歌词组得分和总分上限。竖屏可构建相应尺寸的取样框，仍只走 `portrait_receipt_qc`。

歌词开启时，优先使用同一修订回执目录中的 `lyrics_layouts.v1.json`。画布、帧率、歌词行和时间窗必须匹配，底板与字形框采用左闭右开的像素坐标。文件缺失时才从有字和无字画面的亮像素差估算墨迹，文件损坏或越界则拒绝该次评测。仅报静帧时增加平滑运镜和少量颗粒，同时报频闪时优先降低动效并复验。

## 离线输入

将 Runtime 的 `ACP_MV_EVAL_WORKSPACE` 设为专用本地素材目录，文件只用相对于该目录的安全 POSIX 路径。先在上游清除画面内的水印与来源提示。播放器复核 SHA-256 后用本地 FFmpeg 转封装，去掉文件名、封面、章节、元数据和 H.264 用户数据，保留原时间关系。程序无法保证画风和画面内文字不暴露来源，首评和对局都可记录识别情况。每支视频上限 256 MiB。用 `ACP_MV_EVAL_FFMPEG` 可指定可执行文件。

两份 Draft 2020-12 契约位于 `packages/contract/schemas/`，Zod 入口为 `@acp/contract/video`。用 `node --import tsx --test packages/runtime/tests/mv-eval.test.ts` 核验 AVS 冻结文件的 SHA-256、Unicode 正则、正反样例和接入行为。两份 Schema 以公开 AVS 版本为准，Zod 负责解析，Runtime 复核样片、门禁与分数。`packages/runtime/tests/fixtures/avs-v1/golden_mv_eval_*.v1.json` 展示合成第二版与已解盲状态，不能直接充当第一版机器回执。示例中的哈希、计费和外键均为合成值。

注册清单的 `video_sha256` 必须与注册摘要和视频字节一致。参考音频与无字视频分别用 `reference_audio.relpath` 和 `clean_video_relpath` 指定。输入用 `efficiency_input` 记录投入，回执的 `efficiency` 补充结果与汇总。回执须保留 `protocol.manifest_sha256`，例外 ID 取自清单的 `exceptions`。若回执提供 `audit.bundle_sha256`，按下述规范序列化整个 bundle 核对，和 ACP 写给 CLI 的字节一致。

未盲评的机器回执可将 `l2` 和 `ranking` 设为 null。L0 通过时必须有完整产物与 L1 对象，离线模式的 `vlm` 固定禁用。非通过回执若 `artifact` 或 `l1` 为 null，需在 `audit.missing_reason` 中说明原因。此类样片只进异常清单。BT 区间不可估时，交换记录可用 `snapshot_id` 与 `missing_reason` 表示缺测，前沿和分歧由快照按批计算。

所有变更都向 Runtime 的 `/mv-eval/<操作名>` 发送 JSON POST。外层是 `{ event_id, payload, payload_hash? }`。客户端提供哈希时，使用递归按键名的 UTF-16 顺序排序、数组保序、无额外空格的 ECMAScript JSON 序列化，再取 UTF-8 SHA-256 小写十六进制。只计算 payload，操作名单独比对。服务端总会计算并返回哈希。请求中断后用原事件和原内容重试。冲突返回 409。账本保留原始事件、CLI 回执、封卷、排程与快照，校验投影摘要，禁止直接更新或删除历史。数据库和专用目录应按私有数据管理，该机制无法抵御拥有数据库管理权限的攻击者。

| 操作 | payload 与结果 |
|---|---|
| `register_sample` | 传 `bundle, artifact_sha256, video, batch_size`。首版 attempt 为 1，prior_sample_id 为空。每批锁定 1–10 个方向，同曲段、档位、母带、拍表、歌词、工具锁、预算和计费口径。新字节要新 sample_id、前版 ID、递增的 attempt 与完整历史投入。首个通过版本锁定，已评版本的复做另开批次。 |
| `submit_qc_receipt` | 传 `sample_id, record` 或 `sample_id, run: true`。服务端验证注册清单与产物摘要、规则、证据、覆盖、原子及汇总。无机器端 L2、榜单或决定写入口。缺证的 pending 回执可在盲评开始前追加新 record_id 补证。 |
| `seal_review` | 本人提交 blind_id、scores（V/R/L/N/W）、elapsed_s、novelty、recognized、failures、note。每个失败包含 id 与左闭右开的 start_ms、end_ms。紧急停播只传 blind_id 和 stop_ms，将片子隔离且不补分。 |
| `seal_pair` | 本人提交 pair_id、choice、elapsed_s、recognized。choice 取 left、right、tie、both_bad 或 skip。封存次序由服务端限定。 |
| `materialize_snapshot` | 本人确认 session_id 与冻结的 calibration_version `cal.1.0.0`。只有所有安全样片与应答对局完成后才可解盲。返回 snapshot_id，重放只返回原收据。 |
| `record_owner_decision` | 本人签署 snapshot_id、sample_id、artifact_sha256 和 decision（rework、reject、approve）。当前修订须通过 L0 且没有未解决的重大或阻断问题，合成样例不可标为可交付。此操作不发布。 |

可选 CLI 路径仅运行管理员配置的本地 AVS 模块，设置 `ACP_AVS_REPO_ROOT` 和可选的 `ACP_AVS_PYTHON`，在可信的离线环境中执行。ACP 不联网、不加载模型、不传 API 凭据。第三方进程的网络隔离由运行环境保证。命令为 `python -B -m avs mv-eval --workspace <dir> --bundle <relpath> --video <relpath> --out <relpath>`。输入与回执文件用独立随机名保存在专用目录。退出码 0、2、3 分别对应通过、失败和待补证。退出码 1 表示执行错误，即便存在输出文件也拒收。其他未知退出码或结论不符也拒收。

页面在同源代理下读取 `/api/mv-eval/get_blind_item`。只有当前匿名播放句柄可读 `preview/<handle>`。盲评时 `snapshot/<id>` 一律拒绝，解盲后按 ID 返回不可变快照及独立的最新签署状态。全部读取以及四项本人操作都要求既有网页凭证。与平台其他人工决定一致，同一系统用户下能读取凭证的特权进程不在此隔离边界内。
