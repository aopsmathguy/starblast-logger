#!/usr/bin/env python3
"""Pull the starblast.io page, extract the JS from the last <script>...</script> pair,
save the raw + beautified versions into an output folder."""

import re
import sys
import urllib.request
from datetime import datetime
from pathlib import Path

import jsbeautifier

URL = "https://starblast.io/"
OUT_DIR = Path("starblast_dump")


def fetch(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        charset = resp.headers.get_content_charset() or "utf-8"
        return resp.read().decode(charset, errors="replace")


def extract_last_script(html: str) -> str:
    # Inner content of each <script ...>...</script> block (case-insensitive, dotall).
    blocks = re.findall(
        r"<script\b[^>]*>(.*?)</script\s*>",
        html,
        flags=re.IGNORECASE | re.DOTALL,
    )
    non_empty = [b for b in blocks if b.strip()]
    if not non_empty:
        raise ValueError("No inline <script> content found on the page.")
    return non_empty[-1].strip()


def beautify(js: str) -> str:
    opts = jsbeautifier.default_options()
    opts.indent_size = 2
    opts.max_preserve_newlines = 2
    return jsbeautifier.beautify(js, opts)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    html = fetch(URL)
    (OUT_DIR / "index.html").write_text(html, encoding="utf-8")

    js = extract_last_script(html)
    raw_path = OUT_DIR / "last_script.min.js"
    raw_path.write_text(js, encoding="utf-8")

    pretty = beautify(js)
    pretty_path = OUT_DIR / "last_script.js"
    pretty_path.write_text(pretty, encoding="utf-8")

    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{stamp}] saved to {OUT_DIR}/")
    print(f"  index.html          {len(html):>12,} chars")
    print(f"  last_script.min.js  {len(js):>12,} chars")
    print(f"  last_script.js      {len(pretty):>12,} chars (beautified)")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)
