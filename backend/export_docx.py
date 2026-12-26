"""把会话导出成 Word（.docx）文档。

- kind = "prompts"：只导出用户发送的提示词，按 1. 2. 3. 编号，编号使用标题样式。
- kind = "full"：导出完整问答（含 AI 回复），每段问答前用 "1. 2. 3." 标题标注，
  并在文首生成可点击的目录（内部超链接跳转到对应标题）。

只依赖标准库 + python-docx。
"""

from __future__ import annotations

import io
import re
from datetime import datetime

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

BODY_FONT = "微软雅黑"
CODE_FONT = "Consolas"
DARK = RGBColor(0x1F, 0x23, 0x28)
GRAY = RGBColor(0x6B, 0x72, 0x80)
LIGHT_GRAY = RGBColor(0x8A, 0x8F, 0x98)
LINK_BLUE = RGBColor(0x25, 0x63, 0xEB)
LABEL_BLUE = RGBColor(0x0F, 0x6B, 0x5C)

_INVALID_FILENAME = re.compile(r'[\\/:*?"<>|\r\n]+')

_INLINE_TOKEN = re.compile(
    r"(\*\*.+?\*\*|__.+?__|`[^`\n]+`|\[[^\]\n]*\]\([^)\n]+\)|\*[^*\n]+\*)"
)


# ---------------- 基础样式工具 ----------------


def _set_run_font(run, name: str, size: float | None = None, color: RGBColor | None = None):
    run.font.name = name
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.insert(0, rfonts)
    rfonts.set(qn("w:ascii"), name)
    rfonts.set(qn("w:hAnsi"), name)
    rfonts.set(qn("w:eastAsia"), name)
    if size is not None:
        run.font.size = Pt(size)
    if color is not None:
        run.font.color.rgb = color


def _shade_run(run, fill: str):
    rpr = run._element.get_or_add_rPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    rpr.append(shd)


def _shade_paragraph(paragraph, fill: str):
    ppr = paragraph._p.get_or_add_pPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    ppr.append(shd)


def _shade_cell(cell, fill: str):
    tcpr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    tcpr.append(shd)


def _add_internal_link(paragraph, text: str, anchor: str, size: float = 10.5):
    """段落里追加一个可点击的内部超链接（跳转到书签）。"""
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("w:anchor"), anchor)
    hyperlink.set(qn("w:history"), "1")
    run = OxmlElement("w:r")
    rpr = OxmlElement("w:rPr")
    rfonts = OxmlElement("w:rFonts")
    rfonts.set(qn("w:ascii"), BODY_FONT)
    rfonts.set(qn("w:hAnsi"), BODY_FONT)
    rfonts.set(qn("w:eastAsia"), BODY_FONT)
    rpr.append(rfonts)
    color = OxmlElement("w:color")
    color.set(qn("w:val"), "2563EB")
    rpr.append(color)
    sz = OxmlElement("w:sz")
    sz.set(qn("w:val"), str(int(size * 2)))
    rpr.append(sz)
    u = OxmlElement("w:u")
    u.set(qn("w:val"), "single")
    rpr.append(u)
    run.append(rpr)
    t = OxmlElement("w:t")
    t.set(qn("xml:space"), "preserve")
    t.text = text
    run.append(t)
    hyperlink.append(run)
    paragraph._p.append(hyperlink)


def _add_bookmark(paragraph, name: str, bookmark_id: int):
    """在段落外围包一个书签，供目录内部链接跳转。"""
    start = OxmlElement("w:bookmarkStart")
    start.set(qn("w:id"), str(bookmark_id))
    start.set(qn("w:name"), name)
    end = OxmlElement("w:bookmarkEnd")
    end.set(qn("w:id"), str(bookmark_id))
    ppr = paragraph._p.pPr
    if ppr is not None:
        ppr.addnext(start)
    else:
        paragraph._p.insert(0, start)
    paragraph._p.append(end)


# ---------------- 文档初始化 ----------------


def _setup_document(title: str) -> Document:
    doc = Document()

    sec = doc.sections[0]
    sec.left_margin = Cm(2.2)
    sec.right_margin = Cm(2.2)
    sec.top_margin = Cm(2.2)
    sec.bottom_margin = Cm(2.2)

    normal = doc.styles["Normal"]
    normal.font.name = BODY_FONT
    normal.font.size = Pt(10.5)
    normal.font.color.rgb = DARK
    rpr = normal.element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.insert(0, rfonts)
    for attr in ("w:ascii", "w:hAnsi", "w:eastAsia"):
        rfonts.set(qn(attr), BODY_FONT)
    normal.paragraph_format.line_spacing = 1.45
    normal.paragraph_format.space_after = Pt(6)

    h1 = doc.styles["Heading 1"]
    h1.font.name = BODY_FONT
    h1.font.size = Pt(15)
    h1.font.bold = True
    h1.font.color.rgb = DARK
    h1_rpr = h1.element.get_or_add_rPr()
    h1_rfonts = h1_rpr.find(qn("w:rFonts"))
    if h1_rfonts is None:
        h1_rfonts = OxmlElement("w:rFonts")
        h1_rpr.insert(0, h1_rfonts)
    for attr in ("w:ascii", "w:hAnsi", "w:eastAsia"):
        h1_rfonts.set(qn(attr), BODY_FONT)
    h1.paragraph_format.space_before = Pt(18)
    h1.paragraph_format.space_after = Pt(6)
    h1.paragraph_format.keep_with_next = True
    h1.paragraph_format.line_spacing = 1.3

    title_style = doc.styles["Title"]
    title_style.font.name = BODY_FONT
    title_style.font.size = Pt(22)
    title_style.font.bold = True
    title_style.font.color.rgb = DARK
    t_rpr = title_style.element.get_or_add_rPr()
    t_rfonts = t_rpr.find(qn("w:rFonts"))
    if t_rfonts is None:
        t_rfonts = OxmlElement("w:rFonts")
        t_rpr.insert(0, t_rfonts)
    for attr in ("w:ascii", "w:hAnsi", "w:eastAsia"):
        t_rfonts.set(qn(attr), BODY_FONT)

    doc.core_properties.title = title
    doc.core_properties.author = "小波聊天"
    return doc


def _format_time(iso: str) -> str:
    try:
        dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
        return dt.strftime("%Y-%m-%d %H:%M")
    except Exception:  # noqa: BLE001
        return iso or ""


def _snippet(text: str, limit: int = 30) -> str:
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        line = re.sub(r"^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)", "", line)
        line = line.replace("**", "").replace("__", "").replace("`", "")
        line = re.sub(r"\s+", " ", line).strip()
        if line:
            return line if len(line) <= limit else line[:limit].rstrip() + "…"
    return "（空白内容）"


# ---------------- 文本 / Markdown 渲染 ----------------


def _add_run(paragraph, text: str, *, bold=False, italic=False, size=None, color=None, font=None, shade=None):
    if not text:
        return
    run = paragraph.add_run(text)
    if bold:
        run.bold = True
    if italic:
        run.italic = True
    _set_run_font(run, font or BODY_FONT, size=size, color=color)
    if shade:
        _shade_run(run, shade)


def _add_inline(paragraph, text: str, *, size: float | None = None, color: RGBColor | None = None, bold: bool = False):
    """解析 **粗体** / *斜体* / `行内代码` / [文字](链接)，写入段落。"""
    if not text:
        return
    parts = _INLINE_TOKEN.split(text)
    for part in parts:
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            _add_run(paragraph, part[2:-2], size=size, color=color, bold=True)
        elif part.startswith("__") and part.endswith("__") and len(part) > 4:
            _add_run(paragraph, part[2:-2], size=size, color=color, bold=True)
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            _add_run(paragraph, part[1:-1], size=(size or 10.5) - 0.5, color=color, font=CODE_FONT, shade="F3F4F6")
        elif part.startswith("[") and "](" in part and part.endswith(")"):
            close = part.index("](")
            label = part[1:close]
            url = part[close + 2 : -1]
            _add_run(paragraph, label or url, size=size, color=color, bold=bold)
            if url and url != label:
                _add_run(paragraph, f"（{url}）", size=(size or 10.5) - 1, color=LIGHT_GRAY)
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            _add_run(paragraph, part[1:-1], size=size, color=color, italic=True, bold=bold)
        else:
            _add_run(paragraph, part, size=size, color=color, bold=bold)


def _add_plain_text(doc: Document, text: str):
    """用户提示词：原样保留换行与空行，不解析 Markdown。"""
    content = (text or "").replace("\r\n", "\n").replace("\r", "\n").strip("\n")
    if not content.strip():
        p = doc.add_paragraph()
        _add_run(p, "（空白内容）", size=10, color=LIGHT_GRAY, italic=True)
        return
    groups = re.split(r"\n\s*\n", content)
    for group in groups:
        p = doc.add_paragraph()
        lines = group.split("\n")
        for idx, line in enumerate(lines):
            if idx:
                p.add_run().add_break()
            _add_run(p, line)


def _is_table_separator(line: str) -> bool:
    stripped = line.strip()
    if "|" not in stripped or "-" not in stripped:
        return False
    cells = _split_table_row(stripped)
    return bool(cells) and all(re.fullmatch(r":?-{2,}:?", c.replace(" ", "")) for c in cells if c)


def _split_table_row(line: str) -> list[str]:
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    return [c.strip() for c in s.split("|")]


def _add_table(doc: Document, rows: list[list[str]], header: bool):
    ncols = max(len(r) for r in rows)
    table = doc.add_table(rows=0, cols=ncols)
    try:
        table.style = "Table Grid"
    except Exception:  # noqa: BLE001
        pass
    table.autofit = True
    for r_idx, row in enumerate(rows):
        cells = table.add_row().cells
        for c_idx in range(ncols):
            cell = cells[c_idx]
            text = row[c_idx] if c_idx < len(row) else ""
            p = cell.paragraphs[0]
            p.paragraph_format.space_after = Pt(0)
            p.paragraph_format.line_spacing = 1.25
            _add_inline(p, text, size=9.5, bold=(header and r_idx == 0))
            if header and r_idx == 0:
                _shade_cell(cell, "F3F4F6")
    spacer = doc.add_paragraph()
    spacer.paragraph_format.space_after = Pt(2)
    spacer.paragraph_format.line_spacing = 1.0
    for run in spacer.runs:
        pass


def _add_code_block(doc: Document, lines: list[str]):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Pt(10)
    p.paragraph_format.space_before = Pt(2)
    p.paragraph_format.space_after = Pt(8)
    p.paragraph_format.line_spacing = 1.25
    _shade_paragraph(p, "F6F8FA")
    if not lines:
        lines = [""]
    for idx, line in enumerate(lines):
        if idx:
            p.add_run().add_break()
        run = p.add_run(line if line else " ")
        _set_run_font(run, CODE_FONT, size=9, color=RGBColor(0x24, 0x29, 0x2E))


def _add_markdown(doc: Document, text: str):
    """AI 回复：做轻量 Markdown 渲染（标题、列表、引用、代码块、表格、粗体等）。"""
    content = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    if not content.strip():
        p = doc.add_paragraph()
        _add_run(p, "（无内容）", size=10, color=LIGHT_GRAY, italic=True)
        return

    lines = content.split("\n")
    i = 0
    buf: list[str] = []

    def flush_buf():
        nonlocal buf
        if not buf:
            return
        p = doc.add_paragraph()
        for idx, line in enumerate(buf):
            if idx:
                p.add_run().add_break()
            _add_inline(p, line)
        buf = []

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        # 代码块
        if stripped.startswith("```"):
            flush_buf()
            code_lines: list[str] = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            i += 1
            _add_code_block(doc, code_lines)
            continue

        if not stripped:
            flush_buf()
            i += 1
            continue

        # 表格：表头 + 分隔行 + 若干行
        if (
            "|" in stripped
            and i + 1 < len(lines)
            and _is_table_separator(lines[i + 1])
        ):
            flush_buf()
            rows = [_split_table_row(lines[i])]
            i += 2
            while i < len(lines) and "|" in lines[i].strip() and lines[i].strip():
                rows.append(_split_table_row(lines[i]))
                i += 1
            _add_table(doc, rows, header=True)
            continue

        # 分割线
        if re.fullmatch(r"(?:-{3,}|\*{3,}|_{3,})", stripped):
            flush_buf()
            i += 1
            continue

        # Markdown 标题（不占用 Word 标题样式，避免混进问答目录）
        m = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if m:
            flush_buf()
            level = len(m.group(1))
            heading_text = re.sub(r"\s+#+\s*$", "", m.group(2)).strip()
            p = doc.add_paragraph()
            p.paragraph_format.space_before = Pt(10 if level <= 2 else 6)
            p.paragraph_format.space_after = Pt(4)
            p.paragraph_format.keep_with_next = True
            size = {1: 14, 2: 13, 3: 12}.get(level, 11)
            _add_inline(p, heading_text, size=size, bold=True, color=DARK)
            i += 1
            continue

        # 引用
        if stripped.startswith(">"):
            flush_buf()
            quote_text = re.sub(r"^>\s?", "", stripped)
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(14)
            p.paragraph_format.space_after = Pt(4)
            _add_inline(p, quote_text, size=10, color=GRAY)
            i += 1
            continue

        # 无序列表
        m = re.match(r"^(\s*)[-*+]\s+(.*)$", line)
        if m:
            flush_buf()
            indent_level = len(m.group(1).replace("\t", "  ")) // 2
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(14 + indent_level * 14)
            p.paragraph_format.space_after = Pt(3)
            p.paragraph_format.line_spacing = 1.35
            _add_run(p, "• ", color=GRAY)
            _add_inline(p, m.group(2))
            i += 1
            continue

        # 有序列表
        m = re.match(r"^(\s*)(\d+[.)])\s+(.*)$", line)
        if m:
            flush_buf()
            indent_level = len(m.group(1).replace("\t", "  ")) // 2
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(14 + indent_level * 14)
            p.paragraph_format.space_after = Pt(3)
            p.paragraph_format.line_spacing = 1.35
            _add_run(p, f"{m.group(2)} ", color=GRAY)
            _add_inline(p, m.group(3))
            i += 1
            continue

        buf.append(line.rstrip())
        i += 1

    flush_buf()


# ---------------- 结构组装 ----------------


def _build_items(messages: list[dict], prompts_only: bool) -> list[dict]:
    """把消息整理成条目：prompts_only 只取用户消息；否则按问答配对并保留孤立消息。"""
    if prompts_only:
        return [
            {"question": m.get("content", ""), "answers": []}
            for m in messages
            if m.get("role") == "user"
        ]

    items: list[dict] = []
    for m in messages:
        role = m.get("role")
        content = m.get("content", "")
        if role == "user":
            items.append({"question": content, "answers": []})
        else:
            if items and items[-1]["question"] is not None and not items[-1]["answers"]:
                items[-1]["answers"].append(content)
            else:
                items.append({"question": None, "answers": [content]})
    return items


def _add_meta_line(doc: Document, text: str):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(14)
    _add_run(p, text, size=9.5, color=GRAY)


def _add_toc(doc: Document, entries: list[tuple[str, str]]):
    """在正文前生成「目录」：每条都是可点击的内部超链接。"""
    if not entries:
        return
    label = doc.add_paragraph()
    label.paragraph_format.space_before = Pt(4)
    label.paragraph_format.space_after = Pt(6)
    label.paragraph_format.keep_with_next = True
    _add_run(label, "目录", size=13, bold=True, color=DARK)

    for idx, (text, anchor) in enumerate(entries, start=1):
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(3)
        p.paragraph_format.line_spacing = 1.35
        _add_internal_link(p, f"{idx}. {text}", anchor)

    doc.add_page_break()


def _sanitize_filename(name: str) -> str:
    cleaned = _INVALID_FILENAME.sub("_", (name or "").strip()).strip(" .")
    return cleaned[:60] or "未命名对话"


def build_export(conv: dict, kind: str) -> tuple[bytes, str]:
    """生成导出的 docx 字节内容与建议文件名。"""
    title = (conv.get("title") or "未命名对话").strip() or "未命名对话"
    messages = conv.get("messages") or []
    prompts_only = kind == "prompts"
    items = _build_items(messages, prompts_only)

    doc_title = f"《{title}》{'提示词汇总' if prompts_only else '完整对话记录'}"
    doc = _setup_document(doc_title)

    heading = doc.add_paragraph(style="Title")
    heading.paragraph_format.space_after = Pt(4)
    heading.add_run(doc_title)

    now_text = datetime.now().strftime("%Y-%m-%d %H:%M")
    updated = _format_time(conv.get("updatedAt", ""))
    if prompts_only:
        meta = f"共 {len(items)} 条提示词 ｜ 原对话最近更新：{updated or '—'} ｜ 导出时间：{now_text}"
    else:
        meta = f"共 {len(items)} 段问答 ｜ 原对话最近更新：{updated or '—'} ｜ 导出时间：{now_text}"
    _add_meta_line(doc, meta)

    if not items:
        p = doc.add_paragraph()
        _add_run(
            p,
            "这条对话还没有可以导出的内容。" if prompts_only else "这条对话还没有消息。",
            color=GRAY,
        )
        buf = io.BytesIO()
        doc.save(buf)
        suffix = "提示词" if prompts_only else "完整对话"
        return buf.getvalue(), f"{_sanitize_filename(title)}-{suffix}.docx"

    # 先生成标题文本与书签，再生成目录，最后写正文
    anchors: list[str] = [f"_TocQA{idx}" for idx in range(1, len(items) + 1)]
    toc_texts = [
        _snippet(
            (item["question"] if item["question"] is not None else "")
            or (item["answers"][0] if item["answers"] else "")
        )
        for item in items
    ]
    _add_toc(doc, list(zip(toc_texts, anchors)))

    for idx, (item, anchor) in enumerate(zip(items, anchors), start=1):
        question = item["question"]
        answers = item["answers"]
        heading_text = f"{idx}. {toc_texts[idx - 1]}"
        h = doc.add_heading(level=1)
        h.add_run(heading_text)
        _add_bookmark(h, anchor, 1000 + idx)

        if prompts_only:
            _add_plain_text(doc, question or "")
            continue

        # 完整对话：用户提问 + AI 回答
        q_label = doc.add_paragraph()
        q_label.paragraph_format.space_after = Pt(2)
        q_label.paragraph_format.keep_with_next = True
        _add_run(q_label, "用户提问", size=9.5, bold=True, color=LABEL_BLUE)
        if question is None:
            p = doc.add_paragraph()
            _add_run(p, "（此条没有对应的提问，可能是被单独删除后的回复）", size=10, color=LIGHT_GRAY, italic=True)
        else:
            _add_plain_text(doc, question)

        a_label = doc.add_paragraph()
        a_label.paragraph_format.space_before = Pt(6)
        a_label.paragraph_format.space_after = Pt(2)
        a_label.paragraph_format.keep_with_next = True
        _add_run(a_label, "AI 回答", size=9.5, bold=True, color=LABEL_BLUE)
        if not answers:
            p = doc.add_paragraph()
            _add_run(p, "（这条提问还没有收到回复）", size=10, color=LIGHT_GRAY, italic=True)
        else:
            for a_idx, answer in enumerate(answers):
                if a_idx:
                    sep = doc.add_paragraph()
                    sep.paragraph_format.space_after = Pt(4)
                    _add_run(sep, "— — —", size=9, color=LIGHT_GRAY)
                _add_markdown(doc, answer)

    buf = io.BytesIO()
    doc.save(buf)
    suffix = "提示词" if prompts_only else "完整对话"
    return buf.getvalue(), f"{_sanitize_filename(title)}-{suffix}.docx"
