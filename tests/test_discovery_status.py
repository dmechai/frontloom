import asyncio
import json
from pathlib import Path

import pytest

from frontloom import app as service


@pytest.mark.parametrize('interrupted', [False, True])
def test_discovery_reload_and_batch_logs(tmp_path, monkeypatch, interrupted):
    root = tmp_path / 'source'
    root.mkdir()
    for name in ('index', 'about', 'contact'):
        (root / f'{name}.html').write_text(f'<title>{name}</title><main>{name}</main>')
    monkeypatch.setattr(service.settings, 'allowed_project_roots', str(root))
    monkeypatch.setattr(service.settings, 'data_dir', tmp_path / 'data')
    monkeypatch.setattr(service.settings, 'enable_run_logs', True)
    pid = 'discovery-test'
    service.save_projects({pid: {'path': str(root), 'pages': [], 'last_analysis_success_at': '2025-01-01'}})

    calls = 0

    async def chat(messages, request):
        nonlocal calls
        calls += 1
        if interrupted and calls == 1:
            raise service.HTTPException(502, '模型生成中断')
        return '{"pages": []}'

    monkeypatch.setattr(service, 'chat', chat)
    payload = service.AnalyzeInput(project_id=pid, discovery_only=True)
    result = asyncio.run(service.run_analysis_job(payload, None))
    assert result['status'] == 'discovered', result
    path = service.workspace_data() / 'projects.json'
    before = path.stat().st_mtime_ns, path.read_bytes()
    project = service.get_project(pid)
    assert project['inventory_job']['status'] == 'discovered'
    assert project['pages'] and project['last_analysis_at']
    assert project['last_analysis_success_at'] == '2025-01-01'
    assert asyncio.run(service.analysis_job_status(pid))['status'] == 'discovered'
    assert (path.stat().st_mtime_ns, path.read_bytes()) == before

    rows = [json.loads(line) for log in (tmp_path / 'data/logs').glob('run-*.jsonl')
            for line in log.read_text().splitlines()]
    assert len({row['run_id'] for row in rows}) == 1
    assert any(row['stage'] == 'structure' and row['elapsed_ms'] >= 0 for row in rows)
    assert any(row['stage'] == 'end' and row['operation'] == 'page_discovery' for row in rows)
    if interrupted:
        assert any(row.get('batch_failed') and row.get('error') for row in rows)
        assert any(row.get('fallback') == 'local_index_entries' for row in rows)
    else:
        assert any(row.get('batch_completed') for row in rows)


def test_discovered_prompt_precedes_idle_message():
    script = (Path(service.__file__).parent / 'static/inventory.js').read_text()
    assert "'discovered'" in script.split('const state = task?.state ||')[1].split(';')[0]
    assert script.index("state === 'discovered' ? discoveryMessage(ws.project)") < script.index('尚未盘点')
    assert '已完成候选页面发现（${count} 个候选，${time}）' in script
    assert '确认后将自动进入文档页' in script
    assert '重新发现候选' in script and '确认范围并启动源码分析' in script
