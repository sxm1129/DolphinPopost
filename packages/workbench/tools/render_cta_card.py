"""Render a crisp CJK-compatible end-card CTA PNG locally with Pillow (zero network / drawtext dependency)."""
import json
import sys
import warnings
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


MAX_CTA_IMAGE_PIXELS = 40_000_000
Image.MAX_IMAGE_PIXELS = MAX_CTA_IMAGE_PIXELS


CJK_FONT_CANDIDATES = (
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/msyh.ttc",
)
LATIN_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
)


def _needs_cjk(text):
    return any(ord(ch) > 127 for ch in text)


def _load_font(size, need_cjk=False):
    candidates = CJK_FONT_CANDIDATES if need_cjk else (*CJK_FONT_CANDIDATES, *LATIN_FONT_CANDIDATES)
    for p in candidates:
        if Path(p).is_file():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                continue
    if need_cjk:
        return None
    return ImageFont.load_default()


def _wrap_text(draw, text, font, max_width):
    if not text:
        return []
    lines = []
    cur = ""
    for ch in text:
        if ch == "\n":
            if cur:
                lines.append(cur)
            cur = ""
            continue
        trial = cur + ch
        bbox = draw.textbbox((0, 0), trial, font=font)
        if bbox[2] - bbox[0] <= max_width or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = ch
    if cur:
        lines.append(cur)
    return lines[:3]


def main():
    try:
        req = json.loads(sys.argv[1])
        raw_w, raw_h = req["width"], req["height"]
        if isinstance(raw_w, bool) or isinstance(raw_h, bool):
            raise ValueError("bool dimension")
        width = max(320, int(raw_w))
        height = max(240, int(raw_h))
        if width > 3840 or height > 3840 or width * height > 3840 * 2160:
            raise ValueError("dimension limit exceeded")
        out_path = Path(req["output"]).resolve()
        title = str(req.get("title") or "").strip()[:60]
        subtitle = str(req.get("subtitle") or "").strip()[:120]
        img_path = req.get("imagePath")
    except Exception:
        print(json.dumps({"ok": False, "error": "invalid"}))
        return 0

    canvas = Image.new("RGB", (width, height), (14, 18, 28))
    draw = ImageDraw.Draw(canvas)
    # Subtle dark radial/vertical gradient backdrop
    for y in range(height):
        t = y / max(1, height - 1)
        r = int(14 + 14 * t)
        g = int(18 + 20 * t)
        b = int(28 + 28 * t)
        draw.line([(0, y), (width, y)], fill=(r, g, b))

    accent = (232, 186, 98)
    margin = max(28, int(min(width, height) * 0.08))
    draw.rectangle([margin // 2, margin // 2, width - margin // 2, height - margin // 2], outline=(90, 76, 48), width=2)

    cur_y = int(height * 0.24)
    if img_path and Path(img_path).is_file():
        Image.MAX_IMAGE_PIXELS = MAX_CTA_IMAGE_PIXELS
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(img_path) as opened:
                    if opened.width * opened.height > MAX_CTA_IMAGE_PIXELS:
                        raise Image.DecompressionBombError(
                            f"image size {opened.width}x{opened.height} exceeds {MAX_CTA_IMAGE_PIXELS} pixels"
                        )
                    thumb = opened.convert("RGBA")
            max_side = int(min(width, height) * 0.34)
            thumb.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
            tx = (width - thumb.width) // 2
            ty = int(height * 0.14)
            canvas.paste(thumb, (tx, ty), thumb)
            cur_y = ty + thumb.height + int(height * 0.06)
        except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
            msg = (
                f"CTA image exceeds the {MAX_CTA_IMAGE_PIXELS:,}-pixel safety limit "
                f"({exc}); resize the image and retry."
            )
            print(json.dumps({"ok": False, "error": "image_too_large", "message": msg}))
            print(msg, file=sys.stderr)
            return 1
        except Exception:
            pass

    need_cjk = _needs_cjk(title) or _needs_cjk(subtitle)
    title_font = _load_font(max(24, int(min(width, height) * 0.075)), need_cjk=need_cjk)
    sub_font = _load_font(max(16, int(min(width, height) * 0.042)), need_cjk=need_cjk)
    if title_font is None or sub_font is None:
        print(json.dumps({"ok": False, "error": "missing_cjk_font"}))
        return 0
    max_text_w = int(width * 0.78)

    for line in _wrap_text(draw, title, title_font, max_text_w):
        bbox = draw.textbbox((0, 0), line, font=title_font)
        tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
        draw.text(((width - tw) // 2, cur_y), line, font=title_font, fill=(248, 246, 240))
        cur_y += th + max(10, int(height * 0.02))

    # Thin gold accent rule
    rule_w = int(min(width, height) * 0.18)
    draw.line([((width - rule_w) // 2, cur_y + 8), ((width + rule_w) // 2, cur_y + 8)], fill=accent, width=3)
    cur_y += max(26, int(height * 0.05))

    for line in _wrap_text(draw, subtitle, sub_font, max_text_w):
        bbox = draw.textbbox((0, 0), line, font=sub_font)
        tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
        draw.text(((width - tw) // 2, cur_y), line, font=sub_font, fill=(208, 214, 224))
        cur_y += th + max(8, int(height * 0.016))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, format="PNG")
    print(json.dumps({"ok": True, "output": str(out_path)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
