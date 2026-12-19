# #317 后续修复只读复核包：排除多页面共享可写范围

## 用途与限制

此目录仅供 #317 对后续修复做独立只读审查。**不得合并此复核包、部署或用于写回**。材料从固定 `/root/code/frontloom-test` 的 `test` 检出导出；检出本身未被复核包操作修改。

## 复核对象

- 固定分支：`test`
- 基线（父提交）完整 SHA：`71eef31e5249e92eb160ff9c55ee894d1b4cae93`
- 修复提交完整 SHA：`d9cb82c24c004cc7039d817b05fe240fd386e179`
- 提交主题：`fix(generation): exclude shared files from page-only edits`
- `change.patch` 是该提交相对父提交的精确完整差异，仅涉及以下两个文件。

## 完整快照及 SHA-256

| 文件 | SHA-256 |
|---|---|
| `frontloom/app.py` | `c607d695a5a0cdbe9d9ee17d326aa8e29c48ad7b61840244f3d4087e92eae8ee` |
| `tests/test_plan_recovery.py` | `abd630b2c37f0355ef9d3010f158707d7b197083e1b7b44370e5565c816e2e3d` |
| `change.patch` | `080240f10c9df6787573c8dd674fa01d3842ec5630f2fcf8ea33bdc635ecced8` |

## 本地验证记录

固定检出全量测试：637 passed，14 skipped，64 subtests passed；14 项因隔离 Chromium 环境缺失跳过。针对本修复的 `test_plan_recovery.py`、`test_failed_page_evidence.py`、`test_implementation_context.py` 定向测试通过。未调用真实模型、未改现场数据、未写回、未部署。

## 固定检出其他状态

固定检出原有 `compose.yaml` 修改与无关未跟踪文件保留原样，未加入提交或复核包。复核请依据此提交差异和快照；不要尝试越权访问原检出。
