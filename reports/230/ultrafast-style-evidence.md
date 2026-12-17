# ultrafast 样式拦截原始证据提取报告

## 结论与边界

2026 年 12 月 17 日，通过 `remote_shell` 直接以 root 访问团队机器 dmemain，按实际发布端口 8795 定位运行容器。本次已取得完整命中声明、候选新增 HTML 节点、运行版本分类器及对应判定分支，原先“无法取得运行版本和命中原文”的缺口已补齐。

命中的完整规则为以下内容，来自日志保存的模型响应前缀，未补写任何声明。

```css
#project .entry-options > .setup-entry-caption { display: none; }
```

运行分类器将 `.setup-entry-caption` 按类名中的 `setup` 归为 `container`，随后将 `display: none` 判为 `scope`，输出“全局/通用布局容器被隐藏”。应用将其转换为本次日志中的 `UnsafePresentation` 422。该过程没有检查实际 DOM 标签，新增节点在候选 HTML 中实际为两个说明用 `span`。

**可以确认存在按类名推断对象的分类精度问题。尚不能确认整份候选安全，也不能据此放行。** 可见规则没有首页或阶段限定，会在满足该选择器的状态下隐藏这两个新增说明节点。后续可能覆盖该声明的规则不在现存日志内，完整级联、响应式效果及跨页实际结果无法验证。

本次请求约 165 秒返回 200，随后应用校验返回 422。该批次的直接阻断点已经定位到应用样式检查，未出现该次请求超时的证据。本报告不作修改长连接超时或流式实现的建议，本任务授权仅为取证。

## 输入材料及前提核验

- 已读取任务 #229 的规格和完整核验回复。其任务分支没有报告目录，相关结论保存在对话中。
- 已读取任务 #212 分支的 `reports/212/ultrafast-run.md`。报告记录的北京时间 20:03:51 至 20:06:36，与本次原日志的 UTC 12:03:51 至 12:06:36 一致。
- #212 记录暂存 0/7、未写入部署，截图为操作工作台的拦截状态。本任务未读取私有会话和项目数据，未重新核对该会话的 entries，也未把这些截图当成候选渲染。
- 实际日志中的模型调用标识为 `gpt-6.3-astra`。上游已换 ultrafast 来自用户确认及 #212 的记录，本任务没有查询上游映射。
- #229 依据默认仓库无法解释拦截的结论，已由本机 `323edad` 分类器及日志原文补充。没有使用本任务旧默认代码推断线上逻辑。

## 本机预检

取证时间为 2026 年 12 月 17 日 UTC 12:27 前后，即北京时间 20:27 前后。

| 项目 | 读取结果 |
|---|---|
| 机器和用户 | `dmemain`，`root` |
| Docker 上下文 | `default` |
| 定位命令 | `docker ps --filter publish=8795` |
| 容器 | `frontloom-preview-8795-323edad` |
| 容器 ID | `a14f8ba3d296` |
| 端口 | `127.0.0.1:8795->8080/tcp` |
| 镜像标签 | `frontloom-preview-8795:323edad` |
| 镜像 ID | `sha256:b1a0c9f38fc8358d7b2a1240296b9ee0006881c03495ebfc026b471d88d3a63a` |
| 工作目录 | `/app` |
| 容器状态 | `running`，重启计数 0 |
| 容器启动时间 | `2026-12-17T11:32:52.659852228Z` |
| 测试源码 | `/root/code/frontloom-test` |
| 测试源码 HEAD | `323edad34995f6ca768ae469e2a36732c44221d0` |
| 测试源码工作区 | 开始和结束时均干净 |

运行容器的三个绑定挂载如下。仅定向读取了第三项中的三个静态源码文件，没有进入用户会话目录。

| 宿主路径 | 容器路径 | Docker 标记 |
|---|---|---|
| `/var/lib/frontloom-preview-8795/publish-data` | `/app/preview-8795` | RW |
| `/var/lib/frontloom-preview-8795/data` | `/app/data` | RW |
| `/var/lib/frontloom-preview-8795/releases/8e5d8a4408ce6640473485801e592eaaf089a70b` | `/host/root/code/frontloom` | RW |

这些是容器现有挂载属性，取证过程中没有写入这些目录。

### 依赖读取

应用容器实际依赖为 Python 3.12.16、FastAPI 0.168.1、uvicorn 0.57.0、httpx 0.29.0、pydantic-settings 2.16.4、Pillow 12.3.0、Node v20.19.2。已读取 `requirements.txt`，上述 Python 包符合其版本范围。

渲染容器 `frontloom-render-check-8795` 显示 healthy，工作目录 `/srv/render-check`，没有绑定挂载。实际依赖为 Python 3.12.3、Playwright 1.52.0、FastAPI 0.115.12。首次尝试在渲染容器读取 Node 版本返回 127，随后按其 Python 服务结构完成依赖读取。没有安装依赖、启动浏览器或调用渲染接口。

没有发 HTTP 请求，因此没有重做首页、配置及初始化接口检查，也没有产生模型或业务请求。

### 运行文件指纹

以下七个文件逐一比较了 `git show 323edad:<path>`、测试源码文件及容器 `/app/<path>`，三份内容均一致。本表只覆盖列出的七个文件，不代表重做了 #212 的全量文件核验。

| 文件 | SHA-256 |
|---|---|
| `frontloom/layout_css.py` | `f87c3b9e09e1b6a72f86378ffe98ee228fd64f2a874d693f40e0670ea1629380` |
| `frontloom/implementation_sources.py` | `0ba6f34fff90465017f7ca4e4fc7e055965fa89594463fc6a0e2f1ec3095e514` |
| `frontloom/run_logs.py` | `9055722cc192dba2765aa54525a768d854d675bdb1aa45795b8d5845ea343f62` |
| `frontloom/app.py` | `4d896da297d580cb53bceb90333ad1da4703fc8ab7c84f10301e30a79e026fe4` |
| `frontloom/static/index.html` | `8cf894a5149310d8c51911c0523a2d029ad7bfdfde6e5a1f22bbd7de6f9d4bb5` |
| `frontloom/static/workspace-layout.css` | `d00f568840194862f2ff3d9b097a9041676389b2b886df6059e63fd04501711f` |
| `requirements.txt` | `798bdea631cc6cd9ffe30cb502c278085648003e510b841131fcf0363d84cd34` |

历史写回副本与运行应用属于不同版本，不假定两者完全相同。

| 历史写回副本文件 | SHA-256 | 与 323edad |
|---|---|---|
| `frontloom/static/index.html` | `4525008d2d281d5c532be4e485b9c083c35d3775a1a86725f9c9b7e3b8f2fca6` | 不同，相关入口片段一致 |
| `frontloom/static/workspace-layout.css` | `d00f568840194862f2ff3d9b097a9041676389b2b886df6059e63fd04501711f` | 相同 |
| `frontloom/static/workspace.js` | `ba43ae5637733ea74024ad569f054cda0359899753386435fdd465f582e0d619` | 不同，相关路由片段一致 |

## 日志原始证据

读取文件为以下路径。

```text
/var/lib/frontloom-preview-8795/data/logs/run-2026-12-17.jsonl
```

文件共 624 行、1,379,167 字节，读取前后大小和 SHA-256 均一致。当天仅发现这一份同日期 JSONL 卷。

```text
37fc76f8ea6947baf4cdb04a130e0a6b75b4182f87f3570b9248a28cd3a17a64
```

本报告只提取目标运行的 619 至 624 行。原日志中的 `workspace_id`、`project_id`、`reference_path` 未收入报告，没有复制其他批次、会话凭据或渠道设置。下面保留的 run_id 用于定向关联运行日志。

```text
34c5877ff44442bc94d3fcfba75727fb
```

| 行号 | UTC 时间 | 阶段及事件 | 结果 |
|---|---|---|---|
| 619 | 12:03:47.992136 | plan started | 批次开始 |
| 620 | 12:03:51.277628 | page_attempt started | 第 1 次页面尝试 |
| 621 | 12:03:51.280728 | relay started | 单次中继开始 |
| 622 | 12:06:36.307088 | relay finished | HTTP 200，165026.185ms，error 为 null |
| 623 | 12:06:36.512289 | page_attempt finished | HTTP 422，UnsafePresentation，165234.587ms |
| 624 | 12:06:36.513951 | plan finished | HTTP 422，UnsafePresentation，168521.795ms |

以上六条均为 `write_ms=0`。第 622、623 行的 `response_summary` 均恰好 4000 个字符，内容相同，且 `response_truncated=true`。摘要解码后 UTF-8 字节的 SHA-256 如下。

```text
7788d3a2b588b2fb0318ac5fefa19177fb918d17063627745bf73e9d465c7bb6
```

第 623、624 行 error 原文一致。

```text
frontloom/static/workspace-layout.css: 全局/通用容器布局或显隐范围无法确认（选择器 #project .entry-options > .setup-entry-caption）；保持安全拦截。
```

### 候选 HTML 的完整 new 字段

从摘要内的第一个编辑项提取。操作为 `replace`，目标为 `frontloom/static/index.html`。原片段只有两个按钮，候选在它们后面新增两个说明节点，完整 new 字段共 639 字符。

```html
    <div class="entry-options">
      <button id="sourceStart" class="quiet workspace-control" type="button" aria-pressed="true" aria-controls="connectPanel" data-en="Connect source">接入源码</button>
      <button id="scratchStart" class="quiet workspace-control" type="button" aria-expanded="false" aria-controls="scratchDesignForm" data-en="Start from scratch">从零设计</button>
      <span class="setup-entry-caption setup-source-caption" data-en="Connect an existing server project">从服务器接入已有项目</span>
      <span class="setup-entry-caption setup-scratch-caption" data-en="Create a new design without source code">无需源码，创建全新设计</span>
    </div>
```

该片段在日志中闭合，完整命中声明也在截断点之前。不能把“候选全文缺失”理解为“命中声明也缺失”。

### 候选 CSS 实际保留的前缀

第二个编辑项为向 `frontloom/static/workspace-layout.css` 执行 `append`。以下是日志可以恢复的全部 628 字符前缀，开头包含两个换行。最后一行本身就被截断，没有补齐。注释和其他英文均保持原文。

```css


/* /#setup — approved entry composition. The root dashboard retains its own layout.
   Composition values below are local design proposals; shared controls keep their sizing. */
#project .entry-options > .setup-entry-caption { display: none; }

#project.setup-workspace:is([data-workspace-stage='setup']:not([data-workspace-home]) #workspace #project) {
  color: var(--fl-ink);
  margin-block-start: var(--fl-space-5);
  min-width: 0;
  padding-inline: 0;
}

#project:is([data-workspace-stage='setup']:not([data-workspace-home]) #workspace #project) .setup-intro {
  margin-block-end: var(--fl-space-5);
}
#project:is([data-wo
```

末尾的未闭合内容只反映日志截断，不能用来认定原模型响应 CSS 语法错误。后续显示规则、断点规则、其他编辑及完整候选长度均不可从该日志恢复。

## 分类器与判定分支

以下路径和行号全部对应 `323edad34995f6ca768ae469e2a36732c44221d0`，不对应本报告所在任务分支的默认代码。

### 对象分类依赖末端类名

`frontloom/layout_css.py:183-203` 中的相关原文如下。

```python
def _selector_objects(selector: str):
    result=[]
    structural = re.compile(r'(?:^|[-_])(?:page|workspace|content|container|layout|panel|column|grid|main|project|projects|recent|inventory|setup|pane)(?:$|[-_])',re.I)
    for group in selector.split(','):
        parts=group.strip().split()
        if not parts: return None
        target=parts[-1]
```

同一函数在第 197 至 198 行按单个类名或 ID 进行判断。

```python
        elif re.fullmatch(r'[.#][\w-]+', target):
            result.append('container' if structural.search(target[1:]) else 'local')
```

对本次选择器，`target` 为 `.setup-entry-caption`，去掉前导点后，结构正则在开头匹配 `setup-`。因此返回 `['container']`。函数参数只有选择器，没有 DOM，也没有检查 `span` 标签或该节点是否包含布局内容。

### 隐藏容器风险分支

`frontloom/layout_css.py:216-258` 会先解析 before、after，并按条件链、选择器及属性分组。已存在的相同声明会被扣除。`display` 属于第 7 行的 `_LAYOUT_PROPS`。

第 251 至 253 行如下。

```python
            elif prop in {'display','visibility'} and (value.lower() == 'none' if prop == 'display' else value.lower() == 'hidden'):
                if set(objects) == {'container'}: risks.append((selector,'scope','全局/通用布局容器被隐藏'))
                else: risks.append((selector,'local_visibility','局部控件或内容被隐藏，影响无法确认'))
```

第 206 至 213 行的 `_safe_narrow_visibility` 只处理以 `body[data-…]` 开头、能找到既有 display 规则的特定收窄形式。本次选择器以 `#project` 开头，不满足该例外。命中规则自身没有 `@media` 等条件链。

### 应用错误转换

`frontloom/implementation_sources.py:345-356` 取第一个风险，遇到 `scope` 抛出下列错误。

```python
            introduced_risks = _layout_risk_rules(after, before=before or '', path=name)
            if introduced_risks:
                selector, kind, reason = introduced_risks[0]
```

```python
                if kind == 'scope':
                    raise UnsafePresentation(422, f'{name}: 全局/通用容器布局或显隐范围无法确认（选择器 {selector}）；保持安全拦截。')
```

这与日志错误逐字一致。该命中来自布局风险分类器，不是旧的 `_validate_css_page_isolation` 通用选择器正则，也不是按钮伪元素宽度检查。

`frontloom/app.py:3699-3710` 调用 `validate_implementation`，遇到 `UnsafePresentation` 直接抛出。第 4179 至 4182 行把该异常转换为失败状态及 `source_state=unchanged`、`preview_state=unchanged` 的结果。日志只显示本页第 1 次尝试，没有自动重试模型。

### 内存最小复现

本次在 dmemain 宿主 Python 中读取该提交的 `layout_css.py`，使用无 I/O 的 `HTTPException` 替身替换其 FastAPI 导入，只执行分类器函数。没有导入应用，没有创建缓存，没有网络访问。

输入 before 为该提交的原 `workspace-layout.css`，与历史写回副本该文件的 SHA-256 一致。输入 after 为 before 加上日志中完整可得的那一条命中规则。没有把截断前缀当成完整候选，也没有伪造缺失后缀。

实际输出如下。

```json
{
  "declarations": [
    {
      "selector": "#project .entry-options > .setup-entry-caption",
      "selectors": ["#project .entry-options > .setup-entry-caption"],
      "prop": "display",
      "value": "none",
      "chain": []
    }
  ],
  "objects": ["container"],
  "risks": [
    [
      "#project .entry-options > .setup-entry-caption",
      "scope",
      "全局/通用布局容器被隐藏"
    ]
  ]
}
```

此复现验证了该声明足以触发同一判定。原整份候选的实际首个命中由日志错误直接证明，未对缺失的整份候选进行重放。

## 作用范围证据

### 既有 DOM 与候选节点

运行版本及历史写回副本的 `frontloom/static/index.html:28` 均为以下节点。

```html
<section id="project" class="setup-workspace" aria-labelledby="projectTitle">
```

两者第 47 至 50 行的 `.entry-options` 原片段均只有 `sourceStart` 和 `scratchStart` 两个按钮，与候选 replace 的 old 字段一致。对运行版本受版控应用源码检索 `setup-entry-caption`，无既有引用。对本次读取的历史副本 index.html 也没有该类。

候选完整 HTML 片段证明该规则直接命中两个新增说明 `span`。选择器要求 `.setup-entry-caption` 是 `.entry-options` 的直接子节点，同时位于 `#project` 内。它不直接选择 `#project` 容器、不直接隐藏两个按钮，也没有直接作用于其他兄弟阶段容器的选择器。

### 首页和接入页共享根节点

运行版本和历史副本的 `frontloom/static/workspace.js:111-119` 相关逻辑一致。

```javascript
  const hash = location.hash;
  document.body.toggleAttribute('data-workspace-home', hash === '');
  const stage = ['', '#workspace', '#setup', '#project', '#connectPanel', '#projectHistory'].includes(hash) ? 'setup'
    : ['#spec', '#briefs', '#specHeading', '#briefsSharedPanel', '#briefsPagePanel'].includes(hash) ? 'spec'
      : ['#design-review', '#designPageReview', '#orphanDesignArchive'].includes(hash) ? 'review'
        : designRoutes.has(hash) ? 'design'
          : ['#implementation', '#handoff', '#implementationReview'].includes(hash) ? 'write' : 'inventory';
  const enteringDocs = stage === 'spec' && document.body.dataset.workspaceStage !== 'spec';
  document.body.dataset.workspaceStage = stage;
```

因此，空 hash 首页和 `#setup` 接入页共享 `setup` 阶段。命中规则本身没有 `data-workspace-home` 排除条件，也没有 `data-workspace-stage` 限制。它会在所有满足该 DOM 关系的状态中参与级联。

原 CSS 也有依首页、连接状态和展开状态控制 `.entry-options` 显隐的规则，例如 `frontloom/static/workspace-layout.css:42`。

```css
body[data-workspace-home][data-project-connected=true] #workspace #project:has(#switchProject[aria-expanded=false]) :is(.entry-options,#connectPanel,.setup-footer) { display:none; }
```

这证明需要结合既有状态和候选后续规则判断实际可见结果。不能仅凭候选注释“首页保留自身布局”证明影响被限制，也不能仅凭一个 `display: none` 证明已发生跨页污染。

### 已证实与未证实

| 问题 | 本次证据能够支持的结论 |
|---|---|
| 具体命中什么 | 完整的新增说明节点隐藏规则 |
| 为什么显示为容器风险 | 分类器类名正则匹配 `setup-`，返回 container，进入 scope 分支 |
| 是否直接隐藏项目主容器 | 该选择器的直接目标为两个候选 span，没有直接选择主容器 |
| 是否只限项目接入页 | 命中规则自身没有限定，首页与接入页共享根节点 |
| 是否会隐藏已有关键按钮 | 该规则不直接选择按钮，完整候选其他规则不可得 |
| 后续是否重新显示说明 | 日志后缀缺失，无法核实 |
| 是否有主列过窄、大段空白或窄屏问题 | 没有完整候选渲染证据，无法核实 |
| 是否可定为整批误报并放行 | 证据不足，仍应保留原安全停止状态 |

## 日志缺失与访问失败的区分

`frontloom/run_logs.py:14` 设置摘要上限为 4000。第 19 至 26 行明确删除 prompt 和完整 response，并只保留字符串前缀。

```python
RESPONSE_SUMMARY_LIMIT = 4000
```

```python
def _safe_record(record):
    safe = {key: value for key, value in record.items() if key not in {'prompt', 'response'}}
    response = record.get('response')
    if isinstance(response, str) and response:
        safe['response_summary'] = response[:RESPONSE_SUMMARY_LIMIT]
        if len(response) > RESPONSE_SUMMARY_LIMIT:
            safe['response_truncated'] = True
    return safe
```

本次文件、源码、挂载路径均读取成功。两份相同摘要也均带截断标记，足以认定**当前日志没有保存完整候选后缀**。这不属于 SSH 访问失败、仓库找错或聊天显示截断。日志没有完整 response 字段，也未保存 prompt。

不能断言其他位置绝对不存在候选。本任务没有读取私有会话、内存转储或其他项目数据，不越过授权边界寻找副本。当前获准日志材料只能恢复完整命中规则、完整该项 HTML 替换及 628 字符 CSS 前缀。

## 操作边界与交付

- 直接使用 dmemain 的 remote_shell，没有外部 SSH，没有读取 SSH 凭据。
- 仅读取目标日志、版本源码、定向历史静态文件、容器状态和依赖元数据。
- 未重发模型、未生图、未打开原私有浏览器会话、未请求业务接口。
- 未修改测试源码、日志、候选、业务数据、配置、容器或服务。
- 未操作 8794、main 或中转，未重启、部署、切换预览或绕过安全检查。
- 只在本任务分支新增本报告，按任务要求保存较长脱敏证据。

现有证据已经足以解释这条拦截的机械原因。后续若评估分类器修复，需要同时保留真实容器隐藏、跨页污染和硬禁项的拦截，并把说明 span 与真实容器区分开。完整候选后缀及候选渲染仍为空缺，本报告没有以推测填补它们，也没有派发或实施修复。
