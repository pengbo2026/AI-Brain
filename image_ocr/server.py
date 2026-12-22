import json
import os
import re
import shutil
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

import pymupdf
import rapidocr_onnxruntime
from rapidocr_onnxruntime import RapidOCR


HOST = "0.0.0.0"
PORT = 4175
MAX_FILE_BYTES = int(os.environ.get("OCR_MAX_FILE_BYTES", 200 * 1024 * 1024))
MAX_PAGES = int(os.environ.get("OCR_MAX_PAGES", 300))
MAX_TEXT_CHARACTERS = int(os.environ.get("OCR_MAX_TEXT_CHARACTERS", 500_000))
PARSER_VERSION = "0.1.0"
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tif", ".tiff", ".webp"}
OCR_MODEL = None
OCR_LOCK = threading.Lock()
MODEL_DIRECTORY = Path(os.environ.get("OCR_MODEL_DIRECTORY", "/models/rapidocr"))
MODEL_FILES = {
    "ch_PP-OCRv4_det_infer.onnx",
    "ch_PP-OCRv4_rec_infer.onnx",
    "ch_ppocr_mobile_v2.0_cls_infer.onnx",
}


def clean_text(value):
    return re.sub(r"\s+", " ", str(value or "")).strip()


def get_ocr_model():
    global OCR_MODEL
    if OCR_MODEL is None:
        with OCR_LOCK:
            if OCR_MODEL is None:
                MODEL_DIRECTORY.mkdir(parents=True, exist_ok=True)
                bundled_models = Path(rapidocr_onnxruntime.__file__).parent / "models"
                for model_file in MODEL_FILES:
                    destination = MODEL_DIRECTORY / model_file
                    if not destination.exists():
                        shutil.copy2(bundled_models / model_file, destination)
                template = (Path(rapidocr_onnxruntime.__file__).parent / "config.yaml").read_text(encoding="utf-8")
                for model_file in MODEL_FILES:
                    template = template.replace(f"models/{model_file}", str(MODEL_DIRECTORY / model_file))
                config_path = MODEL_DIRECTORY / "config.yaml"
                config_path.write_text(template, encoding="utf-8")
                OCR_MODEL = RapidOCR(config_path=str(config_path))
    return OCR_MODEL


def lines_from_result(result):
    lines = []
    for item in result or []:
        if not isinstance(item, (list, tuple)) or len(item) < 2:
            continue
        polygon, text = item[0], item[1]
        normalized = clean_text(text)
        if not normalized:
            continue
        if hasattr(polygon, "tolist"):
            polygon = polygon.tolist()
        score = item[2] if len(item) > 2 else None
        lines.append({"text": normalized, "confidence": float(score) if score is not None else None, "polygon": polygon})
    return lines


def recognize_file(file_bytes, file_name, selected_pages=None):
    extension = Path(file_name).suffix.lower()
    if extension not in IMAGE_EXTENSIONS and extension != ".pdf":
        raise ValueError(f"OCR 暂不支持 {extension or '无扩展名'} 文件。")

    page_inputs = []
    empty_pages = []
    if extension == ".pdf":
        document = pymupdf.open(stream=file_bytes, filetype="pdf")
        page_count = document.page_count
        if selected_pages is None and page_count > MAX_PAGES:
            document.close()
            raise OverflowError(f"PDF 共 {page_count} 页，OCR 服务单次最多处理 {MAX_PAGES} 页。")
        if selected_pages is None:
            page_numbers = list(range(1, page_count + 1))
        else:
            page_numbers = sorted({int(page) for page in selected_pages if 1 <= int(page) <= page_count})
        if len(page_numbers) > MAX_PAGES:
            document.close()
            raise OverflowError(f"本次请求选择了 {len(page_numbers)} 页，OCR 服务单次最多处理 {MAX_PAGES} 页。")
        for page_number in page_numbers:
            page = document.load_page(page_number - 1)
            pixmap = page.get_pixmap(matrix=pymupdf.Matrix(2, 2), alpha=False)
            page_inputs.append((page_number, pixmap.tobytes("png")))
        document.close()
    else:
        page_count = 1
        page_inputs.append((1, file_bytes))

    ocr = get_ocr_model()
    sections = []
    evidence = []
    for page_number, page_bytes in page_inputs:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as temporary:
            temporary.write(page_bytes)
            temporary_path = temporary.name
        try:
            predictions, _ = ocr(temporary_path)
            page_lines = lines_from_result(predictions)
        finally:
            Path(temporary_path).unlink(missing_ok=True)

        page_text = "\n".join(line["text"] for line in page_lines)
        if not page_text:
            empty_pages.append(page_number)
            continue
        sections.append(f"[第 {page_number} 页 OCR]\n{page_text}")
        for line in page_lines:
            evidence.append({"page": page_number, **line})

    text = "\n\n".join(sections)
    if not text:
        status = "failed"
        detail = "OCR 没有识别出文字。原件已保留，建议检查清晰度或调整方向后重试。"
    elif empty_pages:
        status = "partial"
        detail = f"部分页面没有识别出文字，页码：{', '.join(map(str, empty_pages))}。"
    else:
        status = "ready"
        detail = None
    truncated = len(text) > MAX_TEXT_CHARACTERS
    if truncated:
        text = text[:MAX_TEXT_CHARACTERS]
        status = "partial"
        detail = "OCR 文字超过服务上限，已保留前 500,000 个字符。"
    return {
        "text": text,
        "status": status,
        "detail": detail,
        "page_count": page_count,
        "processed_pages": len(page_inputs),
        "empty_pages": empty_pages,
        "lines": evidence,
        "truncated": truncated,
        "parser_name": "rapidocr-onnxruntime",
        "parser_version": PARSER_VERSION,
        "language": "ch",
        "device": "cpu",
    }


class OCRHandler(BaseHTTPRequestHandler):
    server_version = "AIInfraImageOCR/0.1"

    def log_message(self, format_string, *args):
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
                "service": "local-image-ocr",
                "version": PARSER_VERSION,
                "formats": sorted(IMAGE_EXTENSIONS | {".pdf"}),
                "language": "ch",
                "device": "cpu",
                "engine": "rapidocr-onnxruntime",
                "model_loaded": OCR_MODEL is not None,
            })
            return
        self.send_json(404, {"error": "未找到 OCR 接口。"})

    def do_POST(self):
        if self.path != "/ocr":
            self.send_json(404, {"error": "未找到 OCR 接口。"})
            return
        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length <= 0:
            self.send_json(400, {"error": "没有收到待识别的文件。"})
            return
        if content_length > MAX_FILE_BYTES:
            self.send_json(413, {"error": f"OCR 服务单个文件上限为 {MAX_FILE_BYTES // (1024 * 1024)} MB。"})
            return
        encoded_name = self.headers.get("X-File-Name", "image.bin")
        file_name = Path(unquote(encoded_name)).name
        pages_header = self.headers.get("X-Pages")
        try:
            selected_pages = json.loads(pages_header) if pages_header else None
            if selected_pages is not None and not isinstance(selected_pages, list):
                raise ValueError("页码参数格式无效。")
            result = recognize_file(self.rfile.read(content_length), file_name, selected_pages)
            self.send_json(200, result)
        except OverflowError as error:
            self.send_json(413, {"status": "failed", "error": str(error), "parser_version": PARSER_VERSION})
        except ValueError as error:
            self.send_json(415, {"status": "unsupported_format", "error": str(error), "parser_version": PARSER_VERSION})
        except Exception as error:
            print(f"OCR processing failed: {type(error).__name__}: {error}", flush=True)
            self.send_json(422, {
                "status": "failed",
                "error": f"OCR 处理失败：{type(error).__name__}",
                "parser_version": PARSER_VERSION,
            })


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, PORT), OCRHandler).serve_forever()
