# 仅供独立只读审查：已选稿重新生成与共享源码

**禁止合并本任务分支、部署、写回、执行快照或将包作为发布源。** 导出不代表复核通过，也不是调用模型、计费或操作现场的授权。

## 来源与完整性

- 固定来源：dmemain 本机 `/root/code/frontloom-test`，导出时 `test` 指向 `d477604ba3fef610caffec023f6767be561ed71f`。
- 唯一父提交：`d9cb82c24c004cc7039d817b05fe240fd386e179`。
- `changes.diff.txt`：以上父提交到目标提交的完整 Git 差异（含完整 blob ID），SHA256 为 `a4bf272a1146db36ffad8fabd42faabfdcf82a0415247cb110d061dc200123b5`。不是与本任务分支或主分支的差异。
- `after/`：目标提交全部 19 个变更文件。`before/`：父提交中对应的 17 个已有文件。新增文件为 `frontloom/regeneration.py` 和 `tests/test_regeneration.py`。`context/`：同一目标提交另附 13 个未改动的依赖、轮询及测试文件。快照统一追加 `.txt`，内容直接取自 Git 对象，不改行尾，不从工作区复制。
- `FILES.tsv`：原路径、Git blob ID、字节数及 SHA256。`SHA256SUMS`：除自身以外的包内文件校验值。导出时在隔离临时目录将差异与父快照做还原比对，19 个目标文件均逐字节一致。仅导出指定源码与测试、差异和说明，不含工作区配置、业务数据、请求日志或凭据。

在本目录内只读校验：

```sh
sha256sum -c SHA256SUMS
```

## 技术审查索引

以下行号对应目标提交。请独立判断而非把测试结果视为审查结论。

| 审查点 | 入口与需核实的边界 |
|---|---|
| 确认范围 | `after/frontloom/static/delivery.js.txt` 约 1430–1510、`interaction-dialog.js.txt`、`after/frontloom/regeneration.py.txt` 第 50 行、`app.py.txt` 约 3735、4377 行。核对风险页、已暂存页、取消和无默认高风险选择；检查项目会话、来源、顺序、源码、简报、选稿、模型、公共策略、修复设置、原方案和历史变化是否使确认失效。 |
| 并发及重复提交 | `app.py.txt` 第 4387 行起，`generation.py.txt` 第 297、422 行起。区分进程内串行、项目文件锁、确定批次标识和落盘登记。检查并发不同确认、丢回执后同一确认重投、进程退出窗口，以及普通 `/plan` 和 `/jobs` 能否绕过限制。 |
| 父子批与恢复 | `regeneration.py.txt` 第 7 行、`generation.py.txt` 第 222、263、325、493 行，`app.py.txt` 第 4691 行，`context/frontloom/job_history.py.txt`。核对原批、失败子批及后续批的来源摘要和归属，默认与指定批次查询、旧结果隔离、保存失败及重启恢复。 |
| 超时不自动重发 | `generation.py.txt` 第 41、61、147 行，`app.py.txt` 约 3860、3995 行，`context/frontloom/relay.py.txt`、`visual_repair.py.txt`。核对单次写码 600 秒、发送和完整响应凭据、普通继续及修复路径。旧记录本身不证明上游在跑、已处理或已收费。 |
| 共享只读上下文 | `app.py.txt` 第 3694、4088 行，`context/frontloom/implementation_sources.py.txt`、`after/tests/test_failed_page_evidence.py.txt` 第 18 行起。核对 `failed_only + page_only` 保留共享 CSS/JS 上下文，专属 HTML 之外的编辑仍被拒绝，独立续跑授权门槛未扩大。 |

## 测试摘要与局限

来自上轮开发自测记录，不是本次导出重新运行或独立分析员的结论。模型使用模拟响应。

- `after/tests/test_regeneration.py.txt`：五页暂存、一页失败、一页未知的范围判断；七页父批与四页子批共存，选两页或七页；确认变化、并发重复提交、超时、保留原方案及清空内存后的查询。模拟并发和恢复不等于真实多进程故障注入。
- `after/tests/implementation-flow.cjs.txt`：模拟接口的 Chromium 桌面 1440×900 和手机 375×812 流程通过，覆盖取消、明确选择和确认。未连接实际预览环境。
- 开发期间启用隔离 Chromium 的全量运行：654 项通过，64 个子测试通过。补充测试后的最终常规全量运行：641 项通过、14 项隔离测试跳过，64 个子测试通过。两次各有一条测试客户端依赖弃用警告。不是最终提交零跳过的同一次运行，不合并计数。
- 未验证真实服务商处理或计费、真实七页生成和部署效果。本包不含真实选稿或项目内容，不用于现场复现。
