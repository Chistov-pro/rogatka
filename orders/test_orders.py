import base64
import io
import json
import os
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent / "function"))
from index import SITE_ORIGIN, handler
from diagnostics import StorageFailure
from notify import notify
from check_notification_config import CHANNELS, channel_status


class Intake(unittest.TestCase):
    def setUp(self):
        self.payload = {"name": "Тест Клиент", "phone": "8 (000) 000-00-01",
                        "product": "side:plastik", "quantity": 2, "consent": True,
                        "consent_version": "quote-v1", "website": ""}
        self.insert = Mock(return_value="created")
        self.notice = Mock()
        self.addCleanup(patch.stopall)
        patch.dict(os.environ, {"ORDERS_MODE": "intake"}).start()
        patch.dict(sys.modules, {"store": types.SimpleNamespace(insert=self.insert),
                                 "notify": types.SimpleNamespace(notify=self.notice)}).start()

    def invoke(self, **overrides):
        return handler({"httpMethod": "POST", "headers": {"Content-Type": "application/json"},
                        "body": json.dumps(self.payload), **overrides}, None)

    def test_create_normalizes_and_notifies_without_arguments(self):
        result = self.invoke()
        self.assertEqual(result["statusCode"], 202)
        self.assertEqual(self.insert.call_args.args[0]["phone"], "+70000000001")
        self.notice.assert_called_once_with()
        self.assertNotIn("70000000001", result["body"])
        self.assertEqual(result["headers"]["Cache-Control"], "no-store")

    def test_base64_event(self):
        encoded = base64.b64encode(json.dumps(self.payload).encode()).decode()
        self.assertEqual(self.invoke(body=encoded, isBase64Encoded=True)["statusCode"], 202)

    def test_invalid_input_never_reaches_store(self):
        for fields in [{"consent": "true"}, {"consent_version": "old"}, {"phone": "bad"},
                       {"quantity": True}, {"quantity": 101}, {"name": "Test <script>"},
                       {"product": []}, {"extra": "tracking"}]:
            with self.subTest(fields=fields), patch.dict(self.payload, fields):
                self.assertEqual(self.invoke()["statusCode"], 400)
        self.assertEqual(self.invoke(body='{"name":"a","name":"b"}')["statusCode"], 400)
        self.assertEqual(self.invoke(body=" " * 4097)["statusCode"], 400)
        self.insert.assert_not_called()
        self.notice.assert_not_called()

    def test_honeypot_duplicate_and_rate_limit(self):
        with patch.dict(self.payload, {"website": "bot"}):
            self.assertEqual(self.invoke()["statusCode"], 202)
        self.insert.assert_not_called()
        self.insert.return_value = "duplicate"
        self.assertEqual(self.invoke()["statusCode"], 202)
        self.insert.return_value = "limited"
        self.assertEqual(self.invoke()["statusCode"], 429)
        self.notice.assert_not_called()

    def test_database_failure_does_not_expose_details(self):
        self.insert.side_effect = RuntimeError("private diagnostic")
        stdout = io.StringIO()
        with patch("sys.stdout", stdout):
            result = self.invoke()
        self.assertEqual(result["statusCode"], 503)
        self.assertNotIn("private", result["body"])
        self.assertNotIn("private", stdout.getvalue())
        self.assertEqual(json.loads(stdout.getvalue())["incident"], result["headers"]["X-Order-Incident"])

    def test_storage_stage_is_logged_but_notification_failure_after_commit_is_accepted(self):
        stdout = io.StringIO()
        with patch("sys.stdout", stdout):
            self.insert.side_effect = StorageFailure("config", "missing_guard_secret")
            self.assertEqual(self.invoke()["statusCode"], 503)
            self.insert.side_effect = None
            self.notice.side_effect = RuntimeError("secret notification error")
            self.assertEqual(self.invoke()["statusCode"], 202)
        rows = [json.loads(line) for line in stdout.getvalue().splitlines()]
        self.assertEqual([(row["stage"], row["code"]) for row in rows],
                         [("config", "missing_guard_secret"), ("notification", "unexpected_failure")])
        self.assertNotIn("secret notification error", stdout.getvalue())

    def test_intake_has_no_owner_routes(self):
        self.assertEqual(self.invoke(httpMethod="GET")["statusCode"], 404)
        self.assertEqual(self.invoke(httpMethod="DELETE")["statusCode"], 404)

    def test_duplicate_gateway_request_does_not_send_second_notification(self):
        headers = {"Content-Type": "application/json", "Origin": SITE_ORIGIN}
        context = {"identity": {"sourceIp": "192.0.2.15"}}
        self.insert.side_effect = ("created", "duplicate")
        with patch.dict(os.environ, {"ORDERS_MODE": "gateway"}):
            for _ in range(2):
                response = self.invoke(headers=headers, requestContext=context)
                self.assertEqual(response["statusCode"], 202)
        self.notice.assert_called_once_with()

    def test_gateway_cors_and_spam_key_come_from_gateway_context(self):
        headers = {"Content-Type": "application/json", "Origin": SITE_ORIGIN,
                   "X-Forwarded-For": "198.51.100.77"}
        context = {"identity": {"sourceIp": "::ffff:192.0.2.15"}}
        with patch.dict(os.environ, {"ORDERS_MODE": "gateway"}):
            probe = self.invoke(httpMethod="OPTIONS", headers={
                "Origin": SITE_ORIGIN, "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type"})
            self.assertEqual(probe["statusCode"], 204)
            self.assertEqual(probe["headers"]["Access-Control-Allow-Origin"], SITE_ORIGIN)
            self.assertNotIn("Access-Control-Allow-Credentials", probe["headers"])
            self.assertNotIn("Access-Control-Allow-Origin", self.invoke(httpMethod="OPTIONS", headers={
                "Origin": SITE_ORIGIN, "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type, authorization"})["headers"])
            for value in ["null", "https://example.invalid", SITE_ORIGIN + ".invalid", SITE_ORIGIN + "/"]:
                response = self.invoke(headers={**headers, "Origin": value})
                self.assertEqual(response["statusCode"], 403)
                self.assertNotIn("Access-Control-Allow-Origin", response["headers"])
            self.assertEqual(self.invoke(headers=headers)["statusCode"], 400)
            malformed = self.invoke(headers=headers, requestContext=context, body='["bad"]')
            self.assertEqual(malformed["statusCode"], 400)
            self.assertEqual(malformed["headers"]["Access-Control-Allow-Origin"], SITE_ORIGIN)
            self.insert.assert_not_called()
            response = self.invoke(headers=headers, requestContext=context)
            self.assertEqual(response["statusCode"], 202)
            self.assertEqual(response["headers"]["Access-Control-Allow-Origin"], SITE_ORIGIN)
            self.assertEqual(self.insert.call_args.kwargs, {"source_ip": "192.0.2.15"})

    def test_malformed_gateway_envelopes_never_write(self):
        for event in [None, [], {"httpMethod": []}, {"httpMethod": "POST", "headers": ["malformed"]},
                      {"httpMethod": "POST", "headers": {"Origin": SITE_ORIGIN, "origin": SITE_ORIGIN}}]:
            with self.subTest(event=event), patch.dict(os.environ, {"ORDERS_MODE": "gateway"}):
                self.assertEqual(handler(event, None)["statusCode"], 400)
        self.assertEqual(self.invoke(isBase64Encoded="false")["statusCode"], 400)
        self.assertEqual(self.invoke(body="%%%%", isBase64Encoded=True)["statusCode"], 400)
        self.assertEqual(self.invoke(body=json.dumps({**self.payload, "quantity": float("nan")}))["statusCode"], 400)
        self.insert.assert_not_called()


class Owner(unittest.TestCase):
    def test_escape_and_separated_routes(self):
        row = dict(id="fixture", created_at="fixture", name="<script>",
                   phone="fixture", product="side:plastik", quantity=2)
        remove = Mock()
        store = types.SimpleNamespace(listing=lambda: [row], remove=remove)
        with patch.dict(os.environ, {"ORDERS_MODE": "owner"}), patch.dict(sys.modules, {"store": store}):
            response = handler({"httpMethod": "GET"}, None)
            self.assertIn("&lt;script&gt;", response["body"])
            self.assertEqual(handler({"httpMethod": "POST"}, None)["statusCode"], 404)
            self.assertEqual(handler({"httpMethod": "DELETE", "queryStringParameters": {
                "id": "not-an-id"}}, None)["statusCode"], 400)
            remove.assert_not_called()

    def test_notifications_disabled_without_configuration(self):
        with (patch.dict(os.environ, {}, clear=True),
              patch("notify.smtplib.SMTP_SSL") as smtp,
              patch("notify.urllib.request.build_opener") as telegram):
            notify()
            smtp.assert_not_called()
            telegram.assert_not_called()

    def test_notifications_contain_fixed_text_only(self):
        config = {"ORDER_TELEGRAM_TOKEN": "fixture", "ORDER_TELEGRAM_CHAT": "fixture-chat",
                  "ORDER_SMTP_HOST": "smtp.example.invalid", "ORDER_SMTP_USER": "owner@example.invalid",
                  "ORDER_MAIL_TO": "backup@example.invalid", "ORDER_SMTP_PASSWORD": "fixture"}
        with (patch.dict(os.environ, config, clear=True), patch("notify.smtplib.SMTP_SSL") as smtp,
              patch("notify.urllib.request.build_opener") as opener):
            notify()
            request = opener.return_value.open.call_args.args[0]
            body = json.loads(request.data)
            self.assertEqual(set(body), {"chat_id", "text"})
            message = smtp.return_value.__enter__.return_value.send_message.call_args.args[0]
            self.assertEqual(message.get_content().strip(), body["text"])
            self.assertNotIn("fixture", body["text"])

    def test_gateway_spec_exposes_only_intake_on_the_dedicated_tag(self):
        spec = json.loads((Path(__file__).parent / "gateway.json").read_text(encoding="utf-8"))
        self.assertEqual(set(spec["paths"]), {"/orders"})
        self.assertEqual(set(spec["paths"]["/orders"]), {"options", "post"})
        for operation in spec["paths"]["/orders"].values():
            self.assertEqual(operation["x-yc-apigateway-integration"], {
                "type": "cloud_functions", "payload_format_version": "1.0", "tag": "gateway",
                "function_id": "d4ea4tm2nkpg94iv80ep", "service_account_id": "aje5m07npjm2s57ifq3l"
            })


class NotificationConfiguration(unittest.TestCase):
    def test_metadata_status_requires_pinned_secret_reference(self):
        token, chat = CHANNELS["telegram"]
        ref = {"environment_variable": token, "id": "test", "version_id": "test", "key": "test"}
        version = {"environment": {chat: "test"}, "secrets": [ref]}
        self.assertEqual(channel_status(version, (token, chat)), "configured")
        self.assertEqual(channel_status({}, (token, chat)), "disabled")
        self.assertEqual(channel_status({"secrets": [ref]}, (token, chat)), "incomplete")
        for invalid in (
            {**version, "environment": {token: "test", chat: "test"}},
            {**version, "secrets": [ref, ref]},
            {**version, "secrets": [{**ref, "version_id": ""}]},
        ):
            self.assertEqual(channel_status(invalid, (token, chat)), "review_secret_binding")
