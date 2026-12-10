import base64
import json

from frontloom import run_logs


def test_oversize_record_survives_rotation(tmp_path, monkeypatch):
    monkeypatch.setattr(run_logs, 'LIMIT', 1024)
    old = tmp_path / 'run-2000-01-01.2.jsonl'
    old.touch()
    record = {'prompt': '分卷测试\n' * 1200}
    run_logs.append(tmp_path, record)
    assert not old.exists()
    chunks = []
    for path in tmp_path.glob('*.jsonl'):
        assert path.stat().st_size <= 1024
        chunks.extend(map(json.loads, path.read_text().splitlines()))
    chunks.sort(key=lambda part: part['index'])
    assert len(chunks) == chunks[0]['count']
    original = json.loads(b''.join(base64.b64decode(part['data_b64']) for part in chunks))
    assert original['prompt'] == record['prompt']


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
