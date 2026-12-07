"""Plain-English summaries of state reports, written by the local model. Free, and nothing leaves this Mac.

    python -m fcc_etl run summarize              # every new or changed report, newest first
    python -m fcc_etl run summarize --limit 50   # a trial run

The model only points at numbered sentences. Quotes and allegation headings are copied from our stored
text. Everything is saved as 'pending': nothing is published until the verification checks pass it.

To change the prompt, add a new prompts/summary_vN.md and update PROMPT_VERSION: every report is then
summarized again. Editing a prompt file in place changes nothing for reports already done.
"""

import argparse
import json
import sqlite3
from datetime import UTC, datetime
from pathlib import Path

import requests

from fcc_etl import workdb
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.llm.ollama import LLMFailed, LLMUnavailable, Ollama

PROMPT_VERSION = "summary_v1"
PROMPT = Path(__file__).parents[1] / "prompts" / f"{PROMPT_VERSION}.md"

TOPICS = [
    "medicine",
    "falls",
    "abuse_neglect",
    "daily_care",
    "medical_care",
    "staffing",
    "food",
    "cleanliness_safety",
    "residents_rights",
    "money_contracts",
    "records_reporting",
    "other",
]
HARM_LEVELS = ["none", "risk", "harm", "death"]

MAX_TRIES = 3
"""Runs in which one report can fail before we give up on it. Timeouts don't count."""

MAX_FAILED_IN_A_ROW = 3
"""A hung server looks like bad input, so this many failures in a row stop the job."""

# A report the model gave no usable answer for is a 'failed' summary with no items, and its tries in `checks`.
# Only this job writes "tries", so a summary that failed verification is never redone.
TRIES = "json_extract(s.checks, '$[0].tries')"


def _object(properties: dict) -> dict:
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties),
        "additionalProperties": False,
    }


def answer_schema(sentence_ids: list[str]) -> dict:
    """Only ids from this report are valid."""
    item = {
        "allegation_id": {"enum": [*sentence_ids, None]},
        "sentence_ids": {"type": "array", "minItems": 1, "items": {"enum": sentence_ids}},
        "plain_text": {"type": "string", "minLength": 1},
        "topic": {"enum": TOPICS},
        "harm_level": {"enum": HARM_LEVELS},
    }
    return _object(
        {
            "items": {"type": "array", "minItems": 1, "items": _object(item)},
            "bottom_line": {"type": "string", "minLength": 1},
        }
    )


def due(db: sqlite3.Connection) -> list[int]:
    """Ids of the current version of each report with no summary yet. Failures go last, oldest try first."""
    rows = db.execute(
        "SELECT d.id FROM source_documents d LEFT JOIN summaries s"
        " ON s.document_id = d.id AND s.text_sha256 = d.text_sha256 AND s.prompt_version = ?"
        f" WHERE (s.id IS NULL OR {TRIES} < ?) AND json_array_length(d.sentences) > 0"
        " AND NOT EXISTS (SELECT 1 FROM source_documents newer"
        "  WHERE newer.kind = d.kind AND newer.source_key = d.source_key"
        "  AND (newer.fetched_at, newer.id) > (d.fetched_at, d.id))"
        " ORDER BY s.created_at, d.report_date DESC, d.id DESC",
        (PROMPT_VERSION, MAX_TRIES),
    )
    return [row["id"] for row in rows]


def save(
    db: sqlite3.Connection, document: sqlite3.Row, model: str, answer: dict | None, tries: int = 0
) -> None:
    """`answer` is None when the model gave no usable one. That adds `tries` to the report's count."""
    failure = [{"name": "model_answer", "passed": False, "tries": tries}]
    with db:
        summary = db.execute(
            "INSERT INTO summaries AS s"
            " (document_id, text_sha256, prompt_version, model, bottom_line, status, checks, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT (document_id, text_sha256, prompt_version) DO UPDATE SET"
            " model = excluded.model, bottom_line = excluded.bottom_line, status = excluded.status,"
            # Stays NULL for an answer.
            f" checks = json_set(excluded.checks, '$[0].tries', {TRIES} + excluded.checks ->> '$[0].tries'),"
            f" created_at = excluded.created_at WHERE {TRIES} IS NOT NULL RETURNING id",
            (
                document["id"],
                document["text_sha256"],
                PROMPT_VERSION,
                model,
                answer["bottom_line"] if answer else None,
                "pending" if answer else "failed",
                None if answer else json.dumps(failure),
                datetime.now(UTC).isoformat(timespec="seconds"),
            ),
        ).fetchone()
        if not answer or not summary:  # no row: an overlapping run has just saved this summary
            return
        sentences = {sentence["id"]: sentence["text"] for sentence in json.loads(document["sentences"])}
        for ordinal, item in enumerate(answer["items"], 1):
            allegation = sentences.get(item["allegation_id"])
            item_id = db.execute(
                "INSERT INTO summary_items (summary_id, ordinal, allegation, plain_text, topic, harm_level)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                (summary["id"], ordinal, allegation, item["plain_text"], item["topic"], item["harm_level"]),
            ).lastrowid
            db.executemany(
                "INSERT INTO summary_quotes (summary_item_id, sentence_id, quote_text) VALUES (?, ?, ?)",
                [(item_id, key, sentences[key]) for key in dict.fromkeys(item["sentence_ids"])],
            )
        # Older prompts' summaries of this same text. One that passed stays published: only the
        # verification job retires it, once this one passes.
        db.execute(
            "UPDATE summaries SET status = 'superseded'"
            " WHERE document_id = ? AND id <> ? AND status <> 'passed'",
            (document["id"], summary["id"]),
        )


def run(ctx: JobContext, ollama: Ollama | None = None) -> JobResult:
    """`ollama` is for tests."""
    parser = argparse.ArgumentParser(prog="summarize")
    parser.add_argument("--limit", type=int, help="stop after this many reports")
    limit = parser.parse_args(ctx.args).limit
    ollama = ollama or Ollama()
    prompt = PROMPT.read_text()
    db = workdb.connect()
    try:
        waiting = due(db)
        done = failed = in_a_row = 0
        ok, ending = True, ""
        for document_id in waiting[:limit]:
            document = db.execute("SELECT * FROM source_documents WHERE id = ?", (document_id,)).fetchone()
            sentences = json.loads(document["sentences"])
            report = "\n".join(f"[{sentence['id']}] {sentence['text']}" for sentence in sentences)
            messages = [{"role": "system", "content": prompt}, {"role": "user", "content": report}]
            try:
                answer = ollama.chat(messages, answer_schema([sentence["id"] for sentence in sentences]))
            except LLMUnavailable as error:
                ok, ending = False, f" Stopped: {error}."
                break
            except LLMFailed as error:
                # The client reports a read timeout as LLMFailed, but the server may just be hung.
                timed_out = isinstance(error.__context__, requests.ReadTimeout)
                save(db, document, ollama.model, None, tries=0 if timed_out else 1)
                failed, in_a_row = failed + 1, in_a_row + 1
                if in_a_row == MAX_FAILED_IN_A_ROW:
                    ok, ending = False, f" Stopped after {in_a_row} failures in a row: {error}."
                    break
                continue
            save(db, document, ollama.model, answer)
            done, in_a_row = done + 1, 0
        left = len(waiting) - done - failed
        return JobResult(ok, f"Summaries: {done} written, {failed} failed, {left} left.{ending}")
    finally:
        db.close()
