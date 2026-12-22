const parserBaseUrl = (process.env.FILE_PARSER_BASE_URL || 'http://127.0.0.1:4174').replace(/\/$/, '');
const ocrBaseUrl = (process.env.IMAGE_OCR_BASE_URL || 'http://127.0.0.1:4175').replace(/\/$/, '');
const transcriberBaseUrl = (process.env.MEDIA_TRANSCRIBER_BASE_URL || 'http://127.0.0.1:4176').replace(/\/$/, '');
const parserTimeoutMs = 20 * 60 * 1000;
const parserSupportedExtensions = new Set(['.pdf', '.docx', '.xlsx', '.pptx']);
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.tif', '.tiff', '.webp']);
const audioExtensions = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma']);
const videoExtensions = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v']);

export function fileParserSupports(extension) {
  return parserSupportedExtensions.has(extension.toLowerCase());
}

export async function getFileParserStatus() {
  try {
    const response = await fetch(`${parserBaseUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) throw new Error(`File parser returned ${response.status}`);
    return await response.json();
  } catch {
    return {
      status: 'unavailable',
      service: 'local-file-parser',
      formats: [...parserSupportedExtensions],
      ocr_available: false,
      transcription_available: false,
    };
  }
}

async function postMediaRequest(baseUrl, endpoint, fileName, fileBytes, extraHeaders = {}) {
  try {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(fileName),
        ...extraHeaders,
      },
      body: fileBytes,
      signal: AbortSignal.timeout(parserTimeoutMs),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        text: '',
        status: response.status === 413 ? 'too_large' : response.status === 415 ? 'unsupported_format' : 'failed',
        detail: result.error || `解析服务返回状态 ${response.status}。`,
        parser_name: endpoint === '/ocr' ? 'rapidocr-onnxruntime' : endpoint === '/transcribe' ? 'faster-whisper' : 'ai-infra-file-parser',
        parser_version: result.parser_version || null,
      };
    }
    return result;
  } catch (error) {
    return {
      text: '',
      status: 'parser_unavailable',
      detail: `本机文件解析服务当前不可用。${error.name === 'TimeoutError' ? '解析等待超时。' : ''}`,
      parser_name: endpoint === '/ocr' ? 'rapidocr-onnxruntime' : endpoint === '/transcribe' ? 'faster-whisper' : 'ai-infra-file-parser',
      parser_version: null,
    };
  }
}

export async function parseDocumentFile(fileName, fileBytes) {
  return postMediaRequest(parserBaseUrl, '/parse', fileName, fileBytes);
}

export async function runImageOCR(fileName, fileBytes, pageNumbers = undefined) {
  const headers = pageNumbers?.length ? { 'x-pages': JSON.stringify(pageNumbers) } : {};
  return postMediaRequest(ocrBaseUrl, '/ocr', fileName, fileBytes, headers);
}

export async function transcribeMedia(fileName, fileBytes, language = undefined) {
  const headers = language ? { 'x-language': language } : {};
  return postMediaRequest(transcriberBaseUrl, '/transcribe', fileName, fileBytes, headers);
}

export async function getMediaProcessingStatus() {
  const [ocr, transcription] = await Promise.all([
    fetch(`${ocrBaseUrl}/health`, { signal: AbortSignal.timeout(1500) })
      .then((response) => response.ok ? response.json() : Promise.reject())
      .catch(() => ({ status: 'unavailable', service: 'local-image-ocr', formats: [...imageExtensions, '.pdf'], model_loaded: false })),
    fetch(`${transcriberBaseUrl}/health`, { signal: AbortSignal.timeout(1500) })
      .then((response) => response.ok ? response.json() : Promise.reject())
      .catch(() => ({ status: 'unavailable', service: 'local-media-transcriber', audio_formats: [...audioExtensions], video_formats: [...videoExtensions], model_loaded: false })),
  ]);
  return { status: ocr.status === 'ready' && transcription.status === 'ready' ? 'ready' : 'unavailable', ocr, transcription };
}

export function mediaProcessingSupports(extension) {
  const normalized = extension.toLowerCase();
  return imageExtensions.has(normalized) || audioExtensions.has(normalized) || videoExtensions.has(normalized);
}
