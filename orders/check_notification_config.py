"""Read the deployed gateway configuration with the existing yc session.

Output only configuration statuses. Never resolve or print secret values.
"""
import argparse
import json
import subprocess
import sys

FUNCTION_ID = "d4ea4tm2nkpg94iv80ep"
CURRENT_VERSION = "d4eoe8a0d68dhaif1gta"
CHANNELS = {
    "telegram": ("ORDER_TELEGRAM_TOKEN", "ORDER_TELEGRAM_CHAT"),
    "email": ("ORDER_SMTP_PASSWORD", "ORDER_SMTP_HOST", "ORDER_SMTP_USER", "ORDER_MAIL_TO"),
}


def channel_status(version, variables):
    environment = version.get("environment") or {}
    refs = [
        ref for ref in (version.get("secrets") or [])
        if ref.get("environment_variable") in variables
    ]
    first = variables[0]
    if first in environment or any(
        not all(ref.get(field) for field in ("id", "version_id", "key")) for ref in refs
    ):
        return "review_secret_binding"
    bound = [ref["environment_variable"] for ref in refs]
    if len(set(bound)) != len(bound) or any(key in environment for key in bound):
        return "review_secret_binding"
    if all(key in bound or environment.get(key) for key in variables):
        return "configured"
    return "incomplete" if bound or any(environment.get(key) for key in variables) else "disabled"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", default=CURRENT_VERSION)
    args = parser.parse_args()
    try:
        version = json.loads(subprocess.check_output(
            ["yc", "serverless", "function", "version", "get", "--id", args.version, "--format", "json"],
            stderr=subprocess.DEVNULL, timeout=30,
        ))
        if version.get("function_id") != FUNCTION_ID or "gateway" not in (version.get("tags") or []):
            print("Gateway version could not be verified.", file=sys.stderr)
            return 2
        statuses = {channel: channel_status(version, variables) for channel, variables in CHANNELS.items()}
    except (OSError, ValueError, AttributeError, TypeError, subprocess.SubprocessError):
        print("Could not read the gateway version with yc. Check the installed CLI, profile and IAM.", file=sys.stderr)
        return 2
    print(json.dumps(statuses))
    return 0 if all(value == "configured" for value in statuses.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
