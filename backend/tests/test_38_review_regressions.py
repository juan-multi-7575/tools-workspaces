import asyncio
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import paths
from app.core.cache import cache_key, find_cached_artifacts_for_node
from app.main import app
from app.pipeline import run_pipeline
from app.tools.base import ToolResult
from app.workspaces import create_workspace, delete_artifact, list_workspace_media, save_run_meta


def test_security_boundary_and_artifact_roots(client, tmp_path):
    secret = tmp_path / 'secret.txt'
    secret.write_text('private')
    assert client.get('/api/artifacts/content', params={'path': str(secret)}).status_code == 403
    assert client.get('/api/health', headers={'Origin': 'https://evil.example'}).status_code == 403
    assert client.post('/api/tools/script_runner/execute', headers={'Origin': 'https://evil.example'}, json={}).status_code == 403
    assert client.get('/api/health', headers={'Host': 'evil.example'}).status_code == 403
    remote = TestClient(app, client=('192.0.2.10', 1234))
    assert remote.get('/api/health').status_code == 403
    paths.UPLOADS.mkdir(exist_ok=True)
    (paths.UPLOADS / 'link').symlink_to(secret)
    assert client.get('/api/artifacts/content', params={'path': str(paths.UPLOADS / 'link')}).status_code == 403


def test_uploads_with_same_name_do_not_replace_one_another(client):
    first = client.post('/api/upload?filename=test.txt', content=b'one').json()
    second = client.post('/api/upload?filename=test.txt', content=b'two').json()
    assert first['path'] != second['path']
    assert Path(first['path']).read_bytes() == b'one'
    assert Path(second['path']).read_bytes() == b'two'


def test_artifact_deletion_is_run_specific():
    create_workspace('sample')
    first = paths.run_dir('sample', 'one') / 'output.txt'
    second = paths.run_dir('sample', 'two') / 'output.txt'
    first.write_text('one')
    second.write_text('two')
    media = paths.workspace_media_dir('sample')
    (media / 'one.txt').symlink_to(first)
    (media / 'two.txt').symlink_to(second)
    assert len(list_workspace_media('sample')['all_files']) == 2
    assert delete_artifact('sample', 'one', 'output.txt')
    assert not first.exists() and second.read_text() == 'two'
    assert not (media / 'one.txt').is_symlink() and (media / 'two.txt').is_symlink()


def test_cache_key_rejects_changed_content_and_other_tool(tmp_path):
    create_workspace('sample')
    inp = tmp_path / 'input.txt'
    inp.write_text('before')
    params = {'input_path': str(inp), 'format': 'txt'}
    key = cache_key('tool-a', params)
    output = paths.run_dir('sample', 'one') / 'result.txt'
    output.write_text('output')
    save_run_meta('sample', 'one', {'tool_id': 'tool-a', 'status': 'completed', 'cache_key': key,
                                   'artifacts': [{'path': str(output), 'name': output.name, 'kind': 'text'}]})
    assert find_cached_artifacts_for_node('sample', 'tool-a', params)
    assert not find_cached_artifacts_for_node('sample', 'tool-b', params)
    inp.write_text('after')
    assert not find_cached_artifacts_for_node('sample', 'tool-a', params)


@pytest.mark.anyio
async def test_linear_pipeline_stops_on_failure(monkeypatch):
    create_workspace('sample')
    from app import pipeline
    calls = []
    class Dummy:
        from app.tools.base import ToolManifest
        manifest = ToolManifest(id='dummy', name='dummy', description='dummy')
        async def execute(self, context):
            calls.append(1)
            return ToolResult(status='failed', error='broken')
    monkeypatch.setattr(pipeline, 'get', lambda _: Dummy())
    result = await run_pipeline('sample', [{'tool_id': 'dummy'}, {'tool_id': 'dummy'}])
    assert len(calls) == len(result) == 1


def test_cancelled_queued_download_stream_finishes(client):
    item = client.post('/api/downloads', json={'url': 'https://example.com/video'}).json()
    client.post(f"/api/downloads/{item['id']}/cancel")
    response = client.get(f"/api/downloads/{item['id']}/stream")
    assert '"cancelled"' in response.text


def test_upload_request_size_limit(client, monkeypatch):
    monkeypatch.setattr('app.main.UPLOAD_MAX_BYTES', 4)
    assert client.post('/api/upload?filename=test.txt', content=b'12345').status_code == 413


@pytest.mark.anyio
async def test_dag_routes_named_ports_and_reuses_matching_cache(monkeypatch, tmp_path):
    from app.core.dag import DAGPipelineSpec, validate_dag
    from app.core.scheduler import execute_dag_pipeline
    from app.tools.base import Artifact, PortSpec, ToolManifest
    from app import registry
    create_workspace('sample')
    input_file = tmp_path / 'source.txt'
    input_file.write_text('first')
    calls = []
    class Source:
        manifest = ToolManifest(id='test.source', name='Source', description='',
                                output_ports=[PortSpec(name='text-out', kind='text'), PortSpec(name='audio-out', kind='audio')])
        async def execute(self, ctx):
            calls.append('source')
            folder = Path(ctx.destination)
            (folder / 'out.txt').write_text('words')
            (folder / 'out.wav').write_text('audio')
            return ToolResult(status='completed', artifacts=[
                Artifact(path=str(folder / 'out.wav'), name='out.wav', kind='audio', port='audio-out'),
                Artifact(path=str(folder / 'out.txt'), name='out.txt', kind='text', port='text-out')])
    class Sink:
        manifest = ToolManifest(id='test.sink', name='Sink', description='',
                                input_ports=[PortSpec(name='message', kind='text')])
        input_param = 'input_path'
        async def execute(self, ctx):
            calls.append(ctx.params['message'])
            folder = Path(ctx.destination)
            (folder / 'sink.txt').write_text('done')
            return ToolResult(status='completed', artifacts=[Artifact(path=str(folder / 'sink.txt'), name='sink.txt', kind='text')])
    monkeypatch.setitem(registry.REGISTRY, 'test.source', Source())
    monkeypatch.setitem(registry.REGISTRY, 'test.sink', Sink())
    spec = DAGPipelineSpec(nodes=[{'id': 'a', 'tool_id': 'test.source', 'params': {'input_path': str(input_file)}}, {'id': 'b', 'tool_id': 'test.sink'}],
                           edges=[{'source_node': 'a', 'source_port': 'text-out', 'target_node': 'b', 'target_port': 'message'}], cache_policy='reuse')
    assert validate_dag(spec).valid
    results = await execute_dag_pipeline('sample', spec)
    assert [r['status'] for r in results] == ['completed', 'completed']
    assert calls[-1].endswith('out.txt')
    calls.clear()
    results = await execute_dag_pipeline('sample', spec)
    assert results[0]['cached'] is True
    assert 'source' not in calls
    input_file.write_text('changed')
    calls.clear()
    results = await execute_dag_pipeline('sample', spec)
    assert results[0]['cached'] is False
    assert 'source' in calls
    spec.edges[0].source_port = 'missing'
    assert not validate_dag(spec).valid


def test_download_stream_replays_for_multiple_subscribers(client):
    from app.download_manager import get_manager
    task = get_manager().enqueue({})
    task.progress_queue.put_nowait({'status': 'downloading', 'percent': 50})
    task.status = 'failed'
    task.error = 'failed test'
    one = client.get(f'/api/downloads/{task.id}/stream').text
    two = client.get(f'/api/downloads/{task.id}/stream').text
    assert '50' in one and '50' in two
    assert 'failed test' in one and 'failed test' in two


def test_silent_downloader_can_be_cancelled(tmp_path, monkeypatch):
    import threading
    import time
    from app.tools.downloader import execute_ydl, YdlCancelledError
    executable = tmp_path / 'yt-dlp'
    executable.write_text('#!/bin/sh\nexec sleep 30\n')
    executable.chmod(0o755)
    monkeypatch.setenv('PATH', f"{tmp_path}:{__import__('os').environ.get('PATH', '')}")
    event = threading.Event()
    timer = threading.Timer(0.2, event.set)
    timer.start()
    start = time.monotonic()
    try:
        with pytest.raises(YdlCancelledError):
            execute_ydl('https://example.com/video', {}, tmp_path, cancel_event=event, timeout=10)
        assert time.monotonic() - start < 5
    finally:
        timer.cancel()


def test_mux_rejects_output_traversal(tmp_path):
    from app.workspaces import mux_subtitles_to_video
    create_workspace('sample')
    video = tmp_path / 'video.mp4'
    subtitle = tmp_path / 'subs.srt'
    video.write_bytes(b'video')
    subtitle.write_bytes(b'subtitle')
    with pytest.raises(ValueError, match='filename'):
        mux_subtitles_to_video('sample', str(video), str(subtitle), output_name='../../escape.mp4')
    assert not (tmp_path / 'escape.mp4').exists()
