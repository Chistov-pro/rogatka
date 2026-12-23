import base64
import html
import ipaddress
import json
import os
import re
import unicodedata
from uuid import UUID

from diagnostics import StorageFailure, report

PRODUCTS = {"side:plastik", "side:fanera", "vertical:plastik", "vertical:fanera"}
CONSENT = "quote-v1"
SITE_ORIGIN = "https://xn--80addhrlzphp.xn--p1ai"


def reply(status, body, content_type="application/json; charset=utf-8"):
    return {"statusCode": status, "headers": {
        "Content-Type": content_type, "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    }, "body": json.dumps(body, ensure_ascii=False) if isinstance(body, dict) else body}


def request_headers(event):
    source = event.get("headers")
    if source is None:
        return {}
    if type(source) is not dict:
        raise ValueError
    result = {}
    for key, value in source.items():
        if not isinstance(key, str) or not isinstance(value, str) or key.lower() in result:
            raise ValueError
        result[key.lower()] = value
    return result


def parse(event):
    headers = request_headers(event)
    if str(headers.get("content-type", "")).split(";")[0].strip().lower() != "application/json":
        raise ValueError
    body = event.get("body")
    if not isinstance(body, str) or len(body) > 4096:
        raise ValueError
    encoded = event.get("isBase64Encoded", False)
    if type(encoded) is not bool:
        raise ValueError
    if encoded:
        body = base64.b64decode(body, validate=True).decode("utf-8")
    if len(body.encode()) > 2048:
        raise ValueError

    def unique_pairs(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError
        return result

    def reject_constant(_):
        raise ValueError

    payload = json.loads(body, object_pairs_hook=unique_pairs, parse_constant=reject_constant)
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
    if type(event) is not dict:
        return reply(400, {"error": "invalid_request"})
    method = event.get("httpMethod")
    if not isinstance(method, str):
        return reply(400, {"error": "invalid_request"})
    source_ip = None
    if mode == "gateway":
        try:
            headers = request_headers(event)
        except ValueError:
            return reply(400, {"error": "invalid_request"})
        if headers.get("origin") != SITE_ORIGIN:
            return reply(403, {"error": "origin_denied"})
        if method == "OPTIONS":
            requested = {name.strip().lower() for name in
                         headers.get("access-control-request-headers", "").split(",")}
            if headers.get("access-control-request-method") != "POST" or requested != {"content-type"}:
                return reply(403, {"error": "preflight_denied"})
            result = with_cors(reply(204, ""))
            result["headers"].update({"Access-Control-Allow-Methods": "POST, OPTIONS",
                                      "Access-Control-Allow-Headers": "Content-Type",
                                      "Access-Control-Max-Age": "300"})
            return result
        if method != "POST":
            return reply(404, {"error": "not_found"})
        try:
            raw_ip = event["requestContext"]["identity"]["sourceIp"]
            if not isinstance(raw_ip, str) or "%" in raw_ip:
                raise ValueError
            address = ipaddress.ip_address(raw_ip)
            source_ip = str(getattr(address, "ipv4_mapped", None) or address)
        except (ValueError, KeyError, TypeError):
            return with_cors(reply(400, {"error": "invalid_request"}))
    if mode in {"intake", "gateway"} and method == "POST":
        result = intake(event, source_ip)
        return with_cors(result) if mode == "gateway" else result
    if mode == "owner" and method in {"GET", "DELETE"}:
        return owner(event, method)
    return reply(404, {"error": "not_found"})


def with_cors(result):
    result["headers"].update({"Access-Control-Allow-Origin": SITE_ORIGIN,
                              "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"})
    return result


def intake(event, source_ip):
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
        result = insert(order, source_ip=source_ip) if source_ip else insert(order)
    except StorageFailure as error:
        return unavailable(error.stage, error.code)
    except Exception:
        return unavailable("intake", "unexpected_failure")
    if result == "limited":
        return reply(429, {"error": "try_later"})
    if result == "created":
        try:
            from notify import notify
            notify()
        except Exception:
            report("notification", "unexpected_failure")
    return reply(202, {"accepted": True})


def unavailable(stage, code):
    result = reply(503, {"error": "unavailable"})
    result["headers"]["X-Order-Incident"] = report(stage, code)
    return result


def owner(event, method):
    try:
        from store import listing, remove
        if method == "GET":
            return reply(200, dashboard(listing()), "text/html; charset=utf-8")
        params = event.get("queryStringParameters")
        if not isinstance(params, dict):
            return reply(400, {"error": "invalid_id"})
        try:
            order_id = str(UUID(params.get("id")))
        except (ValueError, TypeError, AttributeError):
            return reply(400, {"error": "invalid_id"})
        remove(order_id)
        return reply(204, "")
    except Exception:
        return reply(503, {"error": "unavailable"})
