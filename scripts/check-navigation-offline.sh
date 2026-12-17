#!/usr/bin/env bash
# 在 dmemain 上重放合成项目。只启动一次性、断网的浏览器容器，不连接预览服务。
set -euo pipefail
cd "$(dirname "$0")/.."
python=${PYTHON:-/root/code/frontloom/.venv/bin/python}
export PYTHONPATH="$PWD"
export TEST_RENDER_IMAGE=${TEST_RENDER_IMAGE:-frontloom-render-check:nav254-local}
command -v dme-test >/dev/null
[[ -x "$python" ]]
docker image inspect "$TEST_RENDER_IMAGE" --format '隔离镜像 {{.Id}}'
expected=$(cd frontloom/render_service && sha256sum app.py navigation.py)
actual=$(docker run --rm --pull=never --network none --cap-drop ALL "$TEST_RENDER_IMAGE" sha256sum app.py navigation.py)
if [[ "$expected" != "$actual" ]]; then
    echo '浏览器镜像与当前源码不匹配；请先用本版本的渲染服务构建隔离镜像。' >&2
    exit 1
fi
git log -1 --format='版本 %H'
printf '%s\n' "$actual"
exec dme-test "$python" -m pytest -v --tb=short \
    tests/test_visibility_flow.py tests/test_plan_recovery.py tests/test_generation.py tests/test_visual_gate.py \
    "$@"
