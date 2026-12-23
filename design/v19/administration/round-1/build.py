#!/usr/bin/env python3
"""Builds the three round-1 directions as self-contained pages.
Usage: build.py <web/node_modules>   (only for the app's own three fonts)"""
import base64, re, sys
from pathlib import Path
here = Path(__file__).resolve().parent
mods = Path(sys.argv[1])
b64 = lambda p: base64.b64encode(p.read_bytes()).decode()
face = lambda n, w, p: f"@font-face{{font-family:'{n}';font-weight:{w};src:url(data:font/woff2;base64,{b64(mods / p)}) format('woff2')}}\n"
fonts = (face("Space Grotesk", 600, "@fontsource/space-grotesk/files/space-grotesk-latin-600-normal.woff2")
         + face("Inter", "100 900", "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2")
         + face("JetBrains Mono", "100 800", "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2"))
packs = re.sub(r"/\*.*?\*/", "", (here.parents[3] / "web/src/lib/packs.css").read_text(), flags=re.S)
css = (here / "shared.css").read_text().replace("SKY", "data:image/jpeg;base64," + b64(here / "sky.jpg"))
js = (here / "shared.js").read_text()
for src, out, title in [("ab", "ab-opens-in-place", "one list that opens in place"),
                        ("ac", "ac-side-list", "a list down the side"),
                        ("ad", "ad-one-page-and-a-panel", "one page and a side panel")]:
    style, script = (here / f"{src}.html").read_text().split("</style>")
    (here / f"{out}.html").write_text(
        f'<!doctype html><html lang="en" data-theme="afterdark"><head><meta charset="utf-8">'
        f'<meta name="viewport" content="width=device-width,initial-scale=1"><title>Administration: {title}</title>'
        f"<style>{fonts}{packs}\n{css}</style>{style}</style></head><body><div id=\"app\"></div>"
        f"<script>{js}</script>{script}</body></html>\n")
