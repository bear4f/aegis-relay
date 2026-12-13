#!/usr/bin/env python3
"""Rebuild the panel's single-file Chinese UI font (web/fonts/noto-sans-sc-ui-*.woff2).

The panel's own text (labels, buttons, messages) is drawn from one small subset of Noto Sans SC so
that opening a page costs one cached font request instead of a dozen unicode-range slices. Anything
outside the subset (node names you type, for example) still falls back to the sliced 'Aegis CJK'.

Run after changing Chinese text in web/index.html, web/app.js or src/*.js:
  pip install fonttools brotli
  npm pack @expo-google-fonts/noto-sans-sc && tar xzf expo-google-fonts-noto-sans-sc-*.tgz
  python3 scripts/build-ui-font.py package
The test suite fails if UI text uses a character that is missing from the subset.
"""
import glob, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUNCT = '，。、；：？！“”‘’（）《》【】…—·「」『』％＋－／～'

def ui_chars():
    chars = set(PUNCT)
    files = [os.path.join(ROOT, 'web', 'index.html'), os.path.join(ROOT, 'web', 'app.js')] + glob.glob(os.path.join(ROOT, 'src', '*.js'))
    for f in files:
        for c in open(f, encoding='utf8').read():
            o = ord(c)
            if o > 0x2E7F and not 0xFE00 <= o <= 0xFE0F:
                chars.add(c)
    return ''.join(sorted(chars))

def ranges(text):
    cps = sorted(ord(c) for c in text); out = []; i = 0
    while i < len(cps):
        j = i
        while j + 1 < len(cps) and cps[j + 1] == cps[j] + 1: j += 1
        out.append(f'U+{cps[i]:X}' if i == j else f'U+{cps[i]:X}-{cps[j]:X}'); i = j + 1
    return ','.join(out)

def main(src):
    text = ui_chars()
    tmp = os.path.join(ROOT, 'web', 'fonts', '.ui-chars.txt')
    open(tmp, 'w', encoding='utf8').write(text)
    try:
        for weight, name in (('400', '400Regular'), ('600', '600SemiBold')):
            subprocess.run([sys.executable, '-m', 'fontTools.subset', os.path.join(src, name, f'NotoSansSC_{name}.ttf'),
                            f'--text-file={tmp}', '--flavor=woff2', '--layout-features=*', '--no-hinting', '--desubroutinize',
                            f'--output-file={os.path.join(ROOT, "web", "fonts", f"noto-sans-sc-ui-{weight}.woff2")}'], check=True)
    finally:
        os.remove(tmp)
    css_path = os.path.join(ROOT, 'web', 'fonts.css'); css = open(css_path, encoding='utf8').read()
    start = css.index('/* ui-subset:start */'); end = css.index('/* ui-subset:end */')
    faces = ''.join(f"@font-face {{\n  font-family: 'Aegis UI';\n  font-style: normal;\n  font-display: swap;\n  font-weight: {w};\n  src: url(fonts/noto-sans-sc-ui-{f}.woff2) format('woff2');\n  unicode-range: {ranges(text)};\n}}\n"
                    for w, f in (('100 500', '400'), ('600 900', '600')))
    open(css_path, 'w', encoding='utf8').write(css[:start] + '/* ui-subset:start */\n' + faces + css[end:])
    print(f'{len(text)} characters')

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'package')
