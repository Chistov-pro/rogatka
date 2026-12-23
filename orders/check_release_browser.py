"""Offline release checks. Run with Python Playwright and its Chromium installed."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import threading
from urllib.parse import urlparse
import xml.etree.ElementTree as ET

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
API = "https://d5d143a11v4pr048mcs7.sive1a5y.apigw.yandexcloud.net/orders"
OLD = "https://d5d143a11v4pr048mcs7.apigw.yandexcloud.net/orders"
SITE = "https://xn--80addhrlzphp.xn--p1ai/"


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def copyfile(self, source, outputfile):
        try:
            super().copyfile(source, outputfile)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The browser can cancel an image when navigating away.


def check_viewport(browser, local, width):
    page = browser.new_page(viewport={"width": width, "height": 850})
    recorded = []
    errors = []
    statuses = iter((503, 429, 400, 202))

    def intercept(route):
        req = route.request
        if req.url == API and req.method == "POST":
            recorded.append(req.post_data_json)
            route.fulfill(status=next(statuses), headers={"Access-Control-Allow-Origin": local},
                          content_type="application/json", body="{}")
        elif req.url in (local + "/forged.html", local + "/old-address.html"):
            forged = OLD if req.url.endswith("old-address.html") else API + "/extra"
            page_html = (ROOT / "orders.html").read_text(encoding="utf-8")
            route.fulfill(content_type="text/html; charset=utf-8",
                          body=page_html.replace(f'content="{API}"', f'content="{forged}"'))
        elif req.url.startswith(local + "/") and req.method == "GET":
            route.continue_()
        else:
            route.abort()

    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(str(error)))
    assert page.goto(local + "/").status == 200
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert page.locator('link[rel="canonical"]').get_attribute("href") == SITE
    data = json.loads(page.locator("#catalogData").text_content())
    products = [item for item in data["@graph"] if item.get("@type") == "Product"]
    assert sorted(str(item["offers"]["price"]) for item in products) == ["1050", "1100", "1250", "950"]
    for item in products:
        images = item["image"] if isinstance(item["image"], list) else [item["image"]]
        for image in images:
            assert image.startswith(SITE) and (ROOT / urlparse(image).path.lstrip("/")).is_file()

    page.locator('[data-buy="side:plastik"]').click(force=True)
    page.locator("#fQuantity").fill("3")
    page.locator("#privateQuoteLink").click()
    form = page.locator("#private-order")
    form.wait_for(state="visible")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert page.locator('meta[name="orders-api"]').get_attribute("content") == API
    csp = page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute("content")
    directives = dict(item.strip().split(maxsplit=1) for item in csp.split(";") if item.strip())
    assert directives["connect-src"] == API
    assert directives["default-src"] == "'none'" and directives["form-action"] == "'none'"
    assert page.locator('meta[name="robots"]').get_attribute("content") == "noindex,nofollow"
    name, phone = form.locator('[name="name"]'), form.locator('[name="phone"]')
    name.fill("Тестовый Покупатель")
    phone.fill("+70000000001")
    consent = form.locator('[name="consent"]')
    assert not consent.is_checked()
    button = form.get_by_role("button", name="Отправить заявку")
    button.click()
    assert not recorded
    assert not consent.evaluate("(field) => field.validity.valid")
    consent.check()

    for n, label in enumerate(("временно недоступен", "Повторите попытку позже",
                               "Проверьте поля", "Запрос принят"), 1):
        button.click()
        page.get_by_text(label, exact=False).wait_for()
        assert len(recorded) == n
        assert recorded[-1] == {
            "name": "Тестовый Покупатель", "phone": "+70000000001",
            "product": "side:plastik", "quantity": 3, "website": "",
            "consent": True, "consent_version": "quote-v1",
        }
        if n < 4:
            assert name.input_value() == "Тестовый Покупатель"
            assert phone.input_value() == "+70000000001" and consent.is_checked()
            assert form.locator('[name="quantity"]').input_value() == "3"
    assert name.input_value() == "" and not consent.is_checked()

    for path in ("/privacy.html", "/orders-consent.html", "/seller.html", "/offer.html",
                 "/terms.html#returns", "/terms.html#claims"):
        target = urlparse(path)
        assert page.goto(local + target.path).status == 200
        fragment = target.fragment
        if fragment:
            assert page.locator("#" + fragment).count() == 1
    for path in ("/old-address.html", "/forged.html"):
        assert page.goto(local + path).status == 200
        assert page.locator("#private-order").is_hidden()
    assert len(recorded) == 4 and not errors
    page.close()


def main():
    robots = (ROOT / "robots.txt").read_text(encoding="utf-8")
    assert f"Sitemap: {SITE}sitemap.xml" in robots
    sitemap = ET.parse(ROOT / "sitemap.xml")
    urls = [node.text for node in sitemap.findall(".//{*}loc")]
    assert urls == [SITE]
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=ROOT))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"))
            for width in (390, 1280):
                check_viewport(browser, f"http://127.0.0.1:{server.server_port}", width)
                print(f"{width}px: form, consent, 503/429/400/202, endpoint, CSP, links and SEO OK")
            page = browser.new_page()
            page.goto(f"http://127.0.0.1:{server.server_port}/docs/returns-a5-draft.html")
            if output := os.environ.get("RETURNS_PDF"):
                page.pdf(path=output, prefer_css_page_size=True)
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
