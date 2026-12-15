import asyncio
import json
from hashlib import sha256
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from frontloom import app, page_analysis
from frontloom.project_repository import projects_file


def _sha(text: str) -> str:
    return sha256(text.encode("utf-8")).hexdigest()


def _make_source_project(tmp_path: Path, monkeypatch):
    site = tmp_path / "site"
    site.mkdir()
    html_a = '<!doctype html><html><head><link rel="stylesheet" href="shared.css"><script src="page-a.js"></script></head><body><main><h1>页面A</h1></main></body></html>'
    html_b = '<!doctype html><html><head><link rel="stylesheet" href="shared.css"><script src="page-b.js"></script></head><body><main><h1>页面B</h1></main></body></html>'
    shared_css = ":root { --brand: #159b68; }\n.btn { border-radius: 8px; }\n"
    js_a = "function initA() { return 'v1'; }\n"
    js_b = "function initB() { return 'v1'; }\n"
    (site / "a.html").write_text(html_a, encoding="utf-8")
    (site / "b.html").write_text(html_b, encoding="utf-8")
    (site / "shared.css").write_text(shared_css, encoding="utf-8")
    (site / "page-a.js").write_text(js_a, encoding="utf-8")
    (site / "page-b.js").write_text(js_b, encoding="utf-8")

    data_dir = tmp_path / "data"
    monkeypatch.setattr(app.settings, "data_dir", data_dir)
    monkeypatch.setattr(app.settings, "allowed_project_roots", str(tmp_path))
    monkeypatch.setattr(app, "plan_jobs", {})
    monkeypatch.setattr(app, "analysis_jobs", {})
    monkeypatch.setattr(app, "active_source_reads", set())
    monkeypatch.setattr(app, "implementation_jobs", {})
    monkeypatch.setattr(app, "implementation_progress", {})
    monkeypatch.setattr(app, "page_brief_jobs", {})
    monkeypatch.setattr(app, "shared_brief_jobs", {})
    monkeypatch.setattr(app, "active_design_generations", {})
    monkeypatch.setattr(app, "brief_source_caches", {})

    project_id = app.add_project(app.ProjectInput(path=str(site)))["id"]
    pages = [
        {
            "id": "page-a",
            "title": "页面A",
            "path": "/a.html",
            "route": "/a.html",
            "sources": ["a.html"],
            "evidence": ["a.html", "shared.css", "page-a.js"],
            "evidence_refs": [
                {"path": "a.html", "range": [0, len(html_a)], "lines": [1, 1], "sha256": _sha(html_a)},
                {"path": "shared.css", "range": [0, len(shared_css)], "lines": [1, 2], "sha256": _sha(shared_css)},
                {"path": "page-a.js", "range": [0, len(js_a)], "lines": [1, 1], "sha256": _sha(js_a)},
            ],
            "features": ["A 旧功能"],
            "interactions": [],
            "states": [],
            "flows": [],
            "shared_rules": ["品牌绿 #159b68"],
            "source_fingerprint": app.digest(sorted([
                ("a.html", _sha(html_a)),
                ("shared.css", _sha(shared_css)),
                ("page-a.js", _sha(js_a)),
            ])),
            "source_coverage": {"complete": True, "files": {}},
            "analysis_status": "ready",
            "analysis_error": "",
            "selected": True,
            "document": "# 页面A 旧简报\n\n展示旧版本功能。",
            "document_origin": "ai",
            "document_stale": False,
        },
        {
            "id": "page-b",
            "title": "页面B",
            "path": "/b.html",
            "route": "/b.html",
            "sources": ["b.html"],
            "evidence": ["b.html", "shared.css", "page-b.js"],
            "evidence_refs": [
                {"path": "b.html", "range": [0, len(html_b)], "lines": [1, 1], "sha256": _sha(html_b)},
                {"path": "shared.css", "range": [0, len(shared_css)], "lines": [1, 2], "sha256": _sha(shared_css)},
                {"path": "page-b.js", "range": [0, len(js_b)], "lines": [1, 1], "sha256": _sha(js_b)},
            ],
            "features": ["B 旧功能"],
            "interactions": [],
            "states": [],
            "flows": [],
            "shared_rules": ["品牌绿 #159b68"],
            "source_fingerprint": app.digest(sorted([
                ("b.html", _sha(html_b)),
                ("shared.css", _sha(shared_css)),
                ("page-b.js", _sha(js_b)),
            ])),
            "source_coverage": {"complete": True, "files": {}},
            "analysis_status": "ready",
            "analysis_error": "",
            "selected": True,
            "document": "# 页面B 旧简报\n\n手工补充业务约束。",
            "document_origin": "manual",
            "document_stale": False,
        },
    ]
    analysis = {
        "scope": "full",
        "on_demand": True,
        "inventory_confirmed": True,
        "confirmed_page_ids": ["page-a", "page-b"],
        "scope_version": "scope-v1",
        "design_brief": "共享视觉规则：主色 #159b68，圆角 8px。",
        "instructions": "",
    }
    app.store(project_id, {"pages": pages, "analysis": analysis})
    return site, project_id


def _seed_source_cache(project_id: str, site: Path, files: list[str], language: str = "Simplified Chinese"):
    """预热初始盘点写入的 SourceCache，用于验证未改文件 100% 命中缓存（0 次模型分析）。"""
    directory = app.source_directory(project_id)
    task = {"scope": "full", "target": "", "language": language, "instructions": ""}
    identity = app.source_cache_identity(task, None)
    cache = page_analysis.SourceCache(directory, identity=identity)
    for name in files:
        text = (site / name).read_text(encoding="utf-8")
        chunk = {"path": name, "range": [0, len(text)], "content": text}
        cache._save(cache._key(chunk, task), {
            "purpose": f"{name} 既有观察",
            "features": [f"缓存事实:{name}"],
            "interactions": [],
            "states": [],
            "flows": [],
            "shared_rules": ["品牌绿 #159b68"],
        })


def _mock_model_router(source_calls: list[list[str]], brief_calls: list[dict], *, brief_reply: str = "# 最新页面简报\n\n已同步最新代码。"):
    async def fake_chat(messages, request=None):
        user_payload = json.loads(messages[1]["content"])
        if "chunks" in user_payload:
            chunks = user_payload["chunks"]
            source_calls.append([chunk["path"] for chunk in chunks])
            observations = [
                {
                    "ref": chunk["ref"],
                    "purpose": f"来自 {chunk['path']} 的最新实现",
                    "features": [f"新特性:{chunk['path']}:{chunk['content'].strip()[:80]}"],
                    "interactions": [],
                    "states": [],
                    "flows": [],
                    "shared_rules": ["品牌绿 #159b68"],
                }
                for chunk in chunks
            ]
            return json.dumps({"observations": observations}, ensure_ascii=False)
        brief_calls.append(user_payload)
        return brief_reply
    return fake_chat


def test_s1_s2_incremental_source_refresh_and_cache_hit(tmp_path, monkeypatch):
    """S1/S2: 源码未变 0 次切片分析；修改单文件后不报 409，仅分析变更文件，未改文件命中 SourceCache。"""
    site, project_id = _make_source_project(tmp_path, monkeypatch)
    _seed_source_cache(project_id, site, ["a.html", "shared.css", "page-a.js", "b.html", "page-b.js"])

    source_calls: list[list[str]] = []
    brief_calls: list[dict] = []
    monkeypatch.setattr(app, "chat", _mock_model_router(source_calls, brief_calls))

    with TestClient(app.app) as client:
        # S2: 源码未改动 -> 0 次源码分析，直接重写简报
        res_unchanged = client.post(f"/api/pages/{project_id}/page-a/document", json={"language": "zh", "mode": "rewrite"})
        assert res_unchanged.status_code == 200, res_unchanged.text
        body = res_unchanged.json()
        assert body["source_refreshed"] is False
        assert body["changed_files"] == []
        assert body["document_origin"] == "ai"
        assert body["previous_document"] == "# 页面A 旧简报\n\n展示旧版本功能。"
        assert source_calls == []
        assert len(brief_calls) == 1
        # rewrite 模式严禁把旧稿拼入 prompt
        assert "document" not in brief_calls[0]["page"]

        # S1: 修改 page-a.js，不返回盘点直接重生成 -> 不报 409，且仅分析 page-a.js（a.html 与 shared.css 命中缓存）
        (site / "page-a.js").write_text("function initA() { return 'v2-with-search'; }\n", encoding="utf-8")
        res_changed = client.post(f"/api/pages/{project_id}/page-a/document", json={"language": "zh", "mode": "rewrite"})
        assert res_changed.status_code == 200, res_changed.text
        changed_body = res_changed.json()
        assert changed_body["source_refreshed"] is True
        assert changed_body["changed_files"] == ["page-a.js"]
        assert source_calls == [["page-a.js"]]
        assert any("v2-with-search" in feat for feat in brief_calls[1]["page"]["features"])

        # 基线 2 护栏：pages 数量、顺序、ID 及 confirmed_page_ids 零变化，未改的 page-b 毫发无损
        project = app.project_record(project_id)
        assert [p["id"] for p in project["pages"]] == ["page-a", "page-b"]
        assert project["analysis"]["confirmed_page_ids"] == ["page-a", "page-b"]
        assert project["pages"][1]["document"] == "# 页面B 旧简报\n\n手工补充业务约束。"
        assert project["pages"][1]["document_origin"] == "manual"


def test_batch_refresh_single_scan_and_shared_source_cache(tmp_path, monkeypatch):
    """批量前仅做 1 次轻量目录指纹刷新，批次内共享 SourceCache，变更的 shared.css 整批仅分析 1 次。"""
    site, project_id = _make_source_project(tmp_path, monkeypatch)
    _seed_source_cache(project_id, site, ["a.html", "b.html", "page-a.js", "page-b.js"])
    # 修改两页共同依赖的 shared.css
    (site / "shared.css").write_text(":root { --brand: #0b6e4f; }\n.btn { border-radius: 12px; }\n", encoding="utf-8")

    scan_count = 0
    real_scan = app.scan_structure

    async def counting_scan(pid, root):
        nonlocal scan_count
        scan_count += 1
        return await real_scan(pid, root)

    source_calls: list[list[str]] = []
    brief_calls: list[dict] = []
    monkeypatch.setattr(app, "scan_structure", counting_scan)
    monkeypatch.setattr(app, "chat", _mock_model_router(source_calls, brief_calls))

    before_pages = [(p["id"], p["title"], p["selected"]) for p in app.project_record(project_id)["pages"]]
    with TestClient(app.app) as client:
        refreshed = client.post(f"/api/projects/{project_id}/source-index/refresh")
        assert refreshed.status_code == 200, refreshed.text
        batch_id = refreshed.json()["batch_id"]
        assert scan_count == 1
        assert [(p["id"], p["title"], p["selected"]) for p in app.project_record(project_id)["pages"]] == before_pages

        # 两页使用同一 batch_id 且 skip_structure_scan=True
        r_a = client.post(f"/api/pages/{project_id}/page-a/document", json={
            "language": "zh", "mode": "rewrite", "refresh_source": True, "skip_structure_scan": True, "batch_id": batch_id,
        })
        r_b = client.post(f"/api/pages/{project_id}/page-b/document", json={
            "language": "zh", "mode": "refine", "refresh_source": True, "skip_structure_scan": True, "batch_id": batch_id,
        })
        assert r_a.status_code == 200, r_a.text
        assert r_b.status_code == 200, r_b.text
        # 整批仅扫描 structure.json 1 次
        assert scan_count == 1
        # shared.css 虽然被 A 和 B 共同依赖，但整批仅分析 1 次！
        analyzed_files = [path for batch in source_calls for path in batch]
        assert analyzed_files.count("shared.css") == 1
        assert r_a.json()["changed_files"] == ["shared.css"]
        assert r_b.json()["changed_files"] == ["shared.css"]
        # page-b 走 refine 模式，prompt 中包含旧稿
        assert brief_calls[1]["page"]["document"] == "# 页面B 旧简报\n\n手工补充业务约束。"


def test_s3b_missing_entry_file_preserves_brief_and_pages(tmp_path, monkeypatch):
    """S3b: 某页入口文件删除时返回清晰缺失路径列表（422），原简报、旧事实和页面列表完好保留。"""
    site, project_id = _make_source_project(tmp_path, monkeypatch)
    (site / "a.html").unlink()
    before_page = dict(app.project_record(project_id)["pages"][0])
    before_ids = [p["id"] for p in app.project_record(project_id)["pages"]]

    with TestClient(app.app) as client:
        res = client.post(f"/api/pages/{project_id}/page-a/document", json={"language": "zh", "mode": "rewrite"})
        assert res.status_code == 422, res.text
        assert "a.html" in res.json()["detail"]
        assert "原简报已保留" in res.json()["detail"]

    after = app.project_record(project_id)
    assert [p["id"] for p in after["pages"]] == before_ids
    assert after["pages"][0] == before_page


def test_s4_s5_scratch_and_unbound_manual_page_skip_source_scan(tmp_path, monkeypatch):
    """S4/S5: 无源码项目与未绑定源码路径的手工补页均不触发源码扫描，可正常重生成。"""
    site, project_id = _make_source_project(tmp_path, monkeypatch)
    # 在有源码项目中添加一个无源码路径的手工补页
    project = app.project_record(project_id)
    manual_page = {
        "id": "manual-1",
        "title": "手工营销页",
        "path": "",
        "purpose": "介绍新产品亮点",
        "priority": "manual",
        "selected": True,
        "analysis_status": "pending",
        "document": "旧手工页简报",
    }
    project["pages"].append(manual_page)
    project["analysis"]["confirmed_page_ids"].append("manual-1")
    app.store(project_id, {"pages": project["pages"], "analysis": project["analysis"]})

    monkeypatch.setattr(app, "scan_structure", AsyncMock(side_effect=AssertionError("不应扫描源码")))
    monkeypatch.setattr(app, "chat", AsyncMock(return_value="# 新手工营销页"))

    with TestClient(app.app) as client:
        res = client.post(f"/api/pages/{project_id}/manual-1/document", json={"language": "zh", "mode": "rewrite"})
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["no_source_bound"] is True
        assert body["source_refreshed"] is False
        assert body["previous_document"] == "旧手工页简报"

        # 无源码 scratch 项目
        scratch_id = app.create_scratch_project(app.ScratchProjectInput(title="活动页", purpose="报名流程"))["id"]
        scratch_page = app.project_record(scratch_id)["pages"][0]["id"]
        app.update_page(scratch_id, scratch_page, {"document": "初始需求"})
        s_res = client.post(f"/api/pages/{scratch_id}/{scratch_page}/document", json={"language": "zh", "mode": "refine"})
        assert s_res.status_code == 200, s_res.text
        assert s_res.json()["source_refreshed"] is False
        assert s_res.json()["previous_document"] == "初始需求"


def test_s5_legacy_project_without_evidence_refs_rereads_modified_source(tmp_path, monkeypatch):
    """S5: 旧项目无 evidence_refs 时，重生成前刷新 structure.json 并按 index.selection 读取最新源码。"""
    site = tmp_path / "legacy-site"
    site.mkdir()
    (site / "index.html").write_text("<main><h1>旧标题</h1></main>", encoding="utf-8")
    monkeypatch.setattr(app.settings, "data_dir", tmp_path / "data")
    monkeypatch.setattr(app.settings, "allowed_project_roots", str(tmp_path))
    monkeypatch.setattr(app, "plan_jobs", {})
    monkeypatch.setattr(app, "analysis_jobs", {})
    monkeypatch.setattr(app, "active_source_reads", set())
    monkeypatch.setattr(app, "implementation_jobs", {})
    monkeypatch.setattr(app, "implementation_progress", {})
    monkeypatch.setattr(app, "page_brief_jobs", {})
    monkeypatch.setattr(app, "shared_brief_jobs", {})
    monkeypatch.setattr(app, "active_design_generations", {})

    project_id = app.add_project(app.ProjectInput(path=str(site)))["id"]
    app.store(project_id, {
        "analysis": {"scope": "full", "inventory_confirmed": True, "design_brief": "共享规则"},
        "pages": [{"id": "home", "title": "首页", "path": "/", "selected": True, "document": "旧简报"}],
    })
    # 先生成一次旧 structure.json，再修改源码
    asyncio.run(app.scan_structure(project_id, site))
    (site / "index.html").write_text("<main><h1>最新改版标题</h1><button>立即体验</button></main>", encoding="utf-8")

    captured_prompts: list[dict] = []

    async def fake_chat(messages, request=None):
        captured_prompts.append(json.loads(messages[1]["content"]))
        return "# 最新首页简报\n\n包含立即体验按钮。"

    monkeypatch.setattr(app, "chat", fake_chat)
    with TestClient(app.app) as client:
        res = client.post(f"/api/pages/{project_id}/home/document", json={"language": "zh", "mode": "rewrite"})
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["source_refreshed"] is True
        assert "index.html" in body["changed_files"]
        excerpts = captured_prompts[0]["source_evidence_excerpts"]
        assert any("最新改版标题" in item.get("content", "") for item in excerpts)
        assert "document" not in captured_prompts[0]["page"]


def test_oversized_brief_rewrite_vs_refine_never_appends_addendum(tmp_path, monkeypatch):
    """超长旧稿在 rewrite 模式彻底替换不传旧稿，在 refine 模式摘录结构化要点且绝不文末追加。"""
    monkeypatch.setattr(app.settings, "data_dir", tmp_path / "data")
    scratch_id = app.create_scratch_project(app.ScratchProjectInput(title="长文页", purpose="超长需求测试"))["id"]
    page_id = app.project_record(scratch_id)["pages"][0]["id"]
    long_doc = "# 核心目标\n\n必须保留顶部搜索栏，圆角 8px。\n" + ("普通补充说明文字。\n" * 2600)
    app.update_page(scratch_id, page_id, {"document": long_doc})

    prompts: list[dict] = []

    async def fake_chat(messages, request=None):
        prompts.append(json.loads(messages[1]["content"]))
        assert app.size(messages) <= app.DOCUMENT_LIMIT
        return "# 完整更新后的简报\n\n已保留顶部搜索栏（8px 圆角）。"

    monkeypatch.setattr(app, "chat", fake_chat)
    with TestClient(app.app) as client:
        r_refine = client.post(f"/api/pages/{scratch_id}/{page_id}/document", json={"language": "zh", "mode": "refine"})
        assert r_refine.status_code == 200, r_refine.text
        assert "## 本次简报更新" not in r_refine.json()["document"]
        assert r_refine.json()["previous_document"] == long_doc
        assert "必须保留顶部搜索栏" in prompts[0]["page"]["document_excerpt"]

        app.update_page(scratch_id, page_id, {"document": long_doc})
        r_rewrite = client.post(f"/api/pages/{scratch_id}/{page_id}/document", json={"language": "zh", "mode": "rewrite"})
        assert r_rewrite.status_code == 200, r_rewrite.text
        assert "## 本次简报更新" not in r_rewrite.json()["document"]
        assert "document" not in prompts[1]["page"]
        assert "document_excerpt" not in prompts[1]["page"]


def test_document_origin_manual_vs_ai_and_readonly_get(tmp_path, monkeypatch):
    """显式 document_origin 维护、仅复核不篡改来源、历史缺省字段 GET 只读不写盘。"""
    monkeypatch.setattr(app.settings, "data_dir", tmp_path / "data")
    scratch_id = app.create_scratch_project(app.ScratchProjectInput(title="首页", purpose="展示内容"))["id"]
    page_id = app.project_record(scratch_id)["pages"][0]["id"]

    # 模拟历史老稿（无 document_origin 字段）
    rec = app.project_record(scratch_id)
    rec["pages"][0].update(document="历史老稿", document_stale=True)
    rec["pages"][0].pop("document_origin", None)
    app.store(scratch_id, {"pages": rec["pages"]})

    # 只读 GET 绝不写盘
    pfile = projects_file()
    before = (pfile.stat().st_mtime_ns, pfile.read_bytes())
    view = app.get_project(scratch_id)
    assert "document_origin" not in view["pages"][0]
    assert (pfile.stat().st_mtime_ns, pfile.read_bytes()) == before

    # 仅确认复核（正文未变）不覆盖 document_origin
    reviewed = app.update_page(scratch_id, page_id, {"document": "历史老稿", "expected_document": "历史老稿"})
    assert reviewed["document_stale"] is False
    assert "document_origin" not in reviewed

    # 手动改稿写入 document_origin = 'manual'
    manual = app.update_page(scratch_id, page_id, {"document": "人工改稿", "expected_document": "历史老稿"})
    assert manual["document_origin"] == "manual"
    assert manual["previous_document"] == "历史老稿"

    # AI 落盘写入 document_origin = 'ai'
    monkeypatch.setattr(app, "chat", AsyncMock(return_value="# AI 重写稿"))
    with TestClient(app.app) as client:
        ai_res = client.post(f"/api/pages/{scratch_id}/{page_id}/document", json={"language": "zh", "mode": "rewrite"})
        assert ai_res.status_code == 200, ai_res.text
        assert ai_res.json()["document_origin"] == "ai"
        assert ai_res.json()["previous_document"] == "人工改稿"


def test_downstream_dirtying_isolates_untouched_page(tmp_path, monkeypatch):
    """D2/D3: 仅重生成页面A后，仅页面A的已批准设计稿转为待复审，页面B保持已批准且历史设计稿全保留。"""
    site, project_id = _make_source_project(tmp_path, monkeypatch)
    rec = app.project_record(project_id)
    shared = rec["analysis"]["design_brief"]
    art_a = {"id": "art-a", "page_id": "page-a", "filename": "a.png", "approved": True,
             "reviewed_revision": app.brief_revision(rec["pages"][0], shared)}
    art_b = {"id": "art-b", "page_id": "page-b", "filename": "b.png", "approved": True,
             "reviewed_revision": app.brief_revision(rec["pages"][1], shared)}
    app.store(project_id, {"artifacts": [art_a, art_b]})
    basis_before = app.proposal_basis(app.project_record(project_id), [art_a, art_b])

    monkeypatch.setattr(app, "chat", AsyncMock(return_value="# 页面A 全新简报"))
    with TestClient(app.app) as client:
        res = client.post(f"/api/pages/{project_id}/page-a/document", json={"language": "zh", "mode": "rewrite"})
        assert res.status_code == 200, res.text

    updated = app.project_record(project_id)
    assert len(updated["artifacts"]) == 2
    assert app.review_is_current(updated, updated["artifacts"][0]) is False  # A 转为待复审
    assert app.review_is_current(updated, updated["artifacts"][1]) is True   # B 零受影响
    assert app.proposal_basis(updated, updated["artifacts"]) != basis_before


def test_e1_e2_e3_and_u5_error_recovery(tmp_path, monkeypatch):
    """E1/E2/E3/U5: 读码失败保留旧稿；读码成功但模型失败保留旧稿并标待复核且重试 0 读码；中途改码 409；失败页允许重试恢复。"""
    site, project_id = _make_source_project(tmp_path, monkeypatch)
    _seed_source_cache(project_id, site, ["a.html", "shared.css", "page-a.js"])
    (site / "page-a.js").write_text("function initA() { return 'v3-e2'; }\n", encoding="utf-8")

    # E2: 源码切片分析成功，但简报生成模型报错
    source_calls: list[list[str]] = []

    async def fail_brief_chat(messages, request=None):
        user_payload = json.loads(messages[1]["content"])
        if "chunks" in user_payload:
            source_calls.append([c["path"] for c in user_payload["chunks"]])
            return json.dumps({"observations": [
                {"ref": c["ref"], "purpose": "新实现", "features": ["v3特性"], "interactions": [],
                 "states": [], "flows": [], "shared_rules": []}
                for c in user_payload["chunks"]
            ]}, ensure_ascii=False)
        raise app.HTTPException(502, "模拟模型超时")

    monkeypatch.setattr(app, "chat", fail_brief_chat)
    with TestClient(app.app) as client:
        failed = client.post(f"/api/pages/{project_id}/page-a/document", json={"language": "zh", "mode": "rewrite"})
        assert failed.status_code == 502
        assert "已同步最新源码，但简报生成失败" in failed.json()["detail"]
        assert source_calls == [["page-a.js"]]

        mid = app.project_record(project_id)["pages"][0]
        assert mid["document"] == "# 页面A 旧简报\n\n展示旧版本功能。"
        assert mid["document_stale"] is True

        # 重试时直接跳过重复读码（0 次源码切片分析）
        source_calls.clear()
        brief_calls: list[dict] = []
        monkeypatch.setattr(app, "chat", _mock_model_router(source_calls, brief_calls, brief_reply="# 重试成功简报"))
        retried = client.post(f"/api/pages/{project_id}/page-a/document", json={"language": "zh", "mode": "rewrite"})
        assert retried.status_code == 200, retried.text
        assert source_calls == []
        assert retried.json()["document"] == "# 重试成功简报"
        assert retried.json()["document_stale"] is False

        # E3: 重读与写入窗口期外部再次修改源码 -> 409 且保留旧简报
        before_e3 = app.project_record(project_id)["pages"][0]["document"]

        async def mutate_mid_flight(messages, request=None):
            (site / "page-a.js").write_text("function initA() { return 'mutated-mid-flight'; }\n", encoding="utf-8")
            return "# 不应写入的半截结果"

        monkeypatch.setattr(app, "chat", mutate_mid_flight)
        conflict = client.post(f"/api/pages/{project_id}/page-a/document", json={"language": "zh", "mode": "rewrite"})
        assert conflict.status_code == 409
        assert "重读期间检测到源码仍在变动" in conflict.json()["detail"]
        assert app.project_record(project_id)["pages"][0]["document"] == before_e3

        # U5: 上次盘点分析失败的已确认页，允许通过重生成拉起增量读码并恢复为 ready
        rec = app.project_record(project_id)
        rec["pages"][0].update(analysis_status="failed", analysis_error="上次超时", evidence_refs=[], source_coverage={"complete": False})
        app.store(project_id, {"pages": rec["pages"]})
        source_calls.clear()
        brief_calls.clear()
        monkeypatch.setattr(app, "chat", _mock_model_router(source_calls, brief_calls, brief_reply="# 恢复成功简报"))
        recovered = client.post(f"/api/pages/{project_id}/page-a/document", json={"language": "zh", "mode": "rewrite"})
        assert recovered.status_code == 200, recovered.text
        assert recovered.json()["analysis_status"] == "ready"
        assert recovered.json()["document"] == "# 恢复成功简报"


def test_bidirectional_concurrency_mutex_and_118_heartbeat_compat(tmp_path, monkeypatch):
    """D4a/D4b/D4c 双向互斥（409 中文说明）且完全兼容 #118 实现方案心跳轮询。"""
    site, project_id = _make_source_project(tmp_path, monkeypatch)

    async def scenario():
        never_done = asyncio.create_task(asyncio.sleep(60))
        try:
            owner = app.job_key(project_id)

            # 1. plan_jobs 活跃 -> 拦截简报重生成、手改保存与指纹刷新
            app.plan_jobs[owner] = never_done
            with pytest.raises(app.HTTPException) as exc:
                await app.start_page_brief(project_id, "page-a", None)
            assert exc.value.status_code == 409 and "批量出图运行中" in exc.value.detail
            with pytest.raises(app.HTTPException) as exc:
                app.update_page(project_id, "page-a", {"document": "冲突"})
            assert exc.value.status_code == 409 and "批量出图运行中" in exc.value.detail
            with pytest.raises(app.HTTPException) as exc:
                await app.refresh_source_index(project_id)
            assert exc.value.status_code == 409
            app.plan_jobs.clear()

            # 2. implementation_jobs 活跃（含 #118 心跳兼容验证）-> 拦截简报写入且心跳正常返回
            impl_key = app.implementation_job_key(project_id)
            app.implementation_jobs[impl_key] = never_done
            app.implementation_progress[app.implementation_plan_file(project_id)] = {
                "status": "running", "completed": 1, "total": 2, "active": 1,
            }
            hb = await app.implementation_job_status(project_id)
            assert hb["alive"] is True and hb["heartbeat_at"]
            with pytest.raises(app.HTTPException) as exc:
                await app.start_page_brief(project_id, "page-a", None)
            assert exc.value.status_code == 409 and "实现方案生成或写入进行中" in exc.value.detail
            with pytest.raises(app.HTTPException) as exc:
                app.update_page(project_id, "page-a", {"document": "冲突"})
            assert exc.value.status_code == 409 and "实现方案生成或写入进行中" in exc.value.detail
            app.implementation_jobs.clear()
            app.implementation_progress.clear()

            # 3. implementation writing 状态 -> 同样拦截
            app.implementation_progress[app.implementation_plan_file(project_id)] = {"status": "writing"}
            with pytest.raises(app.HTTPException) as exc:
                await app.start_page_brief(project_id, "page-a", None)
            assert exc.value.status_code == 409 and "实现方案生成或写入进行中" in exc.value.detail
            app.implementation_progress.clear()

            # 4. analysis_jobs / active_source_reads 活跃 -> 拦截
            app.analysis_jobs[owner] = never_done
            with pytest.raises(app.HTTPException) as exc:
                await app.start_page_brief(project_id, "page-a", None)
            assert exc.value.status_code == 409 and "源码盘点或分析进行中" in exc.value.detail
            app.analysis_jobs.clear()

            # 5. 反向互斥：page_brief_jobs 活跃 -> 拦截批量出图、实现方案、盘点、共享方向、单页生图
            app.page_brief_jobs["brief-job-1"] = (app.page_brief_owner(project_id, "page-a"), never_done)
            with pytest.raises(app.HTTPException) as exc:
                await app.start_implementation_job(project_id, None)
            assert exc.value.status_code == 409 and "页面简报正在生成中" in exc.value.detail
            with pytest.raises(app.HTTPException) as exc:
                await app.start_analysis_job(app.AnalyzeInput(project_id=project_id, discovery_only=True), None)
            assert exc.value.status_code == 409 and "页面简报正在生成中" in exc.value.detail
            with pytest.raises(app.HTTPException) as exc:
                app.arrange_images(project_id, app.InventoryScopeInput(selected_page_ids=["page-a", "page-b"]))
            assert exc.value.status_code == 409
            with pytest.raises(app.HTTPException) as exc:
                await app.generate_design(app.GenerateInput(project_id=project_id, page_id="page-a"), None)
            assert exc.value.status_code == 409 and "页面简报正在生成中" in exc.value.detail
            with pytest.raises(app.HTTPException) as exc:
                app.save_design_brief(project_id, app.DesignBriefUpdate(
                    expected_revision=app.project_record(project_id)["analysis"]["design_brief"],
                    design_brief="新共享方向",
                ))
            assert exc.value.status_code == 409 and "页面简报正在生成中" in exc.value.detail
            app.page_brief_jobs.clear()
        finally:
            never_done.cancel()
            await asyncio.gather(never_done, return_exceptions=True)

    asyncio.run(scenario())
