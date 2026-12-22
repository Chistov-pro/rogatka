import os
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent / "function"))
try:
    import ydb
    import ydb.convert
    import store
except ModuleNotFoundError:
    ydb = None


@unittest.skipIf(ydb is None, "Install the pinned YDB SDK for serialization tests")
class Storage(unittest.TestCase):
    def test_driver_serializes_write_and_duplicate_skips_commit(self):
        tx = MagicMock()
        session = MagicMock()
        session.transaction.return_value.__enter__.return_value = tx
        pool = MagicMock()
        pool.retry_operation_sync.side_effect = lambda operation: operation(session)
        guards = []

        def execute(query, parameters, commit_tx=False):
            ydb.convert.query_parameters_to_pb(parameters)
            if not commit_tx:
                return [types.SimpleNamespace(rows=guards)]
            self.assertIn("INSERT INTO orders", query)
            self.assertIn("UPSERT INTO order_guards", query)
            guards.append(types.SimpleNamespace(guard_key=parameters["$d"], used=1,
                                                expires_at=parameters["$d_expiry"].value))
            return []

        tx.execute.side_effect = execute
        order = {"name": "Тест Клиент", "phone": "+70000000001", "product": "side:plastik",
                 "quantity": 2, "consent_version": "quote-v1"}
        with patch.object(store, "pool", return_value=pool), patch.dict(
            os.environ, {"ORDER_GUARD_SECRET": "synthetic-only-for-the-test-suite"}
        ):
            self.assertEqual(store.insert(order), "created")
            self.assertEqual(store.insert(order), "duplicate")
        self.assertEqual(tx.execute.call_count, 3)
        self.assertEqual(sum(call.kwargs.get("commit_tx", False) for call in tx.execute.call_args_list), 1)

    def test_reads_native_and_microsecond_timestamps(self):
        from datetime import datetime, timezone
        epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
        self.assertEqual(store.as_utc(0), epoch)
        self.assertEqual(store.as_utc(epoch.replace(tzinfo=None)), epoch)

    def test_gateway_rate_limit_uses_expiring_hmac_not_raw_ip(self):
        tx = MagicMock()
        session = MagicMock()
        session.transaction.return_value.__enter__.return_value = tx
        pool = MagicMock()
        pool.retry_operation_sync.side_effect = lambda operation: operation(session)
        order = {"name": "Тест Клиент", "phone": "+70000000001", "product": "side:plastik",
                 "quantity": 2, "consent_version": "quote-v1"}
        ip = "192.0.2.15"

        def execute(query, parameters, commit_tx=False):
            self.assertFalse(commit_tx)
            keys = parameters["$keys"].value
            self.assertEqual(len(keys), 4)
            self.assertNotIn(ip, repr(keys))
            slot = next(key for key in keys if key.startswith("i:"))
            return [types.SimpleNamespace(rows=[types.SimpleNamespace(
                guard_key=slot, used=6, expires_at=32503680000000000)])]

        tx.execute.side_effect = execute
        with patch.object(store, "pool", return_value=pool), patch.dict(
            os.environ, {"ORDER_GUARD_SECRET": "synthetic-only-for-the-test-suite"}
        ):
            self.assertEqual(store.insert(order, source_ip=ip), "limited")
        self.assertEqual(tx.execute.call_count, 1)

    def test_gateway_writes_four_guards_in_a_single_values_upsert(self):
        tx = MagicMock()
        session = MagicMock()
        session.transaction.return_value.__enter__.return_value = tx
        pool = MagicMock()
        pool.retry_operation_sync.side_effect = lambda operation: operation(session)
        order = {"name": "Тест Клиент", "phone": "+70000000001", "product": "side:plastik",
                 "quantity": 2, "consent_version": "quote-v1"}
        ip = "192.0.2.15"

        def execute(query, parameters, commit_tx=False):
            ydb.convert.query_parameters_to_pb(parameters)
            if not commit_tx:
                self.assertEqual(len(parameters["$keys"].value), 4)
                return []
            self.assertEqual(query.count("UPSERT INTO order_guards"), 1)
            self.assertIn("($ip, $ip_used, $slot_expiry)", query)
            self.assertTrue(parameters["$ip"].startswith("i:"))
            self.assertNotIn(ip, repr(parameters))
            return []

        tx.execute.side_effect = execute
        with patch.object(store, "pool", return_value=pool), patch.dict(
            os.environ, {"ORDER_GUARD_SECRET": "synthetic-only-for-the-test-suite"}
        ):
            self.assertEqual(store.insert(order, source_ip=ip), "created")
            tx.execute.side_effect = [[], ydb.issues.BadRequest("private operation details")]
            with self.assertRaises(store.StorageFailure) as failure:
                store.insert(order, source_ip=ip)
        self.assertEqual(failure.exception.stage, "write_order_and_guards")
        self.assertEqual(failure.exception.code, "bad_query")
        self.assertNotIn("private", str(failure.exception))
