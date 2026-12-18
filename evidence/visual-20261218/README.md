# 设计写码流程补验记录（2026-12-18）

## 验证对象

- 固定测试仓：`/root/code/frontloom-test`
- 分支：`test`
- 已复用版本：`a8b177c9e879c5b949715e862e176e17beb3e649`（`a8b177c`）
- 隔离渲染镜像：`frontloom-render-check:nav254-local`
- 镜像摘要：`sha256:356e79f1e7de1f8ce453afdb0cb48eaea759a8623f005117c83f6ab7157209d1`
- 渲染服务源码摘要与当前版本一致：由 `scripts/check-navigation-offline.sh` 在运行前校验 `app.py`、`navigation.py`

## 上一轮 543 通过、13 跳过的原因

13 项全部来自 `tests/test_visibility_flow.py` 的隔离 Chromium 用例：

- 12 项参数化 `test_generated_switch[...]`：未设置 `TEST_RENDER_IMAGE` 时跳过；
- 1 项 `test_original_unconditional_hide_loses_navigation_at_all_widths`：同样要求隔离 Chromium。

这不是代码失败，也不是用例本身不可运行。补验设置为固定兼容镜像后，13 项全部实际运行并通过。

## 完整结果

### 全量测试

```text
TEST_RENDER_IMAGE=frontloom-render-check:nav254-local
python -m pytest -q -rs --tb=short
556 passed, 1 warning, 62 subtests passed in 469.24s (0:07:49)
```

没有跳过项。唯一 warning 是测试依赖的 Starlette/httpx 弃用提示，不影响结果。

### 固定离线导航与视觉安全入口

```text
bash scripts/check-navigation-offline.sh
109 passed, 1 warning in 455.99s (0:07:35)
```

该入口实际覆盖：

- 13 个原导航/隔离浏览器故障分支及原始无条件隐藏故障复现；
- 桌面与窄屏视口、导航替代菜单、键盘可达性、被覆盖控件、未知状态；
- 共享整批两次纠正额度、续跑继承、unknown 不重发、无改善/恶化停止；
- 差异可见但纯视觉 review 可继续到用户确认；
- 确认前不写回、确认后只写一次；
- 版本摘要失效、文件变化、旧回执和旧授权失效保护；
- 失败、缺截图、服务失败与几何问题的分流。

## 双视口截图

以下截图由同一兼容镜像、断网、无运行中服务生成，未接触真实会话、真实项目或真实模型。截图对应初始接入页，用于核对实际浏览器桌面/手机布局；完整视觉 gate 结果见 `home-result.json`。

- [桌面 1440×900](home-1440x900.png)
- [手机 390×844](home-390x844.png)

渲染结果：`passed`，无 `page_error`、横向溢出、主区域大幅变窄或其他 issue。

## 结论

补验已解除原先 13 项“未执行”缺口。现有实现满足：布局仅因无法判断时先进入隔离浏览器实测；页面完整、无大块错位、功能和其他页面无损才通过；明显纯视觉差异进入可查看差异并等待用户确认，轻微差异不拦；源码安全保护、整批最多两次额外纠正、版本失效保护继续有效。

本补验未启动 8795、未调用真实模型、未写回部署，也未对正式源目录或真实会话项目执行操作。
