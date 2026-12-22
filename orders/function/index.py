import base64
import html
import json
import os
import re
import unicodedata
from uuid import UUID

PRODUCTS = {"side:plastik", "side:fanera", "vertical:plastik", "vertical:fanera"}
CONSENT = "quote-v1"


def reply(status, body, content_type="application/json; charset=utf-8"):
    return {"statusCode": status, "headers": {
        "Content-Type": content_type, "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    }, "body": json.dumps(body, ensure_ascii=False) if isinstance(body, dict) else body}


def parse(event):
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    if str(headers.get("content-type", "")).split(";")[0].strip().lower() != "application/json":
        raise ValueError
    body = event.get("body")
    if not isinstance(body, str) or len(body) > 4096:
        raise ValueError
    if event.get("isBase64Encoded"):
        body = base64.b64decode(body, validate=True).decode("utf-8")
    if len(body.encode()) > 2048:
        raise ValueError

    def unique_pairs(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError
        return result

    payload = json.loads(body, object_pairs_hook=unique_pairs)
    if not isinstance(payload, dict) or set(payload) != {
        "name", "phone", "product", "quantity", "consent", "consent_version", "website"
    }:
        raise ValueError
    return payload


def validate(payload):
    if payload["consent"] is not True or payload["consent_version"] != CONSENT:
        raise ValueError
    name = payload["name"]
    phone = payload["phone"]
    if not isinstance(name, str) or not isinstance(phone, str) or len(phone) > 32:
        raise ValueError
    name = unicodedata.normalize("NFC", name.strip())
    if not 2 <= len(name) <= 80 or not any(c.isalpha() for c in name) or not all(
        c.isalpha() or c in " -'’" for c in name
    ):
        raise ValueError
    if not re.fullmatch(r"[+0-9 ()-]+", phone):
        raise ValueError
    number = re.sub(r"[ ()-]", "", phone)
    if re.fullmatch(r"[78][0-9]{10}", number):
        number = "+7" + number[1:]
    if not re.fullmatch(r"\+[1-9][0-9]{7,14}", number):
        raise ValueError
    product = payload["product"]
    quantity = payload["quantity"]
    if not isinstance(product, str) or product not in PRODUCTS or type(quantity) is not int or not 1 <= quantity <= 100:
        raise ValueError
    return {"name": name, "phone": number, "product": product, "quantity": quantity, "consent_version": CONSENT}


def dashboard(order_rows):
    cells = "".join("<tr>" + "".join("<td>" + html.escape(str(row[field])) + "</td>"
                                  for field in ("id", "created_at", "name", "phone", "product", "quantity"))
                    + "</tr>" for row in order_rows)
    return ("<!doctype html><html lang='ru'><meta charset='utf-8'><title>Заявки мастерской</title>"
            "<h1>Заявки мастерской</h1><p>До 100 последних действующих заявок.</p><table>"
            "<thead><tr><th>ID</th><th>Дата UTC</th><th>Имя</th><th>Телефон</th>"
            "<th>Товар</th><th>Количество</th></tr></thead><tbody>" + cells + "</tbody></table></html>")


def handler(event, context):
    # IAM invocation at the Cloud Functions boundary is mandatory in both modes.
    # The gateway may route to intake only. Never publish the owner deployment.
    mode = os.environ.get("ORDERS_MODE", "")
    method = event.get("httpMethod")
    if mode == "intake" and method == "POST":
        try:
            payload = parse(event)
            if not isinstance(payload["website"], str):
                raise ValueError
            if payload["website"]:
                return reply(202, {"accepted": True})
            order = validate(payload)
        except (ValueError, RecursionError):
            return reply(400, {"error": "invalid_request"})
        try:
            from store import insert
            result = insert(order)
            if result == "limited":
                return reply(429, {"error": "try_later"})
            if result == "created":
                from notify import notify
                notify()
            return reply(202, {"accepted": True})
        except Exception:
            # Do not log request data, driver exceptions or credentials.
            return reply(503, {"error": "unavailable"})
    if mode == "owner" and method in {"GET", "DELETE"}:
        try:
            from store import listing, remove
            if method == "GET":
                return reply(200, dashboard(listing()), "text/html; charset=utf-8")
            value = (event.get("queryStringParameters") or {}).get("id", "")
            try:
                order_id = str(UUID(value))
            except (ValueError, TypeError, AttributeError):
                return reply(400, {"error": "invalid_id"})
            remove(order_id)
            return reply(204, "")
        except Exception:
            return reply(503, {"error": "unavailable"})
    return reply(404, {"error": "not_found"})
