"""The local model, for batch jobs. Free, and nothing leaves this Mac.

    answer = Ollama().chat([{"role": "user", "content": prompt}], schema)  # matches the schema

For a photo, add `"images": [base64_text]` to the message.
MLX models need an Ollama build with xgrammar, which Homebrew's 0.40.3 lacks (HTTP 501).
"""

import json
from typing import Any

import requests
from jsonschema import Draft202012Validator

from fcc_etl import config

DEFAULT_MODEL = "qwen3.6:35b-a3b"
CONTEXT_TOKENS = 32_768
MAX_ANSWER_TOKENS = 8_192
CONNECT_TIMEOUT, READ_TIMEOUT = 15, 600


class LLMError(Exception):
    """Messages never hold the prompt or the answer, so they are safe to log."""


class LLMFailed(LLMError):
    """No usable answer for this input. Skip it and go on."""


class LLMUnavailable(LLMError):
    """Ollama or the model isn't working. Stop the job."""


class Ollama:
    def __init__(self) -> None:
        self.url = config.get("OLLAMA_URL", "http://127.0.0.1:11434")
        self.model = config.get("OLLAMA_MODEL", DEFAULT_MODEL)
        self.session = requests.Session()
        self.session.trust_env = False  # no proxy between us and localhost

    def chat(self, messages: list[dict[str, Any]], schema: dict[str, Any]) -> Any:
        """The answer, parsed and checked against `schema`. Tries twice, then raises an LLMError."""
        Draft202012Validator.check_schema(schema)
        validator = Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)
        conversation = messages
        failure: LLMError
        for _ in range(2):
            try:
                content = self._send(conversation, schema)
            except LLMError as error:
                failure = error
                continue
            try:
                answer = json.loads(content)
            except ValueError as error:
                failure, problem = LLMFailed("The answer is not JSON"), str(error)
            else:
                invalid = next(validator.iter_errors(answer), None)
                if invalid is None:
                    return answer
                failure = LLMFailed(f"The answer breaks the schema's {invalid.validator!r} rule")
                problem = f"{invalid.json_path}: {invalid.message[:500]}"
            # At temperature 0 the same prompt gives the same answer, so say what was wrong.
            correction = f"That answer is not valid. {problem}\nReply with only JSON that matches the schema."
            conversation = [
                *messages,
                {"role": "assistant", "content": content},
                {"role": "user", "content": correction},
            ]
        raise failure

    def _send(self, messages: list[dict[str, Any]], schema: dict[str, Any]) -> str:
        body = {
            "model": self.model,
            "messages": messages,
            "format": schema,
            "stream": False,
            "think": False,
            # Fail on a document that doesn't fit, instead of quietly dropping part of it.
            "truncate": False,
            "shift": False,
            "options": {"temperature": 0, "num_ctx": CONTEXT_TOKENS, "num_predict": MAX_ANSWER_TOKENS},
        }
        try:
            response = self.session.post(
                f"{self.url}/api/chat", json=body, timeout=(CONNECT_TIMEOUT, READ_TIMEOUT)
            )
            if response.status_code == 400:
                raise LLMFailed("Ollama rejected the request (HTTP 400). The input may be too long")
            if response.status_code != 200:
                raise LLMUnavailable(f"HTTP {response.status_code} from Ollama for model {self.model}")
            reply = response.json()
        except requests.ReadTimeout:
            raise LLMFailed(f"No answer within {READ_TIMEOUT} seconds") from None
        except requests.RequestException as error:
            raise LLMUnavailable(f"{type(error).__name__} from Ollama") from None
        if reply.get("done_reason") != "stop":
            raise LLMFailed(f"The answer was cut off ({reply.get('done_reason')})")
        return reply["message"]["content"]
