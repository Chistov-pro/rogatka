"""Generate a candidate orders.html with an exact gateway CSP; does not publish."""
import argparse
import re
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway_origin")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    origin = args.gateway_origin
    if not re.fullmatch(r"https://[a-z0-9-]+\.apigw\.yandexcloud\.net", origin):
        parser.error("Use the exact HTTPS origin shown in API Gateway, with no trailing slash")
    template = (Path(__file__).resolve().parents[1] / "orders.html").read_text(encoding="utf-8")
    if template.count('name="orders-api" content=""') != 1 or template.count("connect-src 'none'") != 1:
        parser.error("Expected the disabled template")
    candidate = template.replace('name="orders-api" content=""', f'name="orders-api" content="{origin}/orders"')
    candidate = candidate.replace("connect-src 'none'", f"connect-src {origin}/orders")
    with args.output.open("x", encoding="utf-8") as file:
        file.write(candidate)


if __name__ == "__main__":
    main()
