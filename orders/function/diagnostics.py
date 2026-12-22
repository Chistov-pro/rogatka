import json
from uuid import uuid4

STAGES = {"config", "connect", "session", "read_guards", "write_order_and_guards", "intake", "notification"}
CODES = {"missing_ydb_connection", "invalid_ydb_connection", "missing_guard_secret",
         "invalid_guard_secret", "bad_query", "schema_error", "permission_denied",
         "transaction_aborted", "overloaded", "timeout", "unavailable",
         "connection_error", "unexpected_failure"}


class StorageFailure(Exception):
    def __init__(self, stage, code):
        super().__init__(code)
        self.stage = stage
        self.code = code


def report(stage, code):
    incident = uuid4().hex
    print(json.dumps({"event": "orders_intake_failure",
                      "stage": stage if stage in STAGES else "intake",
                      "code": code if code in CODES else "unexpected_failure",
                      "incident": incident}), flush=True)
    return incident
