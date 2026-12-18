import json
from pathlib import Path

import pytest
from fastapi import HTTPException

from frontloom import app, generation


def test_failed_only_fork_keeps_parent_bytes_and_excludes_unknown(tmp_path):
    root = tmp_path / 'projects' / 'demo'
    parent_path = root / 'generation.json'
    plan = tmp_path / 'implementation.json'
    pages = [dict(id='failed-a', title='失败页A'), dict(id='unknown', title='未知页')]
    original = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    original.begin(pages, 'parent-basis')
    original.mark(0, 'failed')
    original.mark(1, 'sending')
    original.mark(1, 'unknown')
    original.lock.close()
    before = parent_path.read_bytes()

    options = app.ImplementationPlanInput(previous_batch=original.id, failed_only=True,
        page_ids=['failed-a'], shared_file_policy='page_only')
    child_path = generation.batch_path(root, 'a' * 32)
    child = generation.Batch(child_path, plan, options, lock_path=parent_path,
                             source_path=parent_path, batch_id='a' * 32)
    try:
        child.begin([pages[0]], 'selected-page-basis')
        assert child.data['id'] == 'a' * 32
        assert child.data['parent_batch'] == original.id
        assert child.data['policy'] == 'page_only'
        assert child.data['pages'] == [dict(id='failed-a', title='失败页A', state='queued')]
        assert child.data['entries'] == []
        assert parent_path.read_bytes() == before
        assert generation.status(parent_path, plan, lock_path=parent_path, batch_id=original.id)['pages'][1]['state'] == 'unknown'
        assert generation.status(parent_path, plan, lock_path=parent_path, batch_id=child.id)['pages'] == child.data['pages']
    finally:
        child.lock.close()


@pytest.mark.parametrize('selected_state', ['unknown', 'sending', 'checking', 'queued', 'saved'])
def test_failed_only_fork_rejects_any_non_explicit_failed_state(tmp_path, selected_state):
    root = tmp_path / 'projects' / 'demo'
    parent_path = root / 'generation.json'
    plan = tmp_path / 'implementation.json'
    original = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    original.begin([dict(id='candidate', title='候选')], 'basis')
    original.mark(0, selected_state)
    original.lock.close()
    before = parent_path.read_bytes()
    options = app.ImplementationPlanInput(previous_batch=original.id, failed_only=True, page_ids=['candidate'])
    with pytest.raises(HTTPException):
        generation.Batch(generation.batch_path(root, 'b' * 32), plan, options,
                         lock_path=parent_path, source_path=parent_path, batch_id='b' * 32)
    assert parent_path.read_bytes() == before
