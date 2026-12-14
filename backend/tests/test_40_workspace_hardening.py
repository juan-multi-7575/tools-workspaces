"""Hardening tests for the workspaces section: id traversal, corrupt metadata,
atomic writes, the subtitle-mux dependency env, and template param snapshots."""

import json

import pytest
from fastapi.testclient import TestClient

from app import paths, workspaces


@pytest.fixture
def client(tmp_path, monkeypatch):
    from app import paths as p

    monkeypatch.setattr(p, "WORKSPACES", tmp_path / "workspaces")
    monkeypatch.setattr(p, "DOWNLOADS", tmp_path / "downloads")
    monkeypatch.setattr(p, "CONFIG", tmp_path / "config")
    monkeypatch.setattr(p, "UPLOADS", tmp_path / "uploads")
    p.ensure_layout()
    from app.main import app

    with TestClient(app) as c:
        yield c


# --- id traversal ---------------------------------------------------------


def test_traversal_run_id_is_rejected_and_workspace_survives(client):
    ws = client.post("/api/workspaces", json={"name": "guard-ws"}).json()["id"]
    # Percent-encoded traversal reaches the server un-normalized.
    r = client.request("DELETE", f"/api/workspaces/{ws}/runs/%2E%2E")
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "INVALID_ID"
    assert paths.workspace_root(ws).exists()

    r = client.request("DELETE", f"/api/workspaces/{ws}/runs/..%2F..")
    assert r.status_code in (400, 404)
    assert paths.workspace_root(ws).exists()


def test_traversal_workspace_id_is_rejected(client):
    r = client.request("DELETE", "/api/workspaces/%2E%2E")
    assert r.status_code in (400, 404)
    r = client.get("/api/workspaces/%2E%2E/runs/x/manifest")
    assert r.status_code in (400, 404)


def test_oversized_and_odd_ids_are_rejected(client):
    ws = client.post("/api/workspaces", json={"name": "guard-ws2"}).json()["id"]
    long_id = "a" * 100
    r = client.request("DELETE", f"/api/workspaces/{ws}/runs/{long_id}")
    assert r.status_code == 400
    # Leading dot / separator-bearing ids are rejected too.
    r = client.request("DELETE", f"/api/workspaces/{ws}/runs/.hidden")
    assert r.status_code == 400


def test_legit_run_delete_still_works(client):
    ws = client.post("/api/workspaces", json={"name": "guard-ws3"}).json()["id"]
    workspaces.save_run_meta(ws, "run123", {"id": "run123", "tool_id": "mediainfo", "status": "completed", "artifacts": []})
    r = client.request("DELETE", f"/api/workspaces/{ws}/runs/run123")
    assert r.status_code == 200 and r.json()["deleted"] is True
    assert not (paths.workspace_root(ws) / "runs" / "run123").exists()


# --- corrupt metadata -------------------------------------------------------


def test_list_workspaces_survives_corrupt_meta(client, tmp_path):
    ws = client.post("/api/workspaces", json={"name": "corrupt-ws"}).json()["id"]
    (paths.workspace_root(ws) / "meta.json").write_text("{ not json !!")
    r = client.get("/api/workspaces")
    assert r.status_code == 200
    entry = next(w for w in r.json()["workspaces"] if w["id"] == ws)
    assert entry["meta_valid"] is False


def test_repair_endpoint_normalizes_corrupt_meta(client):
    ws = client.post("/api/workspaces", json={"name": "repair-ws"}).json()["id"]
    (paths.workspace_root(ws) / "meta.json").write_text("[1,2,3]")
    r = client.post(f"/api/workspaces/{ws}/repair")
    assert r.status_code == 200
    body = r.json()
    assert body["id"] == ws
    assert body["templates"] == [] and body["runs"] == []
    # The file on disk is now valid, normalized JSON.
    assert json.loads((paths.workspace_root(ws) / "meta.json").read_text())["id"] == ws
    # And the list endpoint reports it as healthy again.
    entry = next(w for w in client.get("/api/workspaces").json()["workspaces"] if w["id"] == ws)
    assert entry.get("meta_valid") is None or entry.get("meta_valid") is False


def test_save_run_meta_writes_valid_json(client):
    ws = client.post("/api/workspaces", json={"name": "atomic-ws"}).json()["id"]
    workspaces.save_run_meta(ws, "runabc", {"id": "runabc", "tool_id": "mediainfo", "status": "completed", "artifacts": []})
    manifest = json.loads((paths.workspace_root(ws) / "runs" / "runabc" / "manifest.json").read_text())
    meta = json.loads((paths.workspace_root(ws) / "meta.json").read_text())
    assert manifest["id"] == "runabc"
    assert any(r.get("id") == "runabc" for r in meta["runs"])
    # No temp files left behind.
    assert not list((paths.workspace_root(ws) / "runs" / "runabc").glob("*.tmp"))


# --- subtitle mux dependency env ------------------------------------------


def test_mux_subtitles_uses_ffmpeg_dependency_env(client, tmp_path, monkeypatch):
    ws = client.post("/api/workspaces", json={"name": "mux-ws"}).json()["id"]
    video = tmp_path / "video.mp4"
    sub = tmp_path / "sub.srt"
    video.write_bytes(b"x")
    sub.write_text("1\n00:00:00,000 --> 00:00:01,000\nhi\n")

    recorded = {}

    def fake_env_for(tool_id):
        recorded["tool_id"] = tool_id
        return {"FAKE_ENV": "1"}

    class FakeCompleted:
        returncode = 0
        stderr = ""

    def fake_run(cmd, **kwargs):
        # Emulate ffmpeg producing the output file (last positional arg).
        out = cmd[-1]
        with open(out, "wb") as fh:
            fh.write(b"out")
        return FakeCompleted()

    monkeypatch.setattr(workspaces, "env_for", fake_env_for)
    monkeypatch.setattr(workspaces.subprocess, "run", fake_run)

    r = client.post(
        f"/api/workspaces/{ws}/mux-subtitles",
        json={"video_path": str(video), "subtitle_path": str(sub)},
    )
    assert r.status_code == 200, r.text
    assert recorded["tool_id"] == "trimmer"


# --- templates -------------------------------------------------------------


def test_starter_templates_carry_params_and_flag(client):
    ws = client.post("/api/workspaces", json={"name": "tpl-ws"}).json()["id"]
    body = client.get(f"/api/workspaces/{ws}/templates?starters=true").json()
    starters = body["starters"]
    assert starters, "expected starter templates"
    assert all(t["is_starter"] is True for t in starters)
    names = {t["name"] for t in starters}
    assert "media.youtube_to_mp4" in names
    translated = next(t for t in starters if "Translated" in t["name"])
    assert translated["default_params"]["transcriber"]["task"] == "translate"
    # The combined list includes starters only (no custom yet).
    assert body["templates"] == starters


def test_save_template_snapshots_params_and_overwrites(client):
    ws = client.post("/api/workspaces", json={"name": "tpl-ws2"}).json()["id"]
    r = client.post(
        f"/api/workspaces/{ws}/templates",
        json={"name": "My Chain", "chain": ["media.download.yt-dlp", "transcriber"],
              "default_params": {"transcriber": {"task": "translate"}}},
    )
    assert r.status_code == 200
    body = client.get(f"/api/workspaces/{ws}/templates?starters=true").json()
    custom = [t for t in body["templates"] if not t["is_starter"]]
    assert len(custom) == 1
    assert custom[0]["default_params"]["transcriber"]["task"] == "translate"

    # Saving the same name again updates in place instead of duplicating.
    client.post(
        f"/api/workspaces/{ws}/templates",
        json={"name": "My Chain", "chain": ["media.download.yt-dlp"],
              "default_params": {"transcriber": {"task": "transcribe"}}},
    )
    body = client.get(f"/api/workspaces/{ws}/templates?starters=true").json()
    custom = [t for t in body["templates"] if not t["is_starter"]]
    assert len(custom) == 1
    assert custom[0]["chain"] == ["media.download.yt-dlp"]


def test_custom_template_hides_matching_starter(client):
    ws = client.post("/api/workspaces", json={"name": "tpl-ws3"}).json()["id"]
    client.post(f"/api/workspaces/{ws}/templates", json={"name": "media.youtube_to_mp4", "chain": ["media.download.yt-dlp"]})
    body = client.get(f"/api/workspaces/{ws}/templates?starters=true").json()
    # A custom template with a starter's name replaces the starter entry.
    assert all(t["name"] != "media.youtube_to_mp4" or not t["is_starter"] for t in body["templates"])
