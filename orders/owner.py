"""Local read-only browser bridge to the private IAM-authenticated owner function."""
import argparse
import re
import secrets
import subprocess
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("owner_function_id")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9]{10,40}", args.owner_function_id):
        parser.error("Use a Cloud Functions ID")
    url = "https://functions.yandexcloud.net/" + args.owner_function_id
    capability = "/" + secrets.token_urlsafe(32)
    opener = urllib.request.build_opener(NoRedirect())

    class Dashboard(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}" or self.path != capability:
                self.send_error(404)
                return
            try:
                token = subprocess.run(["yc", "iam", "create-token"], capture_output=True,
                                       text=True, timeout=15, check=True).stdout.strip()
                request = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
                with opener.open(request, timeout=15) as result:
                    if result.headers.get_content_type() != "text/html":
                        raise ValueError
                    body = result.read(1024 * 1024 + 1)
                    if len(body) > 1024 * 1024:
                        raise ValueError
            except Exception:
                self.send_error(502, "Cannot read private dashboard")
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
            self.end_headers()
            self.wfile.write(body)

    with HTTPServer(("127.0.0.1", 0), Dashboard) as server:
        print(f"Open in a private browser window: http://127.0.0.1:{server.server_port}{capability}")
        server.serve_forever()


if __name__ == "__main__":
    main()
