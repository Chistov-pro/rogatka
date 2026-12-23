"""Generate a candidate orders.html with an exact gateway CSP; does not publish."""
import argparse
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway_origin")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    origin = args.gateway_origin
    if origin != "https://d5d143a11v4pr048mcs7.sive1a5y.apigw.yandexcloud.net":
        parser.error("Use the approved HTTPS origin, with no trailing slash")
    template = (Path(__file__).resolve().parents[1] / "orders.html").read_text(encoding="utf-8")
    enabled_meta = f'name="orders-api" content="{origin}/orders"'
    enabled_csp = f"connect-src {origin}/orders;"
    if template.count(enabled_meta) == 1 and template.count(enabled_csp) == 1:
        candidate = template
    elif template.count('name="orders-api" content=""') == 1 and template.count("connect-src 'none';") == 1:
        candidate = template.replace('name="orders-api" content=""', enabled_meta)
        candidate = candidate.replace("connect-src 'none';", enabled_csp)
    else:
        parser.error("Expected the disabled template or the approved release page")
    with args.output.open("x", encoding="utf-8") as file:
        file.write(candidate)


if __name__ == "__main__":
    main()
