import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def service(tmp_path, monkeypatch):
    # 主应用的测试环境不安装独立容器里的浏览器依赖。
    monkeypatch.setitem(sys.modules, 'playwright.async_api', SimpleNamespace(async_playwright=None))
    from frontloom.render_service import app
    monkeypatch.setattr(app, 'WORK_ROOT', tmp_path / 'work')
    monkeypatch.setenv('TMPDIR', str(tmp_path))
    return app


@pytest.mark.parametrize('work', [True, False])
def test_unwritable_directory_blocks_startup_and_health(service, tmp_path, monkeypatch, work):
    def break_directory():
        if work:
            monkeypatch.setattr(service, 'WORK_ROOT', tmp_path / 'missing')
        else:
            monkeypatch.setenv('TMPDIR', str(tmp_path / 'missing'))

    with TestClient(service.app) as client:
        for url in ('/health', '/healthz'):
            assert client.get(url).status_code == 200
        assert list(tmp_path.iterdir()) == [service.WORK_ROOT]
        assert not list(service.WORK_ROOT.iterdir())
        break_directory()
        for url in ('/health', '/healthz'):
            assert client.get(url).status_code == 503
    # 模拟目录存在但实际创建文件被拒绝（包括 root 运行测试的情况）。
    (tmp_path / 'missing').mkdir()
    original = service.tempfile.NamedTemporaryFile

    def denied(*, dir):
        if dir == tmp_path / 'missing':
            raise PermissionError
        return original(dir=dir)

    monkeypatch.setattr(service.tempfile, 'NamedTemporaryFile', denied)
    with pytest.raises(PermissionError), TestClient(service.app):
        pass


def test_render_namespace_exceptions():
    profile = Path(__file__).resolve().parents[1] / 'security/render-check/seccomp.json'
    policy = json.loads(profile.read_text())
    assert policy['defaultAction'] == 'SCMP_ACT_ERRNO'
    rules = [r for r in policy['syscalls'] if r['action'] == 'SCMP_ACT_ALLOW']
    assert not {'setns', 'mount', 'pivot_root', 'clone3', 'io_uring_setup'} & {
        name for rule in rules for name in rule['names']}
    for rule in rules:
        if 'clone' in rule['names'] or 'unshare' in rule['names']:
            arg, = rule['args']
            if arg['op'] == 'SCMP_CMP_MASKED_EQ':
                assert rule['names'] == ['clone'] and arg['value'] == 0x7e020000
                assert not arg.get('valueTwo')
            else:
                assert arg['index'] == 0 and arg['op'] == 'SCMP_CMP_EQ'
                assert arg['value'] in ({0x10000000} if 'unshare' in rule['names'] else
                                        {0x10000011, 0x70000011, 0x20000011})
