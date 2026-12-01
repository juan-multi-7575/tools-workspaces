import asyncio
import json
from pathlib import Path

import pytest
from app import paths
from app.download_manager import DownloadManager
from app.tools.base import ToolRunContext, ToolResult
from app.tools.downloader import DownloaderTool, execute_ydl


@pytest.mark.anyio
async def test_jobs_isolate_outputs_and_honor_destination(monkeypatch):
    import app.tools.downloader as dl
    def fake(url, params, outdir, *args):
        p = outdir / 'same.mp4'
        p.write_text(url)
        return [p]
    monkeypatch.setattr(dl, 'execute_ydl', fake)
    base = paths.DOWNLOADS / 'chosen'
    async def run(url):
        return await DownloaderTool().execute(ToolRunContext(kind='standalone', destination=str(base), params={'url': url}))
    a, b = await asyncio.gather(run('https://example.com/a'), run('https://example.com/b'))
    pa, pb = Path(a.artifacts[0].path), Path(b.artifacts[0].path)
    assert pa != pb and pa.parent.parent == pb.parent.parent == base
    assert pa.read_text() == 'https://example.com/a' and pb.read_text() == 'https://example.com/b'
    assert a.artifacts[0].kind == 'video'


@pytest.mark.anyio
async def test_destination_and_template_escape_rejected(tmp_path):
    paths.DOWNLOADS.mkdir()
    outside = tmp_path / 'outside'
    outside.mkdir()
    (paths.DOWNLOADS / 'link').symlink_to(outside, target_is_directory=True)
    tool = DownloaderTool()
    async def run(destination='', template='%(title)s.%(ext)s'):
        return await tool.execute(ToolRunContext(kind='standalone', destination=str(destination), params={'url': 'https://example.com', 'output_template': template}))
    assert (await run(paths.DOWNLOADS / 'link')).status == 'failed'
    for template in ('../escape', '/tmp/escape', 'dir\\escape'):
        assert (await run('', template)).status == 'failed'
    assert not list(outside.iterdir())


def test_cli_terminator_and_authoritative_final_file(tmp_path, monkeypatch):
    import app.tools.downloader as dl
    final = tmp_path / 'final.mp4'
    intermediate = tmp_path / 'intermediate.mp4'
    final.write_text('final'); intermediate.write_text('intermediate')
    captured = []
    class Proc:
        def __init__(self, cmd, **kwargs):
            captured.extend(cmd)
            self.stdout = iter([f'[download] Destination: {intermediate}\n', '__ARENA_FILE__' + json.dumps(str(final)) + '\n'])
            self.returncode = 0
        def wait(self): return 0
    monkeypatch.setattr(dl.subprocess, 'Popen', Proc)
    assert execute_ydl('-option-like-url', {}, tmp_path) == [final]
    assert captured[-2:] == ['--', '-option-like-url']


@pytest.mark.anyio
async def test_running_removal_does_not_free_worker_slot(monkeypatch):
    entered, release = asyncio.Event(), asyncio.Event()
    async def execute(self, ctx):
        entered.set()
        await release.wait()
        return ToolResult(status='cancelled')
    monkeypatch.setattr(DownloaderTool, 'execute', execute)
    mgr = DownloadManager(max_concurrent=1)
    first = mgr.enqueue({'url': 'https://example.com/a'})
    second = mgr.enqueue({'url': 'https://example.com/b'})
    scheduler = asyncio.create_task(mgr.start())
    await asyncio.wait_for(entered.wait(), 2)
    assert mgr.cancel(first.id)
    assert not mgr.remove_task(first.id)
    await asyncio.sleep(.3)
    assert mgr.active_count() == 1 and second.status == 'queued'
    release.set()
    await asyncio.sleep(.3)
    scheduler.cancel()
    await asyncio.gather(scheduler, return_exceptions=True)
    await mgr.shutdown()
    assert not mgr._workers


def test_recovery_is_explicit_and_secrets_not_persisted():
    mgr = DownloadManager(); mgr.load()
    safe = mgr.enqueue({'url': 'https://example.com/video', 'format_preset': '720p', 'cookies_from_browser': 'none'})
    sensitive = mgr.enqueue({'url': 'https://user:pass@example.com/video?token=secret', 'raw_args': '--user-agent secret'})
    safe.status = 'running'; mgr._save()
    text = (paths.CONFIG / 'downloads.json').read_text()
    assert all(secret not in text for secret in ('user:pass', 'token=secret', 'user-agent secret'))
    recovered = DownloadManager(); recovered.load()
    assert recovered.get(safe.id).status == 'interrupted'
    assert recovered.get(sensitive.id).status == 'interrupted'
    assert recovered.retry(safe.id).params == safe.params
    assert recovered.retry(sensitive.id) is None


def test_corrupt_history_does_not_get_overwritten():
    paths.CONFIG.mkdir()
    file = paths.CONFIG / 'downloads.json'; file.write_text('{bad')
    with pytest.raises(RuntimeError):
        DownloadManager().load()
    assert file.read_text() == '{bad'


def test_request_validation_and_retry_route(client):
    assert client.post('/api/downloads', json={'url': '-x'}).status_code == 422
    assert client.post('/api/downloads', json={'url': 'https://example.com/a', 'concurrent_fragments': 10000}).status_code == 422
    task = client.post('/api/downloads', json={'url': 'https://example.com/a'}).json()
    client.post(f"/api/downloads/{task['id']}/cancel")
    response = client.post(f"/api/downloads/{task['id']}/retry")
    assert response.status_code == 200 and response.json()['id'] != task['id']


def test_metadata_reports_formats_and_option_overrides_preset(monkeypatch):
    import app.tools.downloader as dl
    class Proc:
        returncode = 0
        stdout = json.dumps({'title': 'Test', 'formats': [{'format_id': '137', 'ext': 'mp4', 'vcodec': 'avc', 'acodec': 'none'}], 'subtitles': {'en': []}})
    monkeypatch.setattr(dl.subprocess, 'run', lambda *a, **k: Proc())
    info = dl.resolve_media_url('https://example.com/video')
    assert info['formats'][0]['format_id'] == '137' and info['subtitle_languages'] == ['en']
    assert dl.build_ydl_opts({'format_preset': '720p', 'format_id': '137'}, '/tmp/file')['format'] == '137'


@pytest.mark.anyio
async def test_helpers_never_claim_fake_files():
    from app.tools.media.url_resolver import UrlResolverTool
    from app.tools.media.format_selector import FormatSelectorTool
    from app.tools.media.subtitle_fetcher import SubtitleFetcherTool
    from app.tools.media.thumbnail_fetcher import ThumbnailFetcherTool
    ctx = ToolRunContext(kind='standalone', destination='', params={'url': 'https://example.com/a'})
    for cls in (UrlResolverTool, FormatSelectorTool):
        result = await cls().execute(ctx)
        assert result.status == 'completed' and not result.artifacts and result.data
    for cls in (SubtitleFetcherTool, ThumbnailFetcherTool):
        result = await cls().execute(ctx)
        assert result.status == 'failed' and not result.artifacts


def test_nested_workspace_artifact_is_visible_and_downloadable(client):
    from app.workspaces import list_artifacts, list_workspace_media
    base = paths.run_dir('workspace', 'run')
    target = base / 'job-test' / 'clip.mp4'
    target.parent.mkdir(); target.write_bytes(b'media')
    assert list_artifacts('workspace', 'run')[0]['path'] == 'job-test/clip.mp4'
    response = client.get('/api/workspaces/workspace/runs/run/artifacts/job-test/clip.mp4/download')
    assert response.status_code == 200 and response.content == b'media'


def test_fake_ytdlp_process_reports_final_and_sidecar(monkeypatch, tmp_path):
    import os
    import app.tools.downloader as dl
    executable = tmp_path / 'yt-dlp'
    executable.write_text('''#!/usr/bin/env python3
import json, pathlib, sys
args = sys.argv
out = pathlib.Path(args[args.index('-o') + 1]).parent
media = out / 'movie.mp4'
media.write_text('video')
(out / 'movie.en.vtt').write_text('captions')
print('__ARENA_FILE__' + json.dumps(str(media)), flush=True)
''')
    executable.chmod(0o755)
    monkeypatch.setattr(dl, '_ytdlp_env', lambda: {**os.environ, 'PATH': str(tmp_path) + os.pathsep + os.environ['PATH']})
    output = tmp_path / 'out'; output.mkdir()
    result = execute_ydl('https://example.com', {}, output)
    assert {p.name for p in result} == {'movie.mp4', 'movie.en.vtt'}


@pytest.mark.anyio
async def test_real_child_cancellation_does_not_touch_other_job(monkeypatch, tmp_path):
    import os
    import app.tools.downloader as dl
    executable = tmp_path / 'yt-dlp'
    executable.write_text('''#!/usr/bin/env python3
import pathlib, sys, time
out = pathlib.Path(sys.argv[sys.argv.index('-o') + 1]).parent
(out / 'fragment.part').write_text('partial')
print('[download] __YTDLP_PROGRESS__ 10% of 1/10 at 1 ETA 1', flush=True)
time.sleep(30)
''')
    executable.chmod(0o755)
    monkeypatch.setattr(dl, '_ytdlp_env', lambda: {**os.environ, 'PATH': str(tmp_path) + os.pathsep + os.environ['PATH']})
    a, b = tmp_path / 'a', tmp_path / 'b'
    a.mkdir(); b.mkdir()
    keep = b / 'fragment.part'; keep.write_text('other')
    event = asyncio.Event()
    async def cancel():
        for _ in range(100):
            if (a / 'fragment.part').exists():
                event.set(); return
            await asyncio.sleep(.02)
        raise AssertionError('fake download did not start')
    download = asyncio.create_task(asyncio.to_thread(execute_ydl, 'https://example.com/a', {}, a, None, event, 5))
    await cancel()
    with pytest.raises(dl.YdlCancelledError):
        await asyncio.wait_for(download, 5)
    assert not (a / 'fragment.part').exists() and keep.read_text() == 'other'


def test_inspection_errors_are_not_fake_success(client, monkeypatch):
    monkeypatch.setattr('app.tools.downloader.resolve_media_url', lambda url: {'ok': False, 'error': 'unavailable'})
    response = client.get('/api/tools/downloader/info', params={'url': 'https://example.com/video'})
    assert response.status_code == 502
    assert response.json()['error']['code'] == 'PREVIEW_UNAVAILABLE'


def test_remote_downloader_cache_never_assumes_url_content_immutable():
    from app.core.cache import cache_key
    assert cache_key('media.download.yt-dlp', {'url': 'https://example.com/video'}) is None


def test_terminal_stream_contains_version_and_result(client):
    from app.download_manager import get_manager
    task = get_manager().enqueue({'url': 'https://example.com/video'})
    task.status = 'completed'
    task.result = {'status': 'completed', 'artifacts': [{'path': '/some/file.mp4', 'name': 'file.mp4', 'kind': 'video'}]}
    response = client.get(f'/api/downloads/{task.id}/stream')
    frames = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
    assert frames[-1]['version'] == 1 and frames[-1]['id'] == task.id
    assert frames[-1]['result']['artifacts'][0]['name'] == 'file.mp4'


@pytest.mark.anyio
async def test_workspace_download_rejects_escape_and_symlinks(tmp_path):
    paths.WORKSPACES.mkdir()
    outside = tmp_path / 'outside'; outside.mkdir()
    (paths.WORKSPACES / 'link').symlink_to(outside, target_is_directory=True)
    tool = DownloaderTool()
    for workspace_id in ('../outside', 'link'):
        result = await tool.execute(ToolRunContext(kind='workspace', destination='', workspace_id=workspace_id,
                                                    run_id='r', params={'url': 'https://example.com/a'}))
        assert result.status == 'failed'
    assert not list(outside.iterdir())


def test_display_title_recovery_and_sensitive_metadata_not_saved():
    mgr = DownloadManager(); mgr.load()
    safe = mgr.enqueue({'url': 'https://example.com/video', '_display_title': 'My clip https://example.com/?secret=abc'})
    sensitive = mgr.enqueue({'url': 'https://example.com/video?token=secret', '_display_title': 'Private secret'})
    assert safe.display_title == 'My clip [URL]'
    assert '_display_title' not in safe.params
    assert mgr.list_tasks()[0]['display_title'] == 'My clip [URL]'
    assert 'Private secret' not in (paths.CONFIG / 'downloads.json').read_text()
    recovered = DownloadManager(); recovered.load()
    assert recovered.get(safe.id).display_title == 'My clip [URL]'
    assert recovered.get(sensitive.id).display_title is None


def test_cancelling_is_visible_in_task_list():
    mgr = DownloadManager()
    task = mgr.enqueue({'url': 'https://example.com/video'})
    task.status = 'running'
    assert mgr.cancel(task.id)
    assert mgr.list_tasks()[0]['cancelling'] is True


def test_specific_inspection_errors_are_public_without_raw_details(client, monkeypatch):
    for code, status in [('INVALID_URL', 400), ('DEPENDENCY_UNAVAILABLE', 502), ('PREVIEW_TIMEOUT', 502)]:
        monkeypatch.setattr('app.tools.downloader.resolve_media_url', lambda url: {'ok': False, 'error_code': code, 'error': 'secret'})
        response = client.get('/api/tools/downloader/info', params={'url': 'https://example.com/video'})
        assert response.status_code == status
        assert response.json()['error']['code'] == code
        assert 'secret' not in response.text


def test_video_only_presets_never_fall_back_to_muxed_or_audio():
    from app.tools.downloader import build_ydl_opts
    for preset in ('best', '1080p', 'h264', 'vp9', 'av1', 'audio'):
        selected = build_ydl_opts({'download_mode': 'video_only', 'format_preset': preset}, 'tmpl')['format']
        assert selected.startswith('bestvideo')
        assert '+bestaudio' not in selected and '/best' not in selected
