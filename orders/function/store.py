import hashlib
import hmac
import os
import threading
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import ydb
import ydb.iam

_pool = None
_lock = threading.Lock()


def pool():
    global _pool
    with _lock:
        if _pool is None:
            connection = os.environ["YDB_CONNECTION"]
            if not connection.startswith("grpcs://"):
                raise ValueError("TLS is required")
            driver = ydb.Driver(connection_string=connection,
                                credentials=ydb.iam.MetadataUrlCredentials())
            try:
                driver.wait(timeout=5, fail_fast=True)
                _pool = ydb.QuerySessionPool(driver)
            except Exception:
                driver.stop()
                raise
        return _pool


def secret_digest(secret, value):
    return hmac.new(secret.encode(), value.encode(), hashlib.sha256).hexdigest()


def rows(result):
    return [row for result_set in result for row in result_set.rows]


def timestamp(value):
    return ydb.TypedValue(value, ydb.PrimitiveType.Timestamp)


def as_utc(value):
    if isinstance(value, datetime):
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
    return datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=value)


def insert(order, *, source_ip=None):
    secret = os.environ["ORDER_GUARD_SECRET"]
    if len(secret.encode()) < 32:
        raise ValueError("Invalid guard configuration")
    now = datetime.now(timezone.utc)
    minute = now.replace(second=0, microsecond=0)
    identity = order["phone"]
    duplicate = "d:" + secret_digest(secret, ":".join(
        [identity, order["product"], str(order["quantity"])]))
    phone_slot = "p:" + secret_digest(secret, identity + ":" + minute.isoformat())
    global_slot = "g:" + minute.isoformat()
    ip_slot = "i:" + secret_digest(secret, (source_ip or "") + ":" + minute.isoformat())
    keys = [duplicate, phone_slot, global_slot]
    if source_ip:
        keys.append(ip_slot)
    order_id = str(uuid4())

    def transaction(session):
        with session.transaction(ydb.QuerySerializableReadWrite()) as tx:
            found = rows(tx.execute(
                "DECLARE $keys AS List<Utf8>; "
                "SELECT guard_key, used, expires_at FROM order_guards WHERE guard_key IN $keys;",
                {"$keys": ydb.TypedValue(keys,
                                        ydb.ListType(ydb.PrimitiveType.Utf8))}))
            active = {r.guard_key: r.used for r in found
                      if as_utc(r.expires_at) > now}
            if duplicate in active:
                return "duplicate"
            if active.get(phone_slot, 0) >= 3 or active.get(global_slot, 0) >= 40:
                return "limited"
            if source_ip and active.get(ip_slot, 0) >= 6:
                return "limited"
            rows(tx.execute("""
                DECLARE $id AS Utf8;
                DECLARE $name AS Utf8;
                DECLARE $phone AS Utf8;
                DECLARE $product AS Utf8;
                DECLARE $quantity AS Uint32;
                DECLARE $consent AS Utf8;
                DECLARE $now AS Timestamp;
                DECLARE $expiry AS Timestamp;
                DECLARE $d AS Utf8;
                DECLARE $d_expiry AS Timestamp;
                DECLARE $p AS Utf8;
                DECLARE $p_used AS Uint32;
                DECLARE $g AS Utf8;
                DECLARE $g_used AS Uint32;
                DECLARE $ip AS Utf8;
                DECLARE $ip_used AS Uint32;
                DECLARE $track_ip AS Bool;
                DECLARE $slot_expiry AS Timestamp;
                INSERT INTO orders (id, name, phone, product, quantity, consent_version, created_at, expires_at)
                VALUES ($id, $name, $phone, $product, $quantity, $consent, $now, $expiry);
                UPSERT INTO order_guards (guard_key, used, expires_at) VALUES
                ($d, 1, $d_expiry), ($p, $p_used, $slot_expiry), ($g, $g_used, $slot_expiry);
                UPSERT INTO order_guards (guard_key, used, expires_at)
                SELECT $ip AS guard_key, $ip_used AS used, $slot_expiry AS expires_at WHERE $track_ip;
                """, {"$id": order_id, "$name": order["name"], "$phone": identity,
                      "$product": order["product"],
                      "$quantity": ydb.TypedValue(order["quantity"], ydb.PrimitiveType.Uint32),
                      "$consent": order["consent_version"], "$now": timestamp(now),
                      "$expiry": timestamp(now + timedelta(days=90)), "$d": duplicate,
                      "$d_expiry": timestamp(now + timedelta(minutes=10)), "$p": phone_slot,
                      "$p_used": ydb.TypedValue(active.get(phone_slot, 0) + 1, ydb.PrimitiveType.Uint32),
                      "$g": global_slot,
                      "$g_used": ydb.TypedValue(active.get(global_slot, 0) + 1, ydb.PrimitiveType.Uint32),
                      "$ip": ip_slot, "$track_ip": bool(source_ip),
                      "$ip_used": ydb.TypedValue(active.get(ip_slot, 0) + 1, ydb.PrimitiveType.Uint32),
                      "$slot_expiry": timestamp(minute + timedelta(minutes=1))}, commit_tx=True))
            return "created"

    return pool().retry_operation_sync(transaction)


def listing():
    result = pool().retry_operation_sync(lambda session: rows(session.execute(
        "SELECT id, name, phone, product, quantity, created_at FROM orders "
        "WHERE expires_at > CurrentUtcTimestamp() ORDER BY created_at DESC LIMIT 100;")))
    return [{field: row[field] if field != "created_at" else as_utc(row[field]).isoformat()
             for field in ("id", "name", "phone", "product", "quantity", "created_at")}
            for row in result]


def remove(order_id):
    pool().retry_operation_sync(lambda session: rows(session.execute(
        "DECLARE $id AS Utf8; DELETE FROM orders WHERE id = $id;", {"$id": order_id})))
