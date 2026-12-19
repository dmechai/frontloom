# #317 只读复核包：共享源码上下文与页面编辑边界

## 用途与限制

此目录是供 #317 独立复核的只读材料快照，**仅供审查；不得合并、部署或用于写回**。内容从固定 `/root/code/frontloom-test` 检出读取；未修改该检出的文件。

## 复核对象

- 固定分支：`test`
- 基线（提交父项）完整 SHA：`0f2fa00c2131b036454820dc5e955086d737e691`
- 被复核提交完整 SHA：`71eef31e5249e92eb160ff9c55ee894d1b4cae93`
- 提交主题：`fix(generation): provide shared sources as read-only context`
- 精确差异：`change.patch`，即基线到上述提交，仅限下列三个文件

## 文件快照与 SHA-256

| 快照 | SHA-256 |
|---|---|
| `frontloom/app.py` | `c50e624769811f38dcf4997dca346cb358f22d1e29c1d4c3924467145ed8fd04` |
| `tests/test_implementation_context.py` | `99ca507253e2b49dcf8543fc80029227c977cb7be77eaf13b3ef6fb74251454b` |
| `tests/test_failed_page_evidence.py` | `172880b92c4b1bb0b32d1119511b0063bb2dd76388211165de83e6d0987078ae` |

上述快照字节与目标提交中的文件一致；复核时可用表内摘要校验。补丁包含该提交相对父提交的完整精确文本差异。

## 固定检出状态说明

生成快照时固定检出 `HEAD` 为上述目标提交。`compose.yaml` 原有未提交差异及无关未跟踪文件均未纳入本包，也未改动。此包作为独立审查材料，不改变固定检出。
