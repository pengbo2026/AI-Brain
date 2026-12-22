import json
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import PurePath
from urllib.parse import unquote

import pymupdf
from docx import Document
from openpyxl import load_workbook
from pptx import Presentation


HOST = "0.0.0.0"
PORT = 4174
MAX_FILE_BYTES = int(os.environ.get("PARSER_MAX_FILE_BYTES", 200 * 1024 * 1024))
MAX_TEXT_CHARACTERS = int(os.environ.get("PARSER_MAX_TEXT_CHARACTERS", 500_000))
PARSER_VERSION = "0.1.0"
SUPPORTED_EXTENSIONS = {".pdf", ".docx", ".xlsx", ".pptx"}


def clean_text(value):
    return re.sub(r"\n{3,}", "\n\n", value.replace("\x00", " ")).strip()


def parse_pdf(file_bytes):
    document = pymupdf.open(stream=file_bytes, filetype="pdf")
    sections = []
    empty_pages = []
    for page_number, page in enumerate(document, start=1):
        page_text = clean_text(page.get_text("text"))
        if page_text:
            sections.append(f"[第 {page_number} 页]\n{page_text}")
        else:
            empty_pages.append(page_number)
    document.close()
    text = "\n\n".join(sections)
    if not text:
        status = "needs_ocr"
        detail = "PDF 中没有可提取的文字，可能是扫描件，将调用图片 OCR 服务。"
    elif empty_pages:
        status = "partial"
        detail = f"部分页面没有可提取文字，页码：{', '.join(map(str, empty_pages))}。将对这些页面调用 OCR。"
    else:
        status = "ready"
        detail = None
    return {
        "text": text,
        "status": status,
        "detail": detail,
        "page_count": len(sections) + len(empty_pages),
        "empty_pages": empty_pages,
    }


def parse_docx(file_bytes):
    document = Document(BytesIO(file_bytes))
    sections = []
    for paragraph in document.paragraphs:
        value = clean_text(paragraph.text)
        if value:
            sections.append(value)
    for table_number, table in enumerate(document.tables, start=1):
        sections.append(f"[表格 {table_number}]")
        for row in table.rows:
            cells = [clean_text(cell.text).replace("\n", " / ") for cell in row.cells]
            sections.append("\t".join(cells))
    text = "\n\n".join(sections)
    return {"text": text, "status": "ready" if text else "empty", "detail": None, "paragraph_count": len(sections)}


def parse_xlsx(file_bytes):
    workbook = load_workbook(BytesIO(file_bytes), read_only=True, data_only=True)
    sections = []
    for sheet in workbook.worksheets:
        rows = []
        for row in sheet.iter_rows():
            values = []
            for cell in row:
                if cell.value is None:
                    continue
                value = clean_text(str(cell.value))
                if value:
                    values.append(f"{cell.coordinate}: {value}")
            if values:
                rows.append(" | ".join(values))
        if rows:
            sections.append(f"[工作表：{sheet.title}]\n" + "\n".join(rows))
    workbook.close()
    text = "\n\n".join(sections)
    return {"text": text, "status": "ready" if text else "empty", "detail": None, "sheet_count": len(sections)}


def parse_pptx(file_bytes):
    presentation = Presentation(BytesIO(file_bytes))
    sections = []
    for slide_number, slide in enumerate(presentation.slides, start=1):
        slide_parts = []
        for shape in slide.shapes:
            if getattr(shape, "has_text_frame", False):
                value = clean_text(shape.text)
                if value:
                    slide_parts.append(value)
            if getattr(shape, "has_table", False):
                for row in shape.table.rows:
                    slide_parts.append("\t".join(clean_text(cell.text) for cell in row.cells))
        if slide_parts:
            sections.append(f"[第 {slide_number} 张幻灯片]\n" + "\n".join(slide_parts))
    text = "\n\n".join(sections)
    return {"text": text, "status": "ready" if text else "empty", "detail": None, "slide_count": len(presentation.slides)}


PARSERS = {
    ".pdf": ("pymupdf", parse_pdf),
    ".docx": ("python-docx", parse_docx),
    ".xlsx": ("openpyxl", parse_xlsx),
    ".pptx": ("python-pptx", parse_pptx),
}


class ParserHandler(BaseHTTPRequestHandler):
    server_version = "AIInfraFileParser/0.1"

    def log_message(self, format_string, *args):
        # Keep request logs free of filenames and document contents.
        print(f"{self.log_date_time_string()} {self.command} {self.path.split('?')[0]}")

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.send_json(200, {
                "status": "ready",
                "service": "local-file-parser",
                "version": PARSER_VERSION,
                "formats": sorted(SUPPORTED_EXTENSIONS),
                "ocr_available": False,
                "transcription_available": False,
            })
            return
        self.send_json(404, {"error": "未找到解析服务接口。"})

    def do_POST(self):
        if self.path != "/parse":
            self.send_json(404, {"error": "未找到解析服务接口。"})
            return

        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length <= 0:
            self.send_json(400, {"error": "没有收到待解析的文件内容。"})
            return
        if content_length > MAX_FILE_BYTES:
            self.send_json(413, {"error": f"解析服务单个文件上限为 {MAX_FILE_BYTES // (1024 * 1024)} MB。"})
            return

        encoded_name = self.headers.get("X-File-Name", "file.bin")
        file_name = PurePath(unquote(encoded_name)).name
        extension = PurePath(file_name).suffix.lower()
        parser = PARSERS.get(extension)
        if not parser:
            self.send_json(415, {"error": f"解析服务暂不支持 {extension or '无扩展名'} 文件。"})
            return

        try:
            file_bytes = self.rfile.read(content_length)
            parser_name, parse_function = parser
            result = parse_function(file_bytes)
            text = result.pop("text")
            truncated = len(text) > MAX_TEXT_CHARACTERS
            if truncated:
                text = text[:MAX_TEXT_CHARACTERS]
                result["status"] = "partial"
                result["detail"] = "提取文字超过服务上限，已保留前 500,000 个字符。"
            self.send_json(200, {
                **result,
                "text": text,
                "truncated": truncated,
                "parser_name": parser_name,
                "parser_version": PARSER_VERSION,
                "media_type": self.headers.get("Content-Type", "application/octet-stream"),
            })
        except Exception as error:
            self.send_json(422, {
                "status": "failed",
                "error": f"文件解析失败：{type(error).__name__}",
                "parser_version": PARSER_VERSION,
            })


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), ParserHandler)
    print(f"Local file parser listening on {HOST}:{PORT}")
    server.serve_forever()
