# 独立浏览器渲染体检服务与写回门禁（第二期后端）

本服务在独立容器中打开一次性候选静态副本，不在 Front Loom 主应用进程内启动浏览器，也不执行构建命令或访问用户指定网址。服务仅绑定容器内部网络的 `8090` 端口；公网上传的临时源码不调用此服务，只能静态检查，且不会被标记为真实渲染通过。

## 运行依赖和隔离

- 基础镜像：`mcr.microsoft.com/playwright/python:v1.52.0-noble`，内含对应版本 Chromium、Python Playwright 与系统浏览器依赖。
- Python 包锁定在 `frontloom/render_service/requirements.txt`：FastAPI、aiohttp、Playwright、Uvicorn。运行时不安装依赖、不执行上传项目的安装或构建脚本。
- Docker Compose 为服务设置只读根文件系统、非 root `pwuser`（构建校验并固定为 `1001:1001`）、`cap_drop: ALL`、`no-new-privileges`、内部网络、单 worker、单浏览器并发、1024 MiB 内存、0.75 CPU、128 PID、128 MiB `/dev/shm`、96 MiB 临时目录。每任务最长 75 秒、单页面最长 15 秒;异常时关闭浏览器并清除任务副本。Compose 中的限制应由运维在目标 Docker 版本确认实际生效。
- Chromium 页面请求由 Playwright 路由拦截，仅允许该请求对应的本地临时静态服务；外部网址、内网和云元数据请求一律中止。运行容器所在 Docker 网络使用 `internal`，自身没有外网路由。
- 首批检测入口为候选中的静态 HTML，依序按 1440×900、390×844、1023×900、1024×900、1025×900 检查空白、横向溢出、主内容 35% 以下的左侧窄栏/相邻空置、可见控件遮挡及页面脚本错误。缺 HTML、服务不可用、超过资源上限、框架需构建或检查失败均硬拦截；居中窄表单不按窄栏事故误判。服务只做浏览器检查；主应用在静态校验后使用已配置的文本渠道进行视觉验收，服务不持有模型凭据。

## 接口与验证边界

内部 `POST /v1/check` 仍传 `files`、`entries`、`candidate_sha256`，另有两个默认关闭的布尔字段。`capture` 在每个入口的全部五条 `checked` 记录中返回 `png`（首屏 PNG 的 Base64，总原图不超过 12 MB），结构摘要含 `primary`、`regions`、`controls`、`bodyTextLength` 和 `pageWidth`。`workspace` 仅供主应用在自改版使用：`index.html` 单独检查未连接的工作台首页，已连接的项目接入页和其余阶段在 `index.html` 后带 `#setup`、`#inventory`、`#spec`、`#design`、`#design-review`、`#implementation`，使用固定示例项目、只读接口替身与本地字体回退，等待连接状态和当前阶段一致。外部字体请求由本地空样式应答，不对外连接。普通站点不接受任意片段或地址。结果仅覆盖这些入口、状态和视口，不代表已测试真实登录、所有弹窗或长页的全部滚动位置。

主应用按原浏览器文本模型配置及环境变量回退调用模型，附批准图和两端实景；仅回归入口以修改前为参照。结构摘要和一次性图片读数一并核对，不采信模型自报通过。模型须支持多图；响应缺失、读图失败、版本或入口不匹配均拦截。模型返回的问题仅按白名单映射为中文，不返回其原文。单次对照最多 60 秒，修复请求最多 90 秒，整批检查与自动修复共用 600 秒预算；修复只接受已涉及的 CSS 或 HTML 样式声明，拒绝脚本、隐藏和越界修改。每个候选重查全部入口。原始截图只短时驻留在进程内；重启或缓存淘汰不会放宽写回校验。

### 供前端使用的契约

以下相对路径前缀为 `/api/implementation/{project_id}`，使用同一浏览器会话。不要把模型配置、图片或源码写入前端日志。

| 接口 | 约定 |
| --- | --- |
| `POST /jobs` 或 `/plan` | 原参数外可传 `auto_repair`，默认 `true`。`false` 只跳过修复。直接方案或异步结果的 `proposal` 中读取 `render_check`。`ready` 仅表示可看方案，不代表可写。 |
| `GET /jobs` | 原有生成进度后，`stage` 为 `rendering`、`comparing`、`repairing`，读取 `page`、`pages`、`completed/total`、`rounds`。按阶段解释计数，渲染服务整批返回前不推测进度。 |
| `GET /images/{version}/{ref}` | `version` 为体检版本，`ref` 取逐页 `images.approved` 或 `images.before/current` 的 `1440`、`390` 及该页报错宽度的键（按原入口与状态配对）。只回同会话 PNG，禁止缓存；最长 30 分钟，共享内存上限 48 MB。缺图或已失效则提示重检，不拿其他页补图。 |
| `POST /repair-page` | `token` 为当前方案令牌，另传 `page_id`；返回后轮询 `/jobs`。一次仅修一个有问题的目标页，仍全量复查；不重置 `rounds`，须使用新方案令牌。 |
| `POST /jobs/cancel` | 停止进行中的检查或放弃待确认方案；已进入写入事务时不能打断。 |
| `POST /apply` | 传 `token`；仅 `minor` 可以额外传 `accept_minor_version`，必须在用户明确接受后传本次 `render_check.version`。无证据、旧版、硬拦或未验证均不写入。成功返回 `task_id`、`source_state`、`preview_state` 和原部署回执；`POST /deploy` 沿用 `deployment_token` 作为 `token`，不新增授权步骤。 |
| `GET /delivery-state` | 分开读取 `source_state`、`preview_state`、`task_id`、`active` 和 `can_restore_source`、`can_restore_preview`。写回不等于切换，`unknown` 不表示成功。 |
| `POST /restore-source`、`POST /restore-preview` | 前者 `token` 传写回 `task_id`，保护后续编辑并撤销部署资格；后者传当前 `active`，仅切换预览指针。部分写入失败继续用原 `/restore`。 |

`render_check.status` 与 `pages[].status` 均取 `unverified`（未验证）、`layout`（布局硬拦）、`design`（设计硬拦）、`minor`（轻微视觉差异）、`passed`（通过），`label` 为中文。逐页有 `page_id`、`issues[]`（`code/message/width/action`），成功定位后还有 `entry/title/regression/images`；`history` 记录每轮问题及是否采纳，`stop_reason` 说明提前结束原因。没有结果或历史记录缺字段一律不能当作通过。公网上传仍用 `/api/projects/inspect-upload`，返回 `render_verified:false` 和 `render_check.status=unverified`，绝不发送给浏览器服务。

## 安装专属策略（dmemain，Linux x86_64）

在部署主机使用同一版仓库，从仓库根目录执行。只安装与渲染容器同名的独立规则，不替换 `docker-default`，不修改全局 sysctl。首次部署先加载，再创建容器。升级时先在隔离环境验收，避免替换运行中容器的同名策略。

```sh
set -eu
test "$(uname -m)" = x86_64
test "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns)" = 1
sudo install -m 0644 security/render-check/frontloom-render-check /etc/apparmor.d/frontloom-render-check
sudo apparmor_parser -r /etc/apparmor.d/frontloom-render-check
sudo grep -Fx 'frontloom-render-check (enforce)' /sys/kernel/security/apparmor/profiles
docker compose config -q
```

策略改编自 `github.com/moby/profiles` 的 `apparmor/template.go` 和 `seccomp/default.json`（Apache-2.0，见 `security/render-check/LICENSE`）。AppArmor 以 Docker 默认模板为基础，限定同名进程互通，增加 `userns`，保留挂载拒绝规则。seccomp 保持默认拒绝，删去需要额外 capability 的许可，按本机审计和跟踪仅增加以下调用。

- `clone` 参数严格等于 `0x10000011`、`0x70000011` 或 `0x20000011`，分别用于探测、创建隔离的浏览器子进程和渲染进程。三者都包含 `SIGCHLD`。
- `unshare` 仅允许 `CLONE_NEWUSER`。允许 `chroot` 系统调用供 Chromium 在子用户命名空间内使用，未给容器增加任何能力。未开放 `setns`、`mount`、`pivot_root`、`clone3` 或 `io_uring`。

Playwright 显式配置 `chromium_sandbox=True`，启动失败则本次体检返回 503，不重试无沙箱模式。更新浏览器、内核、Docker 或策略后重新验证。四请求串行压测的历史峰值为 672 MiB，主机可用约 2.4 GiB，内存上限提高到 1024 MiB 后相对该峰值预留 352 MiB，保持并发 1。

仅做隔离验收时可用独立 Compose 项目，不启动主应用。确认项目名未占用，测试结束后移除该项目。

```sh
docker compose -p render-qa up -d --build --no-deps --wait render-check
docker compose -p render-qa exec -T render-check python - < scripts/check-render-sandbox.py
docker compose -p render-qa down
```

## 8795 独立容器部署

先构建镜像并在受限环境中传入镜像，不要求 8795 业务容器内临时联网安装：

```sh
docker build -t frontloom-render-check:1.52.0 -f frontloom/render_service/Dockerfile frontloom/render_service
docker save frontloom-render-check:1.52.0 -o frontloom-render-check-1.52.0.tar
```

在目标主机用安全渠道传递镜像归档并执行 `docker load`。创建只供 8795 主容器和渲染服务互通的无外网网络，将现有 8795 容器加入该网络；**不要**把渲染服务接入公网或挂载 `/var/lib/frontloom-preview-8795/data`、`publish-data`、源码目录或宿主机 `/`：

```sh
docker network create --internal frontloom-render-8795
docker network connect frontloom-render-8795 frontloom-preview-8795-<短SHA>
```

使用由运维密钥管理器生成的随机内部令牌，并将同一个值注入主应用容器和渲染容器的 `RENDER_SERVICE_TOKEN`。不要把令牌写入 shell 历史、提交到仓库或日志。渲染容器启动示例（容器名需唯一）：

```sh
: "${RENDER_SERVICE_TOKEN:?请先注入内部令牌}"
export RENDER_SERVICE_TOKEN
docker run -d --name frontloom-render-check-8795 --restart unless-stopped \
  --network frontloom-render-8795 --read-only --init \
  --user 1001:1001 --cap-drop ALL --security-opt no-new-privileges \
  --security-opt apparmor=frontloom-render-check \
  --security-opt seccomp="$PWD/security/render-check/seccomp.json" \
  --memory 1024m --cpus 0.75 --pids-limit 128 --shm-size 128m \
  --tmpfs /tmp:rw,noexec,nosuid,size=96m,mode=1777 \
  --tmpfs /var/lib/frontloom-render:rw,noexec,nosuid,size=96m,uid=1001,gid=1001,mode=0700 \
  -e RENDER_SERVICE_TOKEN \
  -e RENDER_WORK_ROOT=/var/lib/frontloom-render \
  frontloom-render-check:1.52.0
```

8795 主应用通过 `RENDER_CHECK_URL=http://frontloom-render-check-8795:8090` 及相同令牌访问。变更主应用容器的环境变量需要按正常部署流程重建容器；不要在本任务开发期间重启 8795。健康探活：

```sh
docker exec frontloom-render-check-8795 python -c "from urllib.request import urlopen; print(urlopen('http://127.0.0.1:8090/healthz', timeout=3).read().decode())"
docker exec -i frontloom-render-check-8795 python - < scripts/check-render-sandbox.py
docker exec frontloom-render-check-8795 sh -c 'id; grep . /proc/self/attr/current; grep -E "CapEff|NoNewPrivs|Seccomp" /proc/1/status'
```

启动和 `/health`（兼容 `/healthz`）均在工作目录及临时目录 `/tmp`（若设置则使用 `TMPDIR`）创建、写入并删除探针文件，失败时拒绝启动或返回 503。健康检查不启动浏览器。请在空闲候选容器内运行上述脚本，确认主进程与渲染进程均未禁用沙箱，渲染进程有嵌套 PID 命名空间和额外 seccomp 过滤器，正常页五视口通过，16% 窄栏返回 `blocked` 和 `narrow_primary`。脚本还验证嵌套盘点页窄栏与五视口截图。主应用将问题映射为逐页结果，在写回和发布两处核验凭证。任一检查失败不得切换。

## 压测与资源验证

在接入主应用后，使用 8795 的测试工作区分别执行正常页面、16% 窄栏事故、多 HTML 页面和故意挂起页面的写回/发布演练。以下命令观察限制和失败关闭行为；健康探活成功不等于完整体检通过：

```sh
docker stats --no-stream frontloom-render-check-8795
docker inspect --format 'memory={{.HostConfig.Memory}} cpu={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}} shm={{.HostConfig.ShmSize}}' frontloom-render-check-8795
docker exec frontloom-render-check-8795 sh -c 'df -h /tmp /var/lib/frontloom-render /dev/shm; ps -eo pid,ppid,rss,comm --sort=-rss | head -20'
```

通过工作区重复同时发起至少 4 次体检请求，确认浏览器并发始终为 1、其余请求按序排队且总预算超时后写回/发布维持原版；分别在健康压力前后检查内存与临时目录回落。超过单容器限制或请求超时必须由主应用拒绝，不得降级成静态规则放行。由于宿主资源有限，不在业务容器内拉浏览器或共享使用 `/tmp` 缓存。

## 适用范围与当前边界

写回门禁只对服务端可读的静态 HTML/CSS/JavaScript 候选运行真实浏览器；每个 HTML 入口重复检查所有目标视口。JS 只在 Chromium 沙箱中运行，浏览器不能连外网或其他内网资源。需要安装依赖、执行构建、依赖后端 API 或用户登录态的项目在第一期无法判为通过，写回拦截并说明未真实渲染，不得绕过。`8794` 上传源码路径继续只读流式文本检查，不调用浏览器服务、不执行上传代码、不构建、不安装依赖、不访问用户地址。
