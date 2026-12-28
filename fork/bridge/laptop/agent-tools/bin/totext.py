"""totext: any document, picture or web file as text.

    totext <file or URL> [--pages 1-5,9] [--out file.md]

PDF (scanned ones too), Word, Excel, PowerPoint, Outlook, EPUB, OpenDocument, RTF, HTML, CSV, JSON,
notebooks, ZIP, and pictures: the text in them, with size, date taken and place.
Long results are written to a file, and only the beginning is printed.
"""
import argparse
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")
os.environ.setdefault("ORT_LOGGING_LEVEL", "3")
PICTURES = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif", ".heic", ".heif"}
INLINE = 24_000      # characters
_reader = None


def download(url):
    import requests
    with requests.get(url, stream=True, timeout=60, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) agent-totext/1.0"}) as answer:
        answer.raise_for_status()
        name = re.search(r'filename="?([^";]+)', answer.headers.get("Content-Disposition", ""))
        name = Path(name.group(1) if name else answer.url.split("?")[0].rstrip("/").rsplit("/", 1)[-1] or "page").name
        kind = answer.headers.get("Content-Type", "").split(";")[0].strip().lower()
        known = {"application/pdf": ".pdf", "text/html": ".html", "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}
        if kind in known and not name.lower().endswith(known[kind]):
            name += known[kind]
        target = Path(tempfile.mkdtemp(prefix="totext-")) / re.sub(r'[<>:"/\\|?*]', "_", name)
        size = 0
        with target.open("wb") as file:
            for part in answer.iter_content(1 << 20):
                size += len(part)
                if size > 300 << 20:
                    raise SystemExit("the file is larger than 300 MB")
                file.write(part)
    return target


def read_picture(picture):
    """The text in a picture, line by line from top to bottom."""
    global _reader
    import logging
    import numpy
    if _reader is None:
        from rapidocr import RapidOCR
        logging.disable(logging.WARNING)
        _reader = RapidOCR()
    result = _reader(numpy.asarray(picture.convert("RGB"))[:, :, ::-1])
    lines = []
    for box, text in zip(result.boxes if result.boxes is not None else [], result.txts or []):
        top, bottom, left = box[:, 1].min(), box[:, 1].max(), box[:, 0].min()
        same = next((line for line in lines if abs((line[0] + line[1]) / 2 - (top + bottom) / 2) < (bottom - top) / 2), None)
        if same:
            same[2].append((left, text))
        else:
            lines.append([top, bottom, [(left, text)]])
    return "\n".join("  ".join(text for _, text in sorted(words)) for _, _, words in sorted(lines, key=lambda line: line[0]))


def picture(path):
    from PIL import ExifTags, Image, ImageOps
    if path.suffix.lower() in {".heic", ".heif"}:
        import pillow_heif
        pillow_heif.register_heif_opener()
    image = Image.open(path)
    facts = [f"{image.format} picture, {image.width} x {image.height} pixels"]
    exif = image.getexif()
    details = exif.get_ifd(ExifTags.IFD.Exif)
    taken = details.get(ExifTags.Base.DateTimeOriginal) or exif.get(ExifTags.Base.DateTime)
    if taken:
        facts.append(f"taken: {taken}")
    camera = " ".join(str(exif.get(tag, "")).strip("\0 ") for tag in (ExifTags.Base.Make, ExifTags.Base.Model)).strip()
    if camera:
        facts.append(f"camera: {camera}")
    place = exif.get_ifd(ExifTags.IFD.GPSInfo)
    if place.get(2) and place.get(4):
        degrees = [round(float(p[0]) + float(p[1]) / 60 + float(p[2]) / 3600, 6) for p in (place[2], place[4])]
        facts.append(f"place: {-degrees[0] if place.get(1) == 'S' else degrees[0]}, {-degrees[1] if place.get(3) == 'W' else degrees[1]}")
    text = read_picture(ImageOps.exif_transpose(image))
    return "\n".join(facts) + ("\n\nText in the picture:\n" + text if text else "\n\nNo text found in the picture.")


def pdf(path, wanted):
    import pymupdf
    from PIL import Image
    document = pymupdf.open(path)
    if document.needs_pass:
        raise SystemExit("the PDF is protected with a password")
    numbers = [n for n in range(1, len(document) + 1) if not wanted or n in wanted]
    parts, scanned = [f"PDF, {len(document)} pages"], []
    for number in numbers:
        page = document[number - 1]
        text = page.get_text("text", sort=True).strip()
        if len(text) < 20 and (page.get_images() or page.get_drawings()):
            shot = page.get_pixmap(dpi=200)
            text = read_picture(Image.open(io.BytesIO(shot.tobytes("png")))) or text
            scanned.append(number)
        else:
            tables = page.find_tables().tables if len(numbers) <= 40 else []
            text += "".join("\n\n" + table.to_markdown().strip() for table in tables if table.row_count > 1 and table.col_count > 1)
        parts.append(f"## Page {number}\n\n{text}")
    if scanned:
        parts[0] += f"; read from the picture, so check numbers and names: page {', '.join(map(str, scanned))}"
    return "\n\n".join(parts)


def convert(path, wanted):
    kind = path.suffix.lower()
    if kind == ".pdf":
        return pdf(path, wanted)
    if kind in PICTURES:
        return picture(path)
    if kind in {".odt", ".rtf", ".fb2", ".tex", ".rst", ".org"}:
        pandoc = Path(__file__).with_name("pandoc.exe")
        return subprocess.run([pandoc, path, "-t", "gfm", "--wrap=none"], capture_output=True, check=True).stdout.decode("utf-8")
    if kind in {".doc", ".ppt"}:
        raise SystemExit(f"{kind} is the old Office format, which nothing here can read. Ask for a {kind}x or PDF copy.")
    from markitdown import MarkItDown
    return MarkItDown(enable_plugins=False).convert_local(str(path)).text_content


def main():
    parser = argparse.ArgumentParser(prog="totext", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source")
    parser.add_argument("--pages", help="PDF pages, such as 1-5,9")
    parser.add_argument("--out", type=Path, help="write everything to this file")
    options = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    wanted = set()
    for part in filter(None, (options.pages or "").split(",")):
        first, _, last = part.partition("-")
        wanted.update(range(int(first), int(last or first) + 1))
    path = download(options.source) if re.match(r"https?://", options.source) else Path(options.source)
    if not path.is_file():
        raise SystemExit(f"there is no file {path}")
    try:
        text = re.sub(r"\n{4,}", "\n\n\n", convert(path, wanted)).strip()
    finally:
        if path.parent.name.startswith("totext-"):      # only a copy that was downloaded just now
            shutil.rmtree(path.parent, ignore_errors=True)
    target = options.out
    if target is None and len(text) > INLINE:
        target = Path(tempfile.gettempdir()) / f"totext-{path.stem[:60]}.md"
    if target:
        target.write_text(text, encoding="utf-8")
        print(f"[{len(text)} characters, all of it in {target.resolve()}" + ("; the beginning follows]\n" if options.out is None else "]"))
        text = text[:INLINE // 3] if options.out is None else ""
    print(text)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:
        raise SystemExit(f"totext: {type(error).__name__}: {error}")
