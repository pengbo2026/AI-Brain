import unittest
import json
from io import BytesIO
from http.server import ThreadingHTTPServer
from threading import Thread
from urllib.request import Request, urlopen
from urllib.parse import quote

import pymupdf
from docx import Document
from openpyxl import Workbook
from pptx import Presentation
from pptx.util import Inches

from server import ParserHandler, parse_docx, parse_pdf, parse_pptx, parse_xlsx


class FileParserTests(unittest.TestCase):
    def test_http_parser_endpoint_returns_text_and_parser_metadata(self):
        document = Document()
        document.add_paragraph("Local file parser endpoint")
        output = BytesIO()
        document.save(output)

        server = ThreadingHTTPServer(("127.0.0.1", 0), ParserHandler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        request = Request(
            f"http://127.0.0.1:{server.server_port}/parse",
            data=output.getvalue(),
            headers={
                "Content-Type": "application/octet-stream",
                "X-File-Name": quote("测试文档.docx"),
            },
            method="POST",
        )
        with urlopen(request) as response:
            result = json.load(response)

        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["parser_name"], "python-docx")
        self.assertIn("Local file parser endpoint", result["text"])

    def test_pdf_text_keeps_page_location(self):
        document = pymupdf.open()
        page = document.new_page()
        page.insert_text((72, 72), "Invoice total 125 dollars")
        file_bytes = document.tobytes()
        document.close()

        result = parse_pdf(file_bytes)

        self.assertEqual(result["status"], "ready")
        self.assertIn("[第 1 页]", result["text"])
        self.assertIn("Invoice total 125 dollars", result["text"])

    def test_scanned_pdf_requests_ocr(self):
        document = pymupdf.open()
        document.new_page()
        file_bytes = document.tobytes()
        document.close()

        result = parse_pdf(file_bytes)

        self.assertEqual(result["status"], "needs_ocr")
        self.assertEqual(result["text"], "")
        self.assertEqual(result["empty_pages"], [1])

    def test_docx_text_includes_tables(self):
        document = Document()
        document.add_paragraph("Project acceptance criteria")
        table = document.add_table(rows=1, cols=2)
        table.cell(0, 0).text = "Owner"
        table.cell(0, 1).text = "Approval"
        output = BytesIO()
        document.save(output)

        result = parse_docx(output.getvalue())

        self.assertEqual(result["status"], "ready")
        self.assertIn("Project acceptance criteria", result["text"])
        self.assertIn("Owner\tApproval", result["text"])

    def test_xlsx_text_keeps_sheet_and_cell_location(self):
        workbook = Workbook()
        sheet = workbook.active
        sheet.title = "Budget"
        sheet["A1"] = "Total"
        sheet["B1"] = 42
        output = BytesIO()
        workbook.save(output)

        result = parse_xlsx(output.getvalue())

        self.assertEqual(result["status"], "ready")
        self.assertIn("[工作表：Budget]", result["text"])
        self.assertIn("A1: Total", result["text"])
        self.assertIn("B1: 42", result["text"])

    def test_pptx_text_keeps_slide_location(self):
        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[6])
        shape = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(5), Inches(1))
        shape.text = "Quarterly review"
        output = BytesIO()
        presentation.save(output)

        result = parse_pptx(output.getvalue())

        self.assertEqual(result["status"], "ready")
        self.assertIn("[第 1 张幻灯片]", result["text"])
        self.assertIn("Quarterly review", result["text"])


if __name__ == "__main__":
    unittest.main()
