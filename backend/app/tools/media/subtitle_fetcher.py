from app.tools.base import Tool, ToolManifest, ToolRunContext, ToolResult


class SubtitleFetcherTool(Tool):
    manifest = ToolManifest(
        id="media.subtitle.fetch",
        name="Subtitle Fetcher",
        description="Fetch subtitle tracks for a media source (stub).",
        category="Media",
        tags=["media", "subtitles"],
        input_kinds=["video"],
        output_kinds=["document"],
        parameters_schema={
            "input_path": {"type": "string", "title": "Input media path"},
            "url": {"type": "string", "title": "Media URL"},
        },
    )

    async def execute(self, context: ToolRunContext) -> ToolResult:
        return ToolResult(status="failed", error="Subtitle fetching is not implemented as a separate tool. Use the downloader options instead.")
