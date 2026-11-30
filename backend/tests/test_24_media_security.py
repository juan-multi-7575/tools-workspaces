import pytest
from pathlib import Path

from app.paths import run_dir
from app.workspaces import create_workspace


def test_delete_media_glob_injection():
    ws = "test_sec_ws"
    create_workspace(ws)
    r_dir = run_dir(ws, "run_sec")
    r_dir.mkdir(parents=True, exist_ok=True)
    (r_dir / "keep.txt").write_text("keep")
    (r_dir / "other.txt").write_text("other")
    from app.workspaces import delete_workspace_media_file

    # "*" should NOT delete both; should return False and leave files
    assert delete_workspace_media_file(ws, "*") is False
    assert (r_dir / "keep.txt").exists()
    assert (r_dir / "other.txt").exists()
    # "../" traversal should be sanitized
    assert delete_workspace_media_file(ws, "../keep.txt") is False


def test_ffmpeg_subtitle_escape(tmp_path, monkeypatch):
    from app.workspaces import mux_subtitles_to_video
    ws = "test_sec_ws2"
    create_workspace(ws)
    v = tmp_path / "video.mp4"
    v.write_bytes(b"video")
    subtitle = tmp_path / "a'b.srt"
    subtitle.write_text("1\n00:00:00 --> 00:00:01\nHi")
    captured = {}
    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        Path(cmd[-1]).write_bytes(b"output")
        return type("Result", (), {"returncode": 0, "stderr": ""})()
    monkeypatch.setattr("app.workspaces.subprocess.run", fake_run)
    mux_subtitles_to_video(ws, str(v), str(subtitle), burn_in=True)
    filter_value = captured["cmd"][captured["cmd"].index("-vf") + 1]
    assert "a\\'b.srt" in filter_value
