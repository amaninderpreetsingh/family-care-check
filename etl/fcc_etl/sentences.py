"""Numbered sentences for `source_documents.sentences`. Summaries cite them by id, and quotes are copied
from them, so each one is an exact piece of the text.

    number_sentences("First one. Second one.\\nThird")  # [{"id": "s1", "text": "First one."}, ...]

Give it one paragraph, heading or list item per line: a sentence never runs over a line break.
"""

import re

# A full stop after one of these doesn't end the sentence, nor does one after an initial ("J. Smith").
ABBREVIATION = re.compile(
    r"(?:^|[\s(\"'“‘/])(?:[A-Z]|Dr|Mr|Mrs|Ms|St|Jr|Sr|No|Nos|Sec|Inc|vs|etc|approx|e\.g|i\.e|[ap]\.m|U\.S)\.$",
    re.IGNORECASE,
)
BREAK = re.compile(r"(?<=[.?!])[\"'”’)]*(\s+)(?=[\"'“‘(\[]*[A-Z0-9•])")


def number_sentences(text: str) -> list[dict[str, str]]:
    found = [sentence for line in text.splitlines() for sentence in _split(line.strip()) if sentence]
    return [{"id": f"s{number}", "text": sentence} for number, sentence in enumerate(found, 1)]


def _split(line: str) -> list[str]:
    sentences, start = [], 0
    for match in BREAK.finditer(line):
        if not ABBREVIATION.search(line[start : match.start(1)]):
            sentences.append(line[start : match.start(1)])
            start = match.end()
    return [*sentences, line[start:]]
