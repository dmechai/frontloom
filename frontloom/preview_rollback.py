"""运维离线回退：只切换 8795 的静态发布指针，不改写用户源码或回执。"""
import argparse
import json
import re

from . import preview_deployment as preview
from .project_storage import atomic_text


def rollback(expected):
    from .app import settings
    if not (preview.configured() and settings.isolate_browser_workspaces
            and re.fullmatch('[a-f0-9]{64}', settings.preview_workspace_sha256)
            and re.fullmatch('[a-f0-9]{12}', settings.preview_project_id)):
        raise ValueError('未配置隔离的 8795 项目。')
    record = preview.state()
    if not re.fullmatch('[a-f0-9]{32}', expected) or record.get('active') != expected:
        raise ValueError('当前版本不匹配，已取消回退。')
    previous = record.get('previous')
    if previous is not None:
        if (not re.fullmatch('[a-f0-9]{32}', previous)
                or not all((preview.directory() / previous / name).is_file() for name in preview.ASSETS)):
            raise ValueError('上个版本不完整，已取消回退。')
    record.update(active=previous, previous=None, status='failed')
    atomic_text(preview.directory() / 'state.json', json.dumps(record))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('active', help='待撤销的当前生效版本号')
    try:
        rollback(parser.parse_args().active)
    except ValueError as exc:
        parser.error(str(exc))
