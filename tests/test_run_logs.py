import asyncio
import json

from frontloom import run_logs


def test_timeout_defaults_are_extended():
    from frontloom import app
    from frontloom import page_analysis

    assert page_analysis.DISCOVERY_BATCH_TIMEOUT_SECONDS == 120
    assert page_analysis.SOURCE_REQUEST_TIMEOUT_SECONDS == 120
    assert page_analysis.SOURCE_CHUNK_TOTAL_TIMEOUT_SECONDS == 600
    assert page_analysis.SUMMARY_MERGE_TIMEOUT_SECONDS == 300
    assert app.INVENTORY_SOURCE_BUDGET_SECONDS == 1200
    assert app.INVENTORY_SUMMARY_RESERVE_SECONDS == 600


def test_relay_finished_record_has_legacy_fields_and_exception_type(tmp_path):
    try:
        with run_logs.span(tmp_path, '盘点', 'p', 'w', 'relay', http_status=202):
            raise asyncio.CancelledError()
    except asyncio.CancelledError:
        pass
    path, = tmp_path.glob('*.jsonl')
    rows = list(map(json.loads, path.read_text().splitlines()))
    finished = rows[-1]
    assert finished['status'] == 202
    assert finished['elapsed_ms'] == finished['total_ms']
    assert finished['error_type'] == 'CancelledError'


def test_relay_success_fields_are_compatible(tmp_path):
    with run_logs.span(tmp_path, '盘点', 'p', 'w', 'relay', http_status=200):
        pass
    path, = tmp_path.glob('*.jsonl')
    finished = list(map(json.loads, path.read_text().splitlines()))[-1]
    assert finished['status'] == 200
    assert finished['elapsed_ms'] == finished['total_ms']
    assert finished['error_type'] is None


def test_prompts_and_large_responses_are_not_written(tmp_path):
    run_logs.append(tmp_path, {'prompt': {'messages': ['secret prompt']}, 'response': 'x' * 5000, 'event': 'finished'})
    path, = tmp_path.glob('*.jsonl')
    row = json.loads(path.read_text().splitlines()[0])
    assert 'prompt' not in row and 'response' not in row
    assert len(row['response_summary']) == run_logs.RESPONSE_SUMMARY_LIMIT
    assert row['response_truncated'] is True
    assert path.stat().st_size < 5000


def test_failed_attempt_and_disabled_logging(tmp_path):
    try:
        with run_logs.span(tmp_path, '盘点', 'p', 'w', 'inventory') as parent:
            with run_logs.span(tmp_path, '盘点', 'p', 'w', 'relay', model='selected'):
                raise ValueError('测试失败')
    except ValueError:
        pass
    assert run_logs.active.get() is None
    path, = tmp_path.glob('*.jsonl')
    rows = list(map(json.loads, path.read_text().splitlines()))
    assert len({r['run_id'] for r in rows}) == 1
    assert [r['event'] for r in rows] == ['started', 'started', 'finished', 'finished']
    assert rows[-1]['error'] == '测试失败' and parent['model'] == 'selected'
    with run_logs.span(None, '盘点', 'p', 'w', 'inventory') as disabled:
        assert disabled is None
    assert len(path.read_text().splitlines()) == 4


def test_setup_endpoints_are_removed():
    from fastapi.testclient import TestClient
    from frontloom import app

    assert not any(route.path == '/api/setup' for route in app.app.routes)
    assert not hasattr(app, 'saved_setup')
    assert not hasattr(app, 'setup_file')
    with TestClient(app.app) as client:
        assert client.get('/api/setup').status_code == 404
        assert client.post('/api/setup', json={'projects_root': '/tmp'}).status_code == 404
