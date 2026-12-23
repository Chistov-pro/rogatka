"""Apply the two repository DDL statements using the operator's current yc account."""
import argparse
import os
import subprocess
from pathlib import Path

import ydb


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", required=True,
                        help="Apply to the database selected by YDB_CONNECTION")
    parser.parse_args()
    connection = os.environ.get("YDB_CONNECTION", "")
    if not connection.startswith("grpcs://"):
        parser.error("Set the verified grpcs:// YDB_CONNECTION for chistov-clients")
    statements = [s.strip() for s in (Path(__file__).parent / "function" / "schema.yql")
                  .read_text(encoding="utf-8").split(";") if s.strip()]
    try:
        token = subprocess.run(["yc", "iam", "create-token"], capture_output=True,
                               check=True, timeout=15, text=True).stdout.strip()
        with ydb.Driver(connection_string=connection,
                        credentials=ydb.AccessTokenCredentials(token)) as driver:
            driver.wait(timeout=10, fail_fast=True)
            with ydb.QuerySessionPool(driver) as pool:
                for statement in statements:
                    pool.retry_operation_sync(lambda session: list(session.execute(statement)))
    except Exception:
        raise SystemExit("Schema application failed. Verify target, operator IAM and YDB status.") from None
    print("Schema statements applied. Verify table definitions and TTL in YDB.")


if __name__ == "__main__":
    main()
