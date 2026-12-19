"""Regression tests for minute generation when an LLM hits its output cap."""

from __future__ import annotations

import asyncio
import json
import re

from imeeting.llm import minutes as mod
from imeeting.llm.client import LLMTruncatedError


def _lines(count: int) -> list[mod.TranscriptLine]:
    # Each line exceeds the merge threshold and together they form several
    # SINGLE_PASS_LIMIT-sized map chunks.
    return [
        mod.TranscriptLine(
            start_ms=i * 1000,
            speaker=None,
            text=f"标记{i + 1:02d}" + "会议内容" * 500,
            end_ms=(i + 1) * 1000,
        )
        for i in range(count)
    ]


def _markers(prompt: str) -> list[int]:
    return sorted({int(value) for value in re.findall(r"标记(\d\d)", prompt)})


class _ReduceTruncatingClient:
    """Reject reductions above a fixed number of map parts, like a token cap."""

    configured = True
    model = "fake-model"

    def __init__(self, max_markers: int):
        self.max_markers = max_markers
        self.reduce_sizes: list[int] = []

    async def chat(self, messages, **kwargs):
        prompt = messages[0]["content"]
        if kwargs.get("purpose") == "minutes_map":
            return "分段摘要：" + "、".join(
                f"标记{value:02d}" for value in _markers(prompt)
            )
        if kwargs.get("purpose") == "minutes_reduce":
            markers = _markers(prompt)
            self.reduce_sizes.append(len(markers))
            if len(markers) > self.max_markers:
                raise LLMTruncatedError("模型输出达到长度上限，未采用不完整内容")
            return json.dumps(
                {
                    "summary": "汇总结论",
                    "topics": [
                        {
                            "title": f"标记{value:02d}",
                            "detail": f"第{value}部分",
                            "conclusion": "",
                        }
                        for value in markers
                    ],
                    "todos": [],
                },
                ensure_ascii=False,
            )
        raise AssertionError(f"unexpected purpose: {kwargs.get('purpose')}")


def test_final_minutes_retry_reduce_in_smaller_groups_without_losing_topics(monkeypatch):
    """A truncated whole-meeting reduce must be split, not surfaced to the user."""
    client = _ReduceTruncatingClient(max_markers=3)
    monkeypatch.setattr(mod, "LLMClient", lambda: client)

    result = asyncio.run(mod.generate_minutes(_lines(12)))

    assert [topic["title"] for topic in result["topics"]] == [
        f"标记{value:02d}" for value in range(1, 13)
    ]
    # The original call is attempted once, then halves are retried depth-first.
    assert client.reduce_sizes == [12, 6, 3, 3, 6, 3, 3]


def test_single_pass_truncation_falls_back_to_map_reduce(monkeypatch):
    class Client:
        configured = True
        model = "fake-model"

        def __init__(self):
            self.purposes: list[str] = []

        async def chat(self, messages, **kwargs):
            purpose = kwargs.get("purpose")
            self.purposes.append(purpose)
            if purpose == "minutes":
                raise LLMTruncatedError("模型输出达到长度上限，未采用不完整内容")
            if purpose == "minutes_map":
                return "唯一分段的完整摘要"
            return json.dumps(
                {"summary": "分段合并后的完整纪要", "topics": [], "todos": []},
                ensure_ascii=False,
            )

    client = Client()
    monkeypatch.setattr(mod, "LLMClient", lambda: client)

    result = asyncio.run(
        mod.generate_minutes([mod.TranscriptLine(0, "主讲", "短会议内容", 1000)])
    )

    assert result["summary"] == "分段合并后的完整纪要"
    assert client.purposes == ["minutes", "minutes_map", "minutes_reduce"]


def test_truncated_map_chunk_is_split_and_all_parts_are_kept(monkeypatch):
    class Client:
        configured = True
        model = "fake-model"

        def __init__(self):
            self.map_calls = 0

        async def chat(self, messages, **kwargs):
            prompt = messages[0]["content"]
            markers = _markers(prompt)
            if kwargs.get("purpose") == "minutes_map":
                self.map_calls += 1
                if len(markers) > 1:
                    raise LLMTruncatedError("模型输出达到长度上限，未采用不完整内容")
                return "分段摘要：" + f"标记{markers[0]:02d}"
            return json.dumps(
                {
                    "summary": "完整汇总",
                    "topics": [
                        {"title": f"标记{value:02d}", "detail": "", "conclusion": ""}
                        for value in markers
                    ],
                    "todos": [],
                },
                ensure_ascii=False,
            )

    client = Client()
    monkeypatch.setattr(mod, "LLMClient", lambda: client)

    result = asyncio.run(mod.generate_minutes(_lines(6)))

    assert [topic["title"] for topic in result["topics"]] == [
        f"标记{value:02d}" for value in range(1, 7)
    ]
    assert client.map_calls > 6, "truncated map calls must have been retried"


def test_unreducible_single_map_summary_degrades_to_complete_plain_text(monkeypatch):
    class Client:
        configured = True
        model = "fake-model"

        async def chat(self, messages, **kwargs):
            if kwargs.get("purpose") == "minutes_map":
                return "这是已经完整输出的分段摘要"
            raise LLMTruncatedError("模型输出达到长度上限，未采用不完整内容")

    monkeypatch.setattr(mod, "LLMClient", lambda: Client())
    monkeypatch.setattr(mod, "_split_by_window", lambda *_: [_lines(1)])

    result = asyncio.run(mod.generate_minutes(_lines(1)))

    assert result["summary"].endswith("这是已经完整输出的分段摘要")
    assert result["topics"] == []


def test_rolling_update_requests_and_merges_only_the_delta(monkeypatch):
    """Rolling drafts must not ask the model to repeat an ever-growing full state."""
    from imeeting.llm import progressive
    from imeeting.models import Minutes

    previous = Minutes(
        meeting_id=5,
        summary="旧摘要" * 50,
        topics=json.dumps(
            [
                {
                    "title": "已有议题",
                    "detail": "旧详情",
                    "conclusion": "旧结论",
                    "evidence": [{"text": "旧证据"}],
                },
                {
                    "title": "保留议题",
                    "detail": "未变化",
                    "conclusion": "",
                    "evidence": [{"text": "未变化的旧证据"}],
                },
            ],
            ensure_ascii=False,
        ),
        todos=json.dumps(
            [
                {"task": "已有待办", "owner": "张三", "due": "今天"},
                {"task": "保留待办", "owner": "王五", "due": ""},
            ],
            ensure_ascii=False,
        ),
        transcript_end_ms=1000,
    )
    captured: dict[str, str] = {}

    class Client:
        configured = True
        model = "fake-model"

        async def chat(self, messages, **kwargs):
            captured["prompt"] = messages[0]["content"]
            return json.dumps(
                {
                    "summary": "更新后的整体摘要" * 20,
                    "topics": [
                        {
                            "title": "已有议题",
                            "detail": "更新后的详情",
                            "conclusion": "更新后的结论",
                        },
                        {"title": "新增议题", "detail": "新详情", "conclusion": ""},
                    ],
                    "todos": [
                        {"task": "已有待办", "owner": "李四", "due": "明天"},
                        {"task": "新增待办", "owner": "赵六", "due": "周五"},
                    ],
                },
                ensure_ascii=False,
            )

    monkeypatch.setattr(progressive, "LLMClient", lambda: Client())
    result = asyncio.run(
        progressive._rolling_update(
            previous,
            [mod.TranscriptLine(2000, "主讲", "新增内容" * 50, 4000)],
        )
    )

    assert "只输出" in captured["prompt"] and "不要重复" in captured["prompt"]
    assert [topic["title"] for topic in result["topics"]] == [
        "已有议题",
        "保留议题",
        "新增议题",
    ]
    assert result["topics"][0]["detail"] == "更新后的详情"
    assert result["topics"][1]["evidence"] == [{"text": "未变化的旧证据"}]
    assert {todo["task"]: todo["owner"] for todo in result["todos"]} == {
        "已有待办": "李四",
        "保留待办": "王五",
        "新增待办": "赵六",
    }


def test_reduce_output_budget_scales_when_a_long_reduce_is_split():
    """Smaller retry groups must also carry smaller output budgets."""
    root = mod._reduce_prompt(
        "", "", "摘要", part_count=30, total_parts=30
    )
    leaf = mod._reduce_prompt(
        "", "", "摘要", part_count=1, total_parts=30
    )

    assert f"summary 不超过 {mod.REDUCE_SUMMARY_MAX_CHARS} 字" in root
    assert f"topics 最多 {mod.REDUCE_TOPIC_MAX_ITEMS} 项" in root
    assert f"todos 最多 {mod.REDUCE_TODO_MAX_ITEMS} 项" in root
    assert "summary 不超过 120 字" in leaf
    assert "topics 最多 1 项" in leaf
    assert "todos 最多 1 项" in leaf
    assert mod._scaled_budget(14, 1, 1, 30) == 1
