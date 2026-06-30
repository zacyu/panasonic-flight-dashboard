#!/usr/bin/env python3
"""Build the published viewer: inline the split CSS/JS modules into the dev shell
(index.html), minify, and write the single-file result to cf/public/index.html.

Dev keeps things modular (styles.css + js/*.js); the public artifact is one
compressed file so the Worker serves it in a single request. JS is minified with
terser (via npx — needs network on first run); CSS and HTML markup get a
conservative in-house squeeze.

Run:  uv run python build.py     (or: python3 build.py)
"""
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
# Classic scripts share one global scope; concatenation order is load order.
CLASSIC_JS = ["util", "map", "flifo", "cockpit", "charts", "data", "app"]
MODULE_JS = "three3d"
OUT = os.path.join(HERE, "cf", "public", "index.html")


def read(*parts):
    with open(os.path.join(HERE, *parts), encoding="utf-8") as f:
        return f.read()


def terser(src, module=False):
    """Minify JS with terser via npx. Falls back to the original source (with a
    warning) if terser can't run, so a build never silently ships broken JS."""
    cmd = ["npx", "--yes", "terser", "--compress", "--mangle"]
    if module:
        cmd.append("--module")
    try:
        out = subprocess.run(cmd, input=src, capture_output=True, text=True, check=True)
        return out.stdout.strip()
    except (subprocess.CalledProcessError, FileNotFoundError) as e:
        detail = getattr(e, "stderr", "") or str(e)
        print(f"  ! terser unavailable ({detail.strip()[:120]}); shipping unminified JS", file=sys.stderr)
        return src


def minify_css(css):
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)   # strip comments
    css = re.sub(r"\s+", " ", css).strip()            # collapse whitespace
    return re.sub(r"\s*([{};])\s*", r"\1", css)        # tighten around block tokens


def trim_html(html):
    """Drop blank lines and per-line indentation. Safe here: the inlined CSS/JS are
    each a single line, and the markup never relies on inter-block whitespace."""
    return "\n".join(ln.strip() for ln in html.split("\n") if ln.strip())


def build():
    html = read("index.html")
    css = minify_css(read("styles.css"))
    classic = terser("\n".join(read("js", f"{n}.js") for n in CLASSIC_JS))
    module = terser(read("js", f"{MODULE_JS}.js"), module=True)

    html = html.replace('<link rel="stylesheet" href="styles.css" />', f"<style>{css}</style>")
    html = html.replace('<script src="js/util.js"></script>', f"<script>{classic}</script>")
    for n in CLASSIC_JS[1:]:
        html = html.replace(f'<script src="js/{n}.js"></script>\n', "")
    html = html.replace(
        '<script type="module" src="js/three3d.js"></script>',
        f'<script type="module">{module}</script>',
    )
    html = trim_html(html)

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(html)

    src_total = sum(len(read(p)) for p in ["index.html", "styles.css"]) \
        + sum(len(read("js", f"{n}.js")) for n in CLASSIC_JS + [MODULE_JS])
    print(f"built {os.path.relpath(OUT, HERE)}: {len(html):,} bytes "
          f"(from {src_total:,} bytes of source, {100 - 100 * len(html) // src_total}% smaller)")


if __name__ == "__main__":
    build()
