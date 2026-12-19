import asyncio
import json
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from frontloom import app, generation


def test_authorized_fork_creation_indexes_child_without_touching_parent(tmp_path, monkeypatch):
    project_id = '713aa79ded01'
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path)
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    plan = app.implementation_plan_file(project_id)
    parent_path = app.generation_file(project_id)
    pages = [dict(id='failed', title='失败页'), dict(id='unknown', title='未知页')]
    parent = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    parent.begin(pages, 'parent-basis')
    parent.mark(0, 'failed')
    parent.mark(1, 'unknown')
    parent.lock.close()
    original = parent_path.read_bytes()

    async def fake_job(pid, channel, task_id, page_ids, policy, auto):
        batch = generation.current.get()
        batch.begin([dict(id='failed', title='失败页')], 'child-basis')
        return {'status': 'failed', 'detail': 'test completion'}

    options = app.ImplementationPlanInput(previous_batch=parent.id, failed_only=True,
                                          page_ids=['failed'], shared_file_policy='page_only')
    async def exercise():
        with patch.object(app, 'run_implementation_job', fake_job):
            task = app.start_batch(project_id, options, ('https://relay.invalid/v1', 'unused', 'mock', 'openai'))
            assert task.batch_id != parent.id
            starting = generation.status(parent_path, plan, lock_path=parent_path, batch_id=task.batch_id)
            assert starting['status'] == 'running'
            assert starting['pages'] == [dict(id='failed', title='失败页', state='queued')]
            assert parent_path.read_bytes() == original
            await task
            await asyncio.sleep(0)
            return task

    task = asyncio.run(exercise())

    assert task.batch_id != parent.id
    child_file = generation.batch_path(parent_path.parent, task.batch_id)
    child = json.loads(child_file.read_text())
    assert child['parent_batch'] == parent.id
    assert child['pages'] == [dict(id='failed', title='失败页', state='queued')]
    assert child['policy'] == 'page_only'
    assert parent_path.read_bytes() == original
    assert generation.status(parent_path, plan, lock_path=parent_path)['batch_id'] == task.batch_id
    assert generation.status(parent_path, plan, lock_path=parent_path, batch_id=parent.id)['pages'][1]['state'] == 'unknown'




def test_ordinary_resume_rejects_fork_history_before_job_or_model_call(tmp_path, monkeypatch):
    project_id = '713aa79ded01'
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path)
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    plan = app.implementation_plan_file(project_id)
    parent_path = app.generation_file(project_id)
    parent = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    parent.begin([dict(id='page', title='页面')], 'parent')
    parent.mark(0, 'failed')
    parent.lock.close()
    options = app.ImplementationPlanInput(previous_batch=parent.id, failed_only=True, page_ids=['page'])
    child_id = 'e' * 32
    child = generation.Batch(generation.batch_path(parent_path.parent, child_id), plan, options,
                             lock_path=parent_path, source_path=parent_path, batch_id=child_id)
    child.begin([dict(id='page', title='页面')], 'child')
    child.mark(0, 'sending')
    child.lock.close()

    calls = []
    async def model_job(*args, **kwargs):
        calls.append(True)

    monkeypatch.setattr(app, 'run_implementation_job', model_job)
    with pytest.raises(HTTPException) as rejected:
        app.start_batch(project_id, app.ImplementationPlanInput(previous_batch=parent.id), ('unused',) * 4)
    assert rejected.value.status_code == 409
    assert '未重发' in str(rejected.value.detail)
    assert calls == []


def test_cancelled_fork_is_recorded_only_in_child(tmp_path):
    root = tmp_path / 'projects' / 'demo'
    parent_path = root / 'generation.json'
    plan = tmp_path / 'implementation.json'
    parent = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    parent.begin([dict(id='failed', title='失败页'), dict(id='unknown', title='未知页')], 'parent')
    parent.mark(0, 'failed')
    parent.mark(1, 'unknown')
    parent.lock.close()
    original = parent_path.read_bytes()
    child_id = 'c' * 32
    options = app.ImplementationPlanInput(previous_batch=parent.id, failed_only=True, page_ids=['failed'])
    child = generation.Batch(generation.batch_path(root, child_id), plan, options,
                             lock_path=parent_path, source_path=parent_path, batch_id=child_id)
    child.begin([dict(id='failed', title='失败页')], 'child')

    class Cancelled:
        @staticmethod
        def cancelled():
            return True

    child.finish(Cancelled())
    assert parent_path.read_bytes() == original
    assert generation.status(parent_path, plan, lock_path=parent_path, batch_id=child_id)['status'] == 'cancelled'
    assert generation.status(parent_path, plan, lock_path=parent_path, batch_id=parent.id)['pages'][1]['state'] == 'unknown'




@pytest.mark.parametrize('extra', [{'restart': True}, {'confirm_unknown': True}, {'restart': True, 'confirm_unknown': True}])
def test_unknown_parent_blocks_restart_variants_before_model_call(tmp_path, monkeypatch, extra):
    project_id = '713aa79ded01'
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path)
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    plan = app.implementation_plan_file(project_id)
    parent_path = app.generation_file(project_id)
    parent = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    parent.begin([dict(id='page', title='页面')], 'parent')
    parent.mark(0, 'unknown')
    parent.lock.close()

    calls = []
    async def model_job(*args, **kwargs):
        calls.append(True)

    monkeypatch.setattr(app, 'run_implementation_job', model_job)
    options = app.ImplementationPlanInput(previous_batch=parent.id, **extra)
    with pytest.raises(HTTPException) as rejected:
        app.start_batch(project_id, options, ('unused',) * 4)
    assert rejected.value.status_code == 409
    assert calls == []




@pytest.mark.parametrize('extra', [{}, {'restart': True}, {'confirm_unknown': True},
                                   {'restart': True, 'confirm_unknown': True}])
def test_independent_unknown_blocks_all_ordinary_resume_variants_before_model_call(tmp_path, monkeypatch, extra):
    project_id = '713aa79ded01'
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path)
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    plan = app.implementation_plan_file(project_id)
    parent_path = app.generation_file(project_id)
    parent = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    parent.begin([dict(id='page', title='页面')], 'parent')
    parent.mark(0, 'failed')
    parent.lock.close()

    fork_options = app.ImplementationPlanInput(previous_batch=parent.id, failed_only=True,
                                               page_ids=['page'])
    child_id = 'a' * 32
    child = generation.Batch(generation.batch_path(parent_path.parent, child_id), plan, fork_options,
                             lock_path=parent_path, source_path=parent_path, batch_id=child_id)
    child.begin([dict(id='page', title='页面')], 'child')
    child.mark(0, 'sending')
    child.mark(0, 'unknown')
    child.lock.close()

    calls = []
    async def model_job(*args, **kwargs):
        calls.append(True)

    monkeypatch.setattr(app, 'run_implementation_job', model_job)
    options = app.ImplementationPlanInput(previous_batch=parent.id, **extra)
    with pytest.raises(HTTPException) as rejected:
        app.start_batch(project_id, options, ('unused',) * 4)
    assert rejected.value.status_code == 409
    assert '未重发' in str(rejected.value.detail)
    assert calls == []




@pytest.mark.parametrize('extra', [{}, {'restart': True}, {'confirm_unknown': True},
                                   {'restart': True, 'confirm_unknown': True}])
def test_corrupt_parent_blocks_all_resume_variants_before_model_call(tmp_path, monkeypatch, extra):
    project_id = '713aa79ded01'
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path)
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    plan = app.implementation_plan_file(project_id)
    parent_path = app.generation_file(project_id)
    parent = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    parent.begin([dict(id='page', title='页面')], 'parent')
    parent.mark(0, 'checking')
    parent.checkpoint({'index': 0, 'files': ['page.html']}, 'candidate')
    parent.data['entries'][0].pop('seal')
    parent.save(parent.data)
    parent.lock.close()

    calls = []
    async def model_job(*args, **kwargs):
        calls.append(True)

    monkeypatch.setattr(app, 'run_implementation_job', model_job)
    options = app.ImplementationPlanInput(previous_batch=parent.id, **extra)
    with pytest.raises(HTTPException) as rejected:
        app.start_batch(project_id, options, ('unused',) * 4)
    assert rejected.value.status_code == 409
    assert '暂存记录' in str(rejected.value.detail)
    assert calls == []


def test_fork_creation_refuses_selected_unknown_before_task_or_child(tmp_path, monkeypatch):
    project_id = '713aa79ded01'
    monkeypatch.setattr(app.settings, 'data_dir', tmp_path)
    monkeypatch.setattr(app, 'implementation_jobs', {})
    monkeypatch.setattr(app, 'implementation_progress', {})
    plan = app.implementation_plan_file(project_id)
    parent_path = app.generation_file(project_id)
    parent = generation.Batch(parent_path, plan, app.ImplementationPlanInput())
    parent.begin([dict(id='unknown', title='未知页')], 'parent-basis')
    parent.mark(0, 'unknown')
    parent.lock.close()
    original = parent_path.read_bytes()
    options = app.ImplementationPlanInput(previous_batch=parent.id, failed_only=True, page_ids=['unknown'])
    with pytest.raises(HTTPException):
        app.start_batch(project_id, options, ('https://relay.invalid/v1', 'unused', 'mock', 'openai'))
    assert parent_path.read_bytes() == original
    assert not (parent_path.parent / 'generations').exists()
    assert not app.implementation_jobs
