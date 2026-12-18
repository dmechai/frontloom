import asyncio
import json
import subprocess
from pathlib import Path

import pytest

from frontloom import app as service


RAW = 'FastAPI .layout-error HTTP 503 endpoint https://example.invalid/v1\nprivate trace'


@pytest.mark.parametrize('cause, expected', [
    ('The upstream relay rejected the complete source context', '模型拒绝'),
    ('The upstream relay returned HTTP 503', '模型服务暂时不可用'),
    ('SyntaxError', '语法错误'),
    ('Source changed since proposal', '重新打开项目'),
])
def test_async_failure_and_repeated_lookup_are_safe(tmp_path, monkeypatch, cause, expected):
    async def fail(*args, **kwargs):
        raise service.HTTPException(422, f'{cause}: {RAW}')

    monkeypatch.setattr(service, 'generate_implementation_plan', fail)
    monkeypatch.setattr(service, 'implementation_progress', {})
    monkeypatch.setattr(service, 'implementation_jobs', {})
    monkeypatch.setattr(service, 'project_record', lambda _: {})
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path)

    async def exercise():
        task = asyncio.create_task(service.run_implementation_job('p', None))
        service.implementation_jobs[service.implementation_job_key('p')] = task
        result = await task
        assert result['status'] == 'failed' and expected in result['detail']
        assert not any(word in json.dumps(result) for word in RAW.split())
        assert await service.implementation_job_status('p') == result
        assert await service.implementation_job_status('p') == result

    asyncio.run(exercise())


def test_restore_validation_does_not_expose_file_error(tmp_path, monkeypatch):
    target = tmp_path / 'index.html'
    backup = tmp_path / '.backup'
    target.write_text('current')
    backup.write_text('original')
    monkeypatch.setattr(service, 'implementation_project', lambda *a, **kw: ({}, tmp_path, []))
    monkeypatch.setattr(service, 'implementation_progress', {
        service.implementation_plan_file('p'): {'status': 'partial_failure', 'recovery_backups': {'index.html': str(backup)}}
    })

    def fail(path):
        raise OSError(RAW)

    monkeypatch.setattr(service, 'implementation_file_hash', fail)
    with pytest.raises(service.HTTPException) as error:
        service.restore_partial_write('p')
    assert error.value.status_code == 409
    assert error.value.detail == '无法核对恢复前的文件状态：index.html'
    assert target.read_text() == 'current' and backup.read_text() == 'original'


def test_request_errors_and_legacy_job_messages_never_echo_raw_details():
    static = Path(service.__file__).parent / 'static'
    core = (static / 'core.js').read_text()
    inventory = (static / 'inventory.js').read_text()
    helpers = core[core.index('class UserError'):core.index('const {frontloomConfirm,')]
    helpers += inventory[inventory.index('function imagePlanFor'):inventory.index('function renderInventoryNext')]
    subprocess.run(['node', '-e', helpers + r'''
const assert = require('node:assert/strict');
const tr = zh => zh, ws = {}, detail = 'HTTP 503 .layout-error FastAPI endpoint https://example.invalid/v1';
const verify = text => {
  assert.match(text, /请|重试/);
  assert.doesNotMatch(text, /503|HTTP|layout-error|FastAPI|endpoint|example/);
};
assert.equal(userError(new Error('候选识别失败。')), '候选识别未完成，请查看任务状态和项目接入信息后重试。');
assert.equal(userError(new Error('待复核')), '源码已更新，原简报待复核。请重新生成本页简报。');
verify(userError(new Error(detail)));
verify(planMessage({status:'failed', failure_reason:detail}));
verify(planMessage({status:'failed', step:'image', errors:{0:detail}}));
(async () => {
  for (const status of [403,409,422,502,503]) {
    global.fetch = async () => ({status, ok:false, json:async()=>({detail}), headers:new Map()});
    await assert.rejects(api('/test'), error => {
      assert.equal(error.detail, detail);
      verify(userError(error));
      return true;
    });
  }
})();
'''], check=True)
