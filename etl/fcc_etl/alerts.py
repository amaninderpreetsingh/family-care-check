"""Tells the owner something needs them: a macOS notification and an email through Resend."""

import subprocess

import requests

from fcc_etl import config

FROM = "Family Care Check <no-reply@mail.familycarecheck.com>"

# The text is passed as arguments, so nothing in it can run as AppleScript.
_SCRIPT = ("on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run")


def send(title: str, text: str) -> list[str]:
    """Tries both, even if one fails. Returns what went wrong."""
    problems = []
    for channel in (_notify, _email):
        try:
            channel(title, text)
        except Exception as error:  # one broken channel must not stop the other
            problems.append(f"Alert not sent: {error}")
    return problems


def _notify(title: str, text: str) -> None:
    script = [part for line in _SCRIPT for part in ("-e", line)]
    subprocess.run(["/usr/bin/osascript", *script, title, text], check=True, capture_output=True, timeout=30)


def _email(title: str, text: str) -> None:
    key, to = config.require("RESEND_API_KEY"), config.require("FCC_ALERT_EMAIL")
    response = requests.post(
        "https://api.resend.com/emails",
        json={"from": FROM, "to": [to], "subject": title, "text": text},
        headers={"Authorization": f"Bearer {key}"},
        timeout=30,
    )
    # The status only: Resend's error text can quote the address.
    if not response.ok:
        raise RuntimeError(f"Resend: HTTP {response.status_code}")
