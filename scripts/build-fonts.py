#!/usr/bin/env python3
"""LP のフォントを自前配信用に作る（#68）。

Google Fonts を読み込むと訪問者の接続元が第三者に渡るので、LP で実際に使う太さ・文字だけを
切り出した woff2 を public/fonts/ に置いて配信する。

使い方（LP の文言を変えて test/assets.test.js が「フォントに無い文字」を報告したときに実行する）:
  pip install fonttools brotli
  python3 scripts/build-fonts.py <元フォントのフォルダ>

元フォント（SIL Open Font License 1.1。https://github.com/google/fonts の ofl/ から取得）:
  ShipporiMincho-Medium.ttf / ShipporiMincho-Bold.ttf / NotoSansJP[wght].ttf

入れる文字: public/index.html と src/*.js に出てくる文字すべて ＋ 英数字・かな・カナ・約物。
それ以外の文字（利用者が入力した珍しい漢字など）は、端末のフォントで表示される。
"""
import sys
from pathlib import Path
from fontTools.ttLib import TTFont
from fontTools.subset import Subsetter, Options
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "fonts"
CHARSET = ROOT / "scripts" / "font-charset.txt"
RANGES = [(0x20, 0x7E), (0xA0, 0xFF), (0x2010, 0x2027), (0x2030, 0x203B), (0x3000, 0x303F),
          (0x3041, 0x3096), (0x309B, 0x309E), (0x30A1, 0x30FF), (0xFF01, 0xFF5E), (0x2190, 0x2193), (0x203A, 0x203A)]
FACES = [  # 出力名, 元ファイル, 可変フォントの太さ
    ("shippori-mincho-500.woff2", "ShipporiMincho-Medium.ttf", None),
    ("shippori-mincho-700.woff2", "ShipporiMincho-Bold.ttf", None),
    ("noto-sans-jp-400.woff2", "NotoSansJP[wght].ttf", 400),
    ("noto-sans-jp-700.woff2", "NotoSansJP[wght].ttf", 700),
]


def charset():
    chars = set()
    for lo, hi in RANGES:
        chars.update(chr(c) for c in range(lo, hi + 1))
    for path in [ROOT / "public" / "index.html", *sorted((ROOT / "src").glob("*.js"))]:
        chars.update(path.read_text(encoding="utf-8"))
    return sorted(c for c in chars if ord(c) >= 0x20 and not c.isspace() or c == " ")


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    src = Path(sys.argv[1])
    chars = charset()
    OUT.mkdir(parents=True, exist_ok=True)
    covered = None
    for name, source, weight in FACES:
        font = TTFont(src / source)
        if weight is not None:
            font = instantiateVariableFont(font, {"wght": weight})
        opts = Options()
        opts.flavor = "woff2"
        opts.layout_features = ["*"]
        opts.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
        opts.notdef_outline = True
        sub = Subsetter(opts)
        sub.populate(unicodes=[ord(c) for c in chars])
        sub.subset(font)
        font.flavor = "woff2"
        font.save(OUT / name)
        have = set(font.getBestCmap().keys())
        covered = have if covered is None else covered & have
        print(f"{name}: {(OUT / name).stat().st_size // 1024} KB, {len(have)} 文字")
    # 4つの書体すべてに入っている文字だけを一覧にする（テストがこれと LP の文字を照らし合わせる）
    CHARSET.write_text("".join(c for c in chars if ord(c) in covered) + "\n", encoding="utf-8")
    missing = [c for c in chars if ord(c) not in covered]
    print(f"一覧: {CHARSET.relative_to(ROOT)}（{len(chars) - len(missing)} 文字）")
    if missing:
        print("どれかの書体に無い文字（端末のフォントで表示される）:", "".join(missing))


if __name__ == "__main__":
    main()
