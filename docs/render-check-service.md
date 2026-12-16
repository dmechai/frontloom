# 独立浏览器渲染体检服务（第一期）

本服务在独立容器中打开一次性候选静态副本，不在 Front Loom 主应用进程内启动浏览器，也不执行构建命令或访问用户指定网址。服务仅绑定容器内部网络的 `8090` 端口；公网上传的临时源码不调用此服务，只能静态检查，且不会被标记为真实渲染通过。

## 运行依赖和隔离

- 基础镜像：`mcr.microsoft.com/playwright/python:v1.52.0-noble`，内含对应版本 Chromium、Python Playwright 与系统浏览器依赖。
- Python 包锁定在 `frontloom/render_service/requirements.txt`：FastAPI、aiohttp、Playwright、Uvicorn。运行时不安装依赖、不执行上传项目的安装或构建脚本。
- Docker Compose 为服务设置只读根文件系统、非 root `pwuser`（构建校验并固定为 `1001:1001`）、`cap_drop: ALL`、`no-new-privileges`、内部网络、单 worker、单浏览器并发、1024 MiB 内存、0.75 CPU、128 PID、128 MiB `/dev/shm`、96 MiB 临时目录。每任务最长 75 秒、单页面最长 15 秒;异常时关闭浏览器并清除任务副本。Compose 中的限制应由运维在目标 Docker 版本确认实际生效。
- Chromium 页面请求由 Playwright 路由拦截，仅允许该请求对应的本地临时静态服务；外部网址、内网和云元数据请求一律中止。运行容器所在 Docker 网络使用 `internal`，自身没有外网路由。
- 首批检测入口为候选中的静态 HTML，依序按 1440×900、390×844、1023×900、1024×900、1025×900 检查空白、横向溢出、主内容 35% 以下的左侧窄栏/相邻空置、可见控件遮挡及页面脚本错误。缺 HTML、服务不可用、超过资源上限、框架需构建或检查失败均硬拦截；居中窄表单不按窄栏事故误判。设计图对照与自动修复在第二期，不应把本服务结果描述成视觉相似度验收。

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

启动和 `/health`（兼容 `/healthz`）均在工作目录及临时目录 `/tmp`（若设置则使用 `TMPDIR`）创建、写入并删除探针文件，失败时拒绝启动或返回 503。健康检查不启动浏览器。请在空闲候选容器内运行上述脚本，确认主进程与渲染进程均未禁用沙箱，渲染进程有嵌套 PID 命名空间和额外 seccomp 过滤器，正常页五视口通过，16% 窄栏返回 `blocked` 和 `narrow_primary`。主应用将该结果转为 HTTP 422。任一检查失败不得切换。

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
