import json
import os
import re
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

from faster_whisper import WhisperModel


HOST = "0.0.0.0"
PORT = 4176
MAX_FILE_BYTES = int(os.environ.get("TRANSCRIBER_MAX_FILE_BYTES", 200 * 1024 * 1024))
MAX_DURATION_SECONDS = int(os.environ.get("TRANSCRIBER_MAX_DURATION_SECONDS", 4 * 60 * 60))
MAX_TEXT_CHARACTERS = int(os.environ.get("TRANSCRIBER_MAX_TEXT_CHARACTERS", 500_000))
MODEL_NAME = os.environ.get("TRANSCRIBER_MODEL", "small")
DEVICE = os.environ.get("TRANSCRIBER_DEVICE", "cpu")
COMPUTE_TYPE = os.environ.get("TRANSCRIBER_COMPUTE_TYPE", "int8")
PARSER_VERSION = "0.1.0"
AUDIO_EXTENSIONS = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".wma"}
VIDEO_EXTENSIONS = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"}
MODEL = None
MODEL_LOCK = threading.Lock()
TRANSCRIPTION_LOCK = threading.Lock()


def clean_text(value):
    return re.sub(r"\s+", " ", str(value or "")).strip()


def get_model():
    global MODEL
    if MODEL is None:
        with MODEL_LOCK:
            if MODEL is None:
                MODEL = WhisperModel(MODEL_NAME, device=DEVICE, compute_type=COMPUTE_TYPE, download_root="/models/whisper")
    return MODEL


def timecode(seconds):
    milliseconds = round(max(0.0, seconds) * 1000)
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    whole_seconds, fraction = divmod(remainder, 1000)
    return f"{hours:02}:{minutes:02}:{whole_seconds:02}.{fraction:03}"


def transcribe_media(file_bytes, file_name, requested_language=None):
    extension = Path(file_name).suffix.lower()
    if extension not in AUDIO_EXTENSIONS | VIDEO_EXTENSIONS:
        raise ValueError(f"转写服务暂不支持 {extension or '无扩展名'} 文件。")

    with tempfile.TemporaryDirectory(prefix="ai-infra-transcribe-") as temporary_directory:
        source_path = Path(temporary_directory) / f"source{extension}"
        audio_path = source_path
        source_path.write_bytes(file_bytes)

        if extension in VIDEO_EXTENSIONS:
            audio_path = Path(temporary_directory) / "audio.wav"
            result = subprocess.run(
                [
                    "ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(source_path),
                    "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", str(audio_path),
                ],
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
            if result.returncode != 0 or not audio_path.exists():
                raise RuntimeError("无法从视频中提取音轨。")

        duration_result = subprocess.run(
            [
                "ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1", str(audio_path),
            ],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        duration = float(duration_result.stdout.strip()) if duration_result.returncode == 0 and duration_result.stdout.strip() else 0.0
        if duration and duration > MAX_DURATION_SECONDS:
            raise OverflowError(f"媒体时长 {int(duration)} 秒，转写服务单次上限为 {MAX_DURATION_SECONDS} 秒。")

        with TRANSCRIPTION_LOCK:
            model = get_model()
            segments, information = model.transcribe(
                str(audio_path),
                language=requested_language or None,
                vad_filter=True,
                beam_size=5,
            )
            transcript_segments = []
            for segment in segments:
                text = clean_text(segment.text)
                if not text:
                    continue
                transcript_segments.append({
                    "start": round(float(segment.start), 3),
                    "end": round(float(segment.end), 3),
                    "text": text,
                })

    transcript = "\n".join(
        f"[{timecode(segment['start'])} --> {timecode(segment['end'])}] {segment['text']}"
        for segment in transcript_segments
    )
    truncated = len(transcript) > MAX_TEXT_CHARACTERS
    if truncated:
        transcript = transcript[:MAX_TEXT_CHARACTERS]
        status = "partial"
        detail = "转写文本超过服务上限，已保留前 500,000 个字符。"
    elif transcript:
        status = "ready"
        detail = None
    else:
        status = "no_speech"
        detail = "没有识别到清晰语音。原件仍已保留。"

    return {
        "text": transcript,
        "segments": transcript_segments,
        "status": status,
        "detail": detail,
        "duration_seconds": round(duration, 3) if duration else None,
        "language": information.language,
        "language_probability": round(float(information.language_probability), 4),
        "parser_name": "faster-whisper",
        "parser_version": PARSER_VERSION,
        "model": MODEL_NAME,
        "device": DEVICE,
        "compute_type": COMPUTE_TYPE,
        "truncated": truncated,
    }


class TranscriberHandler(BaseHTTPRequestHandler):
    server_version = "AIInfraMediaTranscriber/0.1"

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
                "service": "local-media-transcriber",
                "version": PARSER_VERSION,
                "audio_formats": sorted(AUDIO_EXTENSIONS),
                "video_formats": sorted(VIDEO_EXTENSIONS),
                "model": MODEL_NAME,
                "device": DEVICE,
                "compute_type": COMPUTE_TYPE,
                "model_loaded": MODEL is not None,
            })
            return
        self.send_json(404, {"error": "未找到转写接口。"})

    def do_POST(self):
        if self.path != "/transcribe":
            self.send_json(404, {"error": "未找到转写接口。"})
            return
        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length <= 0:
            self.send_json(400, {"error": "没有收到待转写的媒体文件。"})
            return
        if content_length > MAX_FILE_BYTES:
            self.send_json(413, {"error": f"转写服务单个文件上限为 {MAX_FILE_BYTES // (1024 * 1024)} MB。"})
            return
        file_name = Path(unquote(self.headers.get("X-File-Name", "media.bin"))).name
        requested_language = self.headers.get("X-Language")
        try:
            result = transcribe_media(self.rfile.read(content_length), file_name, requested_language)
            self.send_json(200, result)
        except OverflowError as error:
            self.send_json(413, {"status": "failed", "error": str(error), "parser_version": PARSER_VERSION})
        except ValueError as error:
            self.send_json(415, {"status": "unsupported_format", "error": str(error), "parser_version": PARSER_VERSION})
        except Exception as error:
            print(f"Media transcription failed: {type(error).__name__}: {error}", flush=True)
            self.send_json(422, {
                "status": "failed",
                "error": f"媒体转写失败：{type(error).__name__}",
                "parser_version": PARSER_VERSION,
            })


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, PORT), TranscriberHandler).serve_forever()
