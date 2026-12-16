from frontloom.design_helpers import page_view


def test_page_view_redacts_upstream_source_failure_details_without_mutating_saved_page():
    page = {
        'id': 'page-1',
        'source_coverage': {
            'missing_ranges': [{'path': 'src/page.py', 'range': [10, 20]}],
            'failed_dependencies': [{
                'path': 'src/page.py', 'ref': 'chunk-1', 'range': [10, 20],
                'status': 429, 'detail': 'upstream raw error with sensitive diagnostic',
            }],
        },
    }
    view = page_view(page)
    assert view['source_coverage']['missing_ranges'] == [{'path': 'src/page.py', 'range': [10, 20]}]
    assert view['source_coverage']['failed_dependencies'] == [{
        'path': 'src/page.py', 'ref': 'chunk-1', 'range': [10, 20], 'reason_category': 'rate_limited',
    }]
    assert page['source_coverage']['failed_dependencies'][0]['detail'] == 'upstream raw error with sensitive diagnostic'
    assert view['brief_revision']


def test_page_view_supports_legacy_missing_source_coverage():
    view = page_view({'id': 'legacy'})
    assert 'source_coverage' not in view
    assert view['preservation_rules'] == []
