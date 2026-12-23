"""Store notification credentials in an existing dedicated Lockbox secret."""
import argparse
import getpass
import json
import re
import subprocess
import sys
import time
import urllib.request
import warnings


LOCKBOX = "https://lockbox.api.cloud.yandex.net"
OPERATIONS = "https://operation.api.cloud.yandex.net"
BASELINE = "d4eoe8a0d68dhaif1gta"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def api(opener, token, url, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(
        url, data=data,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with opener.open(request, timeout=15) as result:
        return json.load(result)


def credentials():
    if not sys.stdin.isatty():
        raise ValueError("interactive terminal required")
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        bot = getpass.getpass("Existing Telegram bot token: ").strip()
        chat = getpass.getpass("Chat ID from the existing bot configuration: ").strip()
        sender = getpass.getpass("Mail.ru SMTP mailbox: ").strip()
        recipient = getpass.getpass("Notification recipient (blank = SMTP mailbox): ").strip() or sender
        password = getpass.getpass("Mail.ru application password: ")
    mailbox = r"[^\s<>@,]+@[^\s<>@,]+\.[^\s<>@,]+"
    if (
        not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", bot)
        or not re.fullmatch(r"-?[1-9][0-9]*", chat)
        or not all(re.fullmatch(mailbox, address) for address in (sender, recipient))
        or not password.strip()
    ):
        raise ValueError("invalid input format")
    return {
        "ORDER_TELEGRAM_TOKEN": bot,
        "ORDER_TELEGRAM_CHAT": chat,
        "ORDER_SMTP_HOST": "smtp.mail.ru",
        "ORDER_SMTP_USER": sender,
        "ORDER_SMTP_PASSWORD": password,
        "ORDER_MAIL_TO": recipient,
    }


def save(secret_id, previous_id):
    stage = "active version"
    try:
        version = json.loads(subprocess.check_output(
            ["yc", "serverless", "function", "version", "get", "--id", previous_id, "--format", "json"],
            stderr=subprocess.DEVNULL, timeout=30,
        ))
        if (version.get("function_id") != "d4ea4tm2nkpg94iv80ep"
                or "gateway" not in (version.get("tags") or [])
                or any(ref.get("id") == secret_id for ref in (version.get("secrets") or []))):
            raise ValueError("unexpected gateway configuration")
        stage = "yc authentication"
        token = subprocess.check_output(
            ["yc", "iam", "create-token"], stderr=subprocess.DEVNULL, timeout=30, text=True,
        ).strip()
        if not token:
            raise ValueError("missing IAM token")
        stage = "local input"
        values = credentials()
        stage = "Lockbox addVersion"
        opener = urllib.request.build_opener(NoRedirect())
        operation = api(opener, token, f"{LOCKBOX}/lockbox/v1/secrets/{secret_id}:addVersion", {
            "entries": [{"key": key, "textValue": value} for key, value in values.items()]
        })
        stage = "Lockbox operation"
        for _ in range(25):
            if operation.get("done"):
                break
            operation_id = operation.get("id", "")
            if not re.fullmatch(r"[a-z0-9]+", operation_id):
                raise ValueError("invalid operation ID")
            time.sleep(1)
            operation = api(opener, token, f"{OPERATIONS}/operations/{operation_id}")
        secret_version = (operation.get("response") or {}).get("id", "")
        if not operation.get("done") or operation.get("error") or not re.fullmatch(r"[a-z0-9]+", secret_version):
            raise ValueError("Lockbox version could not be verified")
        print(secret_version)
        return 0
    except Exception:
        print(f"Stopped at {stage}. Inspect IAM or Lockbox version metadata before retrying.", file=sys.stderr)
        return 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dedicated-secret-id", required=True, help="Existing secret reserved for these notifications")
    parser.add_argument("--previous-version", default=BASELINE)
    args = parser.parse_args()
    if not all(re.fullmatch(r"[a-z0-9]+", value) for value in (args.dedicated_secret_id, args.previous_version)):
        parser.error("Expected Yandex Cloud resource IDs")
    return save(args.dedicated_secret_id, args.previous_version)


if __name__ == "__main__":
    sys.exit(main())
