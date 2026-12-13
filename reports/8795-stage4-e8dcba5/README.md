# 8795 四阶段最终版本 e8dcba5 终验报告

日期：2026-12-13
目标版本：`e8dcba556b21a337c36f71661fc48be2cc3f9f11`（`refactor/stage4b-frontend-modules`）
结论：**本轮未完成全流程终验，不放行发版**。更正此前报告：本轮初次用 Python urllib 得到的 403 是请求方式触发 Cloudflare 规则，不是 8795 环境异常。按用户反馈改用 `curl` 后，首页与配置 API 均为 200。此前以 403 判定环境阻断的结论撤销。

## 审查范围

- 级别：C 级全量发布终验。
- 本轮仅做到了环境核验、目标分支全量 Python 测试、设计方向回归和部分浏览器脚本。没有完成三条真实模型生图审批闭环，也没有完成全阶段双视口肉眼检查和截图交付。

## 环境预检

| 检查 | 结果 | 证据 |
|---|---|---|
| 待验分支版本 | 通过 | `/root/code/frontloom-stage4b` HEAD `e8dcba5`，工作区干净，与远端分支一致。 |
| 容器存活 | 通过 | `docker inspect frontloom-preview-8795` 返回 `true`。 |
| 本机首页/API | 通过 | `http://localhost:8795/`、`/api/config` 为 200；`/api/setup` 为 404。 |
| 数据目录 | 通过 | 容器 `/app/data` 存在且含既有数据。未打开/修改具体历史项目。 |
| 外网首页/API | 通过 | 用 `curl` 请求 `https://test-frontloom.dmechai.com/` 与 `/api/config` 均为 200；`/api/setup` 为 404。之前 urllib 的 403 属请求 User-Agent 触发的拦截，不能作为环境异常证据。 |
| 静态资源 | 部分通过 | 首页使用内容哈希版本参数（CSS `v=e8655fb324e8`，JS `v=decf20553f03`），这与 spec 中“`v=87`”的表述不一致。两个入口资源实测 200；未逐一验证所有模块资源的外网状态。 |
| 浏览器控制台/网络错误 | 未完成 | source-delivery 脚本收集并断言了脚本执行中的页面错误与相关请求，但未覆盖整套真实用户流程和控制台网络全量监控。 |

## 自动化测试与浏览器回归

目标隔离工作树使用正确解释器及源码路径执行：

`PYTHONPATH=/root/code/frontloom-stage4b /root/code/frontloom/.venv/bin/python -m pytest tests/ -q`

结果：**184 passed，62 subtests passed**，1 条 Starlette/httpx 弃用警告，16.79 秒。

使用真实 Chrome/Playwright（`NODE_PATH=/root/.npm/_npx/e41f203b7505f1fb/node_modules`，`CHROME_BIN=/usr/bin/google-chrome`）在测试域名运行：

- `design-directions.cjs`：通过，验证失败提示、弹窗内重试、方向选中后可继续生图；该脚本是定向回归，不等于真实模型生图闭环。
- `source-delivery.cjs`：执行通过，覆盖手填与 HTML 上传的建项状态、直接回 `#setup` 后表单清理与项目名推导，并检查桌面/手机视口宽度无横向溢出。该脚本用导入图像模拟设计物料，不能证明真实生图、审批和 ZIP 内容符合要求；输出记录顶栏高度 105px。
- `on-demand.cjs`：未通过/未完成。测试脚本预期 `/fixture/seven` 返回字符串路径，但当前测试域名该 fixture 返回 `{"detail":"Not Found"}`；Playwright 因此在 `page.fill` 收到对象时报错。该 fixture 路由不存在于当前 8795 线上环境，不能将脚本失败解释为产品缺陷，也不能宣称流程 C 通过。
- `design-recovery.cjs`：本轮未完成运行。

## 流程覆盖

### 流程 A：无源码手填

表单建项状态由 `source-delivery.cjs` 自动化覆盖；**未完成真实设计方向调用、真实生图、审批、下载 ZIP 并解压校验**。因此流程 A 不通过终验门槛。

### 流程 B：紧接返回接入页并上传 HTML

`source-delivery.cjs` 明确从新建项目直接 `goto(#setup)`，断言旧标题、用途、反馈清空并收起，再上传另一份 HTML，断言标题采用新文件内容推导；该定向表单回归通过。其后的**真实生图、审批、ZIP 解压与 manifest/文档/图片及未审批项核验未完成**。

### 流程 C：服务器只读源码

未完成。`on-demand.cjs` 需要线上不存在的 `/fixture/*` 测试夹具；未连接 `/host/root/code/frontloom-stage4b` 完成候选、选页分析和真图流程，也未生成代码差异预览。未调用 `/apply`，未触碰宿主机部署。

## 双视口视觉回归与截图

`source-delivery.cjs` 在 375px 与 1440px 两种视口检查页面宽度未溢出，脚本经过的阶段顶栏读数为 105px / 64px；这是自动化几何断言，不是全阶段逐屏目视验收。接入、盘点、文档、设计、审阅、代码/交付全阶段的双视口截图与审美检查**未完成，本报告没有关键截图附件**。

## 阻断与发版结论

- 当前证据未证明三条真实生图流程、审批及交付 ZIP 内容完整正确，亦未完成流程 C 与双视口全阶段目视核验。
- 线上 fixture 测试入口缺失，使既有 `on-demand.cjs` 无法直接用于线上验证；不能用模拟测试替代约定的真实流程。
- **明确结论：不放行推送开源版 `main` 或部署 8794。** 这不是因为 8795 的 403；该判断已更正为 `curl` 访问正常。需要提供/准备可安全使用的线上测试项目夹具或采用真实 UI 流程继续验证，再完成真实生图与 ZIP 检查、流程 C、截图和控制台网络检查。

## 安全边界

本轮没有改动业务代码，没有触碰 8794、`/root/code/frontloom` 主工作树文件或 `main`，未调用 `/apply`，未更改 `/app/data`。本报告记录已完成和未完成项目，不将模拟/定向自动化冒充真实模型验收。
