import json
import os
import smtplib
import ssl
import urllib.request
from email.message import EmailMessage

MESSAGE = "Получена новая заявка. Откройте закрытый кабинет мастерской."


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def notify():
    # No order object, ID, customer data or link is available to this module.
    # Delivery is best effort, after the database commit.
    if os.environ.get("ORDER_TELEGRAM_TOKEN") and os.environ.get("ORDER_TELEGRAM_CHAT"):
        try:
            request = urllib.request.Request(
                "https://api.telegram.org/bot" + os.environ["ORDER_TELEGRAM_TOKEN"] + "/sendMessage",
                data=json.dumps({"chat_id": os.environ["ORDER_TELEGRAM_CHAT"], "text": MESSAGE}).encode(),
                headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.build_opener(NoRedirect()).open(request, timeout=2):
                pass
        except Exception:
            pass
    if os.environ.get("ORDER_SMTP_HOST") and os.environ.get("ORDER_MAIL_TO"):
        try:
            user = os.environ["ORDER_SMTP_USER"]
            message = EmailMessage()
            message["From"] = user
            message["To"] = os.environ["ORDER_MAIL_TO"]
            message["Subject"] = "Новая заявка"
            message.set_content(MESSAGE)
            with smtplib.SMTP_SSL(os.environ["ORDER_SMTP_HOST"], 465, timeout=2,
                                  context=ssl.create_default_context()) as client:
                client.login(user, os.environ["ORDER_SMTP_PASSWORD"])
                client.send_message(message)
        except Exception:
            pass
