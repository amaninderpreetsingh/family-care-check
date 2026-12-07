"""Replays replies recorded from Ollama 0.40.3. Nothing here uses the network."""

import io
import json
import socket
from pathlib import Path

import pytest
import requests
from requests.adapters import BaseAdapter

from fcc_etl.llm.ollama import LLMFailed, LLMUnavailable, Ollama

RECORDED = Path(__file__).parent / "fixtures" / "llm"
MESSAGES = [{"role": "user", "content": "[1] The cart was unlocked. [2] The licensee was fined $500."}]
SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "plain_text": {"type": "string"},
                    "sentence_ids": {"type": "array", "items": {"type": "integer"}},
                },
                "required": ["plain_text", "sentence_ids"],
            },
        }
    },
    "required": ["items"],
}
ANSWER = {
    "items": [
        {
            "plain_text": "On March 4, 2024, staff left the medication cart unlocked in the hallway.",
            "sentence_ids": [1],
        },
        {"plain_text": "The licensee was fined $500.", "sentence_ids": [2]},
    ]
}


class FakeOllama(BaseAdapter):
    """Plays `replies` in order: (status, recording) or an exception."""

    def __init__(self):
        super().__init__()
        self.replies, self.sent = [], []

    def send(self, request, **kwargs):
        self.sent.append((request.url, json.loads(request.body)))
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        response = requests.Response()
        response.status_code, response.url, response.request = reply[0], request.url, request
        response.raw = io.BytesIO((RECORDED / f"{reply[1]}.json").read_bytes())
        return response

    def close(self):
        pass


@pytest.fixture
def server():
    return FakeOllama()


@pytest.fixture
def ollama(server, monkeypatch):
    def no_network(*args, **kwargs):
        raise AssertionError("a test tried to use the network")

    monkeypatch.setattr(socket.socket, "connect", no_network)
    monkeypatch.setattr("fcc_etl.config.get", lambda name, default="": default)
    client = Ollama()
    client.session.mount("http://", server)
    return client


def test_returns_the_parsed_answer_and_asks_for_the_schema(ollama, server):
    server.replies = [(200, "valid")]
    assert ollama.chat(MESSAGES, SCHEMA) == ANSWER
    [(url, body)] = server.sent
    assert url == "http://127.0.0.1:11434/api/chat"
    assert (body["model"], body["format"], body["messages"]) == ("qwen3.6:35b-a3b", SCHEMA, MESSAGES)
    assert body["options"]["temperature"] == 0
    assert body["truncate"] is False  # or Ollama quietly drops part of a long document


def test_retries_once_and_tells_the_model_what_was_wrong(ollama, server):
    server.replies = [(200, "not_json"), (200, "valid")]
    assert ollama.chat(MESSAGES, SCHEMA) == ANSWER
    retry = server.sent[1][1]["messages"]  # the same prompt at temperature 0 would fail the same way
    assert retry[:-2] == MESSAGES
    assert [message["role"] for message in retry[-2:]] == ["assistant", "user"]


def test_fails_after_one_retry_when_the_answer_breaks_the_schema(ollama, server):
    server.replies = [(200, "valid")] * 3
    one_item = {"type": "object", "properties": {"items": {"type": "array", "maxItems": 1}}}
    with pytest.raises(LLMFailed) as error:
        ollama.chat(MESSAGES, one_item)
    assert len(server.sent) == 2
    assert "medication" not in str(error.value)  # errors get logged, a family's words must not


@pytest.mark.parametrize(
    ("reply", "error"),
    [
        ((200, "cut_off"), LLMFailed),
        ((400, "too_long_400"), LLMFailed),
        ((501, "no_structured_output_501"), LLMUnavailable),
        (requests.ConnectionError(), LLMUnavailable),
    ],
)
def test_one_bad_document_is_told_apart_from_ollama_being_down(ollama, server, reply, error):
    server.replies = [reply] * 3
    with pytest.raises(error):
        ollama.chat(MESSAGES, SCHEMA)
    assert len(server.sent) == 2
