# 仅供独立只读复核：阻止旧请求覆盖子批引用的父批

禁止合并审查分支、部署、写回或执行快照。固定来源 dmemain `/root/code/frontloom-test` 的 `test`。

- 目标提交：`ead6763e06cc42ede110f4af8c50ea5317262931`
- 父提交：`8d3870eca6cdd3e52eb030c257e35440d3a0db7c`
- `changes.diff.txt` 为完整增量；`before/` 和 `after/` 各含三个完整文件的 Git 快照，仅追加 `.txt`。`FILES.tsv` 列出原路径、blob、大小、SHA256。其他入口与前端上下文见同分支 `review-only/8d3870e/`。

## 请复核

`frontloom/generation.py` 的 `Batch.prepare` 在项目锁内检查独立批次文件。未进入已有重生成记录处理分支时，只要存在子批记录，就拒绝可能原地改写 `generation.json` 的普通请求，包括继续、重启和索引未及时更新的情况。即使没有发送标记也不能改写来源。无法核实的子批文件不视为空目录。独立失败页续跑仍沿用原准入规则；显式核对后重生成仍另建批次。`frontloom/regeneration.py` 同步不再提供会改写被引用父记录的普通继续选项。

`tests/test_regeneration.py` 在临时目录直接调用 `/jobs`、`/plan` 两个路由处理函数，模拟无令牌、无 indexed_batch 的旧请求。覆盖同依据继续与重启、子批未发送且排队或失败、子批已落盘但索引仍指向父批。断言 409、零任务和零模拟调用、索引及父子文件字节不变、无新增批次且锁释放。

修复前 12 个反例均未拒绝；修复后针对性 200 项通过。含隔离 Chromium 的全量 pytest 676 项通过、64 个子测试通过、无跳过，1 条测试客户端依赖弃用警告。未操作现场数据、未调用真实模型、未部署。开发自测不替代独立复核。

在本目录只读校验：

```sh
sha256sum -c SHA256SUMS
```
