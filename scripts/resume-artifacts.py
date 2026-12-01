"""Render a resume JSON to a PDF and local QA images with a letter-size layout."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from html import escape

PUBLICATION_HEADINGS = {"PUBLICATIONS", "SELECTED PUBLICATIONS & PREPRINTS"}

INK, NAVY, BLUE, GRAY = "#14181C", "#163756", "#1E5E87", "#525C66"
HEADER_RULE, SECTION_RULE = "#AFC1D1", "#D9E2EA"


def main():
    from reportlab.lib import colors
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.enums import TA_CENTER, TA_RIGHT
    from reportlab.lib.pagesizes import letter
    from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, PageBreak, KeepTogether, Table, TableStyle
    from reportlab.platypus.flowables import HRFlowable
    from reportlab.pdfbase.pdfmetrics import stringWidth
    from pypdf import PdfReader

    source, output = Path(sys.argv[1]), Path(sys.argv[2])
    data = json.loads(source.read_text(encoding="utf-8-sig"))
    sections = data.get("sections", [])
    headings = [s["heading"].strip().upper() for s in sections]
    for section, heading in zip(sections, headings):
        section["heading"] = heading
    if not headings or any(not heading for heading in headings) or len(set(headings)) != len(headings):
        raise ValueError("Provide at least one section with a unique, nonempty heading.")
    if sections[0].get("pageBreakBefore"):
        raise ValueError("The first section must begin on the first page.")
    if not data.get("name") or not data.get("contact"):
        raise ValueError("Name and contact information are required.")
    font_size = float(data.get("fontSize", 9))
    if not 8 <= font_size <= 14:
        raise ValueError("Body font must be between 8 and 14 points.")

    font, bold, italic = "Helvetica", "Helvetica-Bold", "Helvetica-Oblique"
    fonts_dir = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    if (fonts_dir / "arial.ttf").exists():
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.ttfonts import TTFont
        faces = {"ResumeArial": "arial.ttf", "ResumeArialBold": "arialbd.ttf", "ResumeArialItalic": "ariali.ttf",
                 "ResumeArialBoldItalic": "arialbi.ttf"}
        for face, file in faces.items():
            path = fonts_dir / file
            pdfmetrics.registerFont(TTFont(face, str(path if path.exists() else fonts_dir / "arial.ttf")))
        pdfmetrics.registerFontFamily("ResumeArial", normal="ResumeArial", bold="ResumeArialBold",
                                      italic="ResumeArialItalic", boldItalic="ResumeArialBoldItalic")
        font, bold, italic = "ResumeArial", "ResumeArialBold", "ResumeArialItalic"

    leading = font_size * 1.2
    body = ParagraphStyle("Body", fontName=font, fontSize=font_size, leading=leading, textColor=INK, spaceAfter=1)
    name_style = ParagraphStyle("Name", parent=body, fontName=bold, fontSize=20.5, leading=24, alignment=TA_CENTER,
                                textColor=NAVY, spaceAfter=2)
    headline_style = ParagraphStyle("Headline", parent=body, fontName=bold, fontSize=10.5, leading=13,
                                    alignment=TA_CENTER, textColor=BLUE, spaceAfter=1)
    contact_style = ParagraphStyle("Contact", parent=body, alignment=TA_CENTER, textColor=GRAY, spaceAfter=0)
    heading_style = ParagraphStyle("Heading", parent=body, fontName=bold, fontSize=11, leading=13, textColor=BLUE,
                                   spaceBefore=9, spaceAfter=0, keepWithNext=True)
    title_style = ParagraphStyle("EntryTitle", parent=body, fontName=bold, fontSize=font_size + 0.5, textColor=NAVY,
                                 spaceAfter=0, keepWithNext=True)
    dates_style = ParagraphStyle("EntryDates", parent=title_style, alignment=TA_RIGHT)
    bullet_style = ParagraphStyle("Bullet", parent=body, leftIndent=13, bulletIndent=3, bulletFontName=font,
                                  bulletFontSize=font_size, bulletColor=BLUE)
    footer_size = 8

    def text(value):
        return escape(str(value)).replace("\n", "<br/>")

    def contact(item):
        label = text(item["text"])
        url = item.get("url", "")
        if url and not url.startswith(("https://", "http://", "mailto:")):
            raise ValueError("Contact links must be HTTP(S) or mailto links.")
        return f'<link href="{escape(url, quote=True)}"><u>{label}</u></link>' if url else label

    width = letter[0] - 45 - 43  # Text width after margins and frame padding.

    def rule(color, thickness, after):
        line = HRFlowable(width="100%", thickness=thickness, color=colors.HexColor(color), spaceBefore=1.5,
                          spaceAfter=after)
        line.keepWithNext = 1
        return line

    def entry_header(entry):
        left = f'{text(entry["title"])}'
        if entry.get("org"):
            left += f' <font name="{font}" size="{font_size}" color="{GRAY}">| {text(entry["org"])}</font>'
        if not entry.get("dates"):
            return Paragraph(left, title_style)
        dates_width = stringWidth(str(entry["dates"]), bold, title_style.fontSize) + 6
        table = Table([[Paragraph(left, title_style), Paragraph(text(entry["dates"]), dates_style)]],
                      colWidths=[width - dates_width, dates_width])
        table.setStyle(TableStyle([("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                                   ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
                                   ("VALIGN", (0, 0), (-1, -1), "TOP")]))
        table.keepWithNext = 1
        return table

    highlight = data.get("highlightAuthor", "")

    def citation(number, pub):
        if not pub.get("authors"):
            # Plain form: title plus a free-text citation line.
            return f'[{number}] "{text(pub["title"])}," {text(pub.get("text", ""))}'
        authors = text(pub["authors"])
        if highlight:
            authors = authors.replace(text(highlight), f"<b>{text(highlight)}</b>")
        cite = f'[{number}] {authors}, "{text(pub["title"])}," <i>{text(pub.get("venue", ""))}</i>'
        if pub.get("year"):
            cite += f", {text(pub['year'])}"
        cite += "."
        if pub.get("note"):
            cite += f" ({text(pub['note'])})"
        return cite

    story = [Paragraph(text(data["name"]).upper(), name_style)]
    if data.get("headline"):
        story.append(Paragraph(text(data["headline"]).upper(), headline_style))
    story += [Paragraph(" | ".join(contact(c) for c in data["contact"]), contact_style), rule(HEADER_RULE, 1.2, 2)]
    publication_count = 0
    for section in sections:
        heading = section["heading"]
        if section.get("pageBreakBefore"):
            story.append(PageBreak())
        story += [Paragraph(text(heading), heading_style), rule(SECTION_RULE, 0.9, 4)]
        if section.get("text"):
            story.append(Paragraph(text(section["text"]), body))
        if heading in PUBLICATION_HEADINGS:
            for pub in section.get("entries", []):
                publication_count += 1
                story.append(Paragraph(citation(publication_count, pub), bullet_style, bulletText="\u2022"))
            continue
        for entry in section.get("entries", []):
            block = []
            if entry.get("title") and entry.get("text") and not entry.get("bullets"):
                # Keep short labeled text on the same line when it fits.
                block.append(Paragraph(f'<b>{text(entry["title"])}:</b> {text(entry["text"])}', body))
            else:
                if entry.get("title"):
                    block.append(entry_header(entry))
                if entry.get("subtitle"):
                    block.append(Paragraph(f'<font color="{GRAY}">{text(entry["subtitle"])}</font>', body))
                if entry.get("text"):
                    block.append(Paragraph(text(entry["text"]), body))
                block += [Paragraph(text(b), bullet_style, bulletText="\u2022") for b in entry.get("bullets", [])]
                block.append(Spacer(1, 2))
            # Keep an entry's header with its first bullet.
            story.append(KeepTogether(block[:2]))
            story += block[2:]

    def footer(canvas, doc):
        canvas.saveState()
        canvas.setFont(font, footer_size)
        canvas.setFillColor(colors.HexColor(GRAY))
        canvas.drawRightString(letter[0] - 43, 20, f"{data['name']}  |  {doc.page}")
        canvas.restoreState()

    pdf_path = output / "resume.pdf"
    SimpleDocTemplate(str(pdf_path), pagesize=letter, rightMargin=37, leftMargin=39, topMargin=24, bottomMargin=30,
                      title=f'{data["name"]} - Resume', author=data["name"]).build(story, onFirstPage=footer,
                                                                                    onLaterPages=footer)
    reader = PdfReader(pdf_path)
    page_texts = [page.extract_text() or "" for page in reader.pages]
    if not page_texts or not all(t.strip() for t in page_texts):
        raise ValueError("Each resume page must contain extractable text.")
    # Poppler runs locally, without a shell. Runtime location also works when it is absent from PATH.
    poppler = os.environ.get("AUTO_JOB_PDFTOPPM") or shutil.which("pdftoppm")
    bundled = Path.home() / ".cache/codex-runtimes/codex-primary-runtime/dependencies/native/poppler/Library/bin/pdftoppm.exe"
    if not poppler and bundled.exists():
        poppler = str(bundled)
    if not poppler:
        raise RuntimeError("pdftoppm is required for visual QA. No resume may be registered without page images.")
    subprocess.run([poppler, "-r", "110", "-png", str(pdf_path), str(output / "page")], check=True, timeout=60,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True)
    page_images = sorted(output.glob("page-*.png"), key=lambda path: int(path.stem.split("-")[-1]))
    if len(page_images) != len(page_texts):
        raise ValueError("Every page must be rendered.")
    images = []
    for number, path in enumerate(page_images, 1):
        name = f"page-{number}.png"
        if path.name != name:
            path.rename(output / name)
        images.append(name)
    links = [str(a.get_object().get("/A", {}).get("/URI", "")) for page in reader.pages for a in page.get("/Annots", [])]
    qa = {"pageCount": len(page_texts), "textExtractable": True, "publicationCount": publication_count, "pageImages": images,
          "links": links, "text": "\n\n".join(page_texts), "requiresVisualReview": True}
    (output / "qa.json").write_text(json.dumps(qa, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"pdfPath": str(pdf_path), "qaPath": str(output / "qa.json")}))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
