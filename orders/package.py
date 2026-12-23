"""Build a reproducible Cloud Functions source ZIP without credentials."""
import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
FILES = ("index.py", "store.py", "notify.py", "diagnostics.py", "dashboard.py", "requirements.txt")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(args.output, "w") as archive:
        for name in FILES:
            archive.writestr(ZipInfo(name), (ROOT / "function" / name).read_bytes(), compress_type=ZIP_DEFLATED)


if __name__ == "__main__":
    main()
