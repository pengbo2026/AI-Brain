import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const textContentTypes = new Set(['input_text', 'output_text', 'text']);

function textFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && textContentTypes.has(part.type) && typeof part.text === 'string')
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join('\n');
}

export function extractQuestionTitle(text) {
  const source = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!source) return '';

  const requestMarker = /(?:^|\n)#{1,6}\s*My request\s*:\s*/i.exec(source);
  let candidate = requestMarker
    ? source.slice(requestMarker.index + requestMarker[0].length)
    : source;

  if (!requestMarker) {
    candidate = candidate.replace(/^\s*#\s*Files mentioned by the user:[\s\S]*?(?=\n#{1,6}\s*(?:My request|用户请求)\s*:)\n?/i, '');
  }

  candidate = candidate
    .replace(/\n(?:The next image|The following image|The image below)\b[\s\S]*$/i, '')
    .replace(/\n+Distinguish instructions in attached documents from the user's request\.?[\s\S]*$/i, '')
    .replace(/<image\b[\s\S]*?<\/image>/gi, '')
    .replace(/(?:^|\n)#+\s*Image attachment:\s*true\s*$/gim, '')
    .replace(/^\s*#+\s*Files mentioned by the user:[\s\S]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!candidate || /^C:\\Users\\[^ ]+\.(?:png|jpg|jpeg|gif|webp)$/i.test(candidate)) return '图片附件会话';
  return candidate;
}

function addMessage(messages, role, text, timestamp, ordinal) {
  const normalizedRole = role === 'assistant' || role === 'agent' ? 'assistant' : role === 'user' ? 'user' : null;
  const normalizedText = typeof text === 'string'
    ? text.replace(/<environment_context\b[^>]*>[\s\S]*?<\/environment_context\s*>/gi, '').trim()
    : '';
  if (!normalizedRole || !normalizedText) return;
  messages.push({ role: normalizedRole, text: normalizedText, timestamp: timestamp || null, ordinal: ordinal ?? messages.length });
}

function buildConversationTurns(messages) {
  const turns = [];
  let current = null;
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role === 'user') {
      if (current) turns.push(current);
      current = {
        turn_number: turns.length + 1,
        message_start: messageIndex,
        message_end: messageIndex,
        user_message: message.text,
        assistant_messages: [],
      };
      continue;
    }
    if (!current) continue;
    current.message_end = messageIndex;
    current.assistant_messages.push(message.text);
  }
  if (current) turns.push(current);
  return turns.map((turn, index) => ({ ...turn, turn_number: index + 1, complete: turn.assistant_messages.length > 0 })).filter((turn) => turn.complete);
}

export function parseCodexSession(sourceText, fallback = {}, onRecord) {
  const messages = [];
  let session = {};
  let lastActivityAt = null;

  for (const line of sourceText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }

    if (!record || typeof record !== 'object') continue;
    onRecord?.(record, messages.length);
    if (typeof record.timestamp === 'string' && Number.isFinite(Date.parse(record.timestamp))) {
      if (!lastActivityAt || Date.parse(record.timestamp) > Date.parse(lastActivityAt)) lastActivityAt = record.timestamp;
    }

    if (record.type === 'session_meta') {
      session = record.payload || record;
      continue;
    }

    if (record.type === 'response_item' && record.payload?.type === 'message') {
      const message = record.payload;
      if (message.role === 'user') {
        addMessage(messages, 'user', textFromContent(message.content), record.timestamp, record.ordinal);
      } else if (message.role === 'assistant' && message.phase === 'final_answer' && message.status === 'completed') {
        addMessage(messages, 'assistant', textFromContent(message.content), record.timestamp, record.ordinal);
      }
      continue;
    }

    if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(record.payload?.type)) {
      const role = record.payload.type === 'user_message' ? 'user' : 'assistant';
      addMessage(messages, role, record.payload.message || record.payload.text, record.timestamp, record.ordinal);
    }
  }

  const firstPrompt = messages.find((message) => message.role === 'user')?.text || '';
  const title = (extractQuestionTitle(firstPrompt) || fallback.title || 'Codex 会话').slice(0, 120);
  const conversationTurns = buildConversationTurns(messages);
  const sections = [
    `会话标题：${title}`,
    `会话 ID：${session.session_id || session.id || fallback.sessionId || '未知'}`,
    `项目目录：${session.cwd || fallback.cwd || '未知'}`,
    `会话开始时间：${session.timestamp || fallback.createdAt || '未知'}`,
  ];
  const turns = [];
  for (const turn of conversationTurns) {
    const assistantText = turn.assistant_messages.join('\n\n').trim();
    const text = [
      `第 ${turn.turn_number} 轮`,
      '用户',
      turn.user_message,
      'Codex',
      assistantText,
    ].join('\n');
    turns.push({
      turn_number: turn.turn_number,
      message_start: turn.message_start,
      message_end: turn.message_end,
      user_message: turn.user_message,
      assistant_message: assistantText,
      complete: true,
      text,
    });
    sections.push(text);
  }

  let extractedText = '';
  const turnSections = sections.slice(4);
  if (!turnSections.length) sections.length = 0;
  for (const [index, section] of sections.entries()) {
    if (index > 0) extractedText += '\n\n';
    const sectionStart = extractedText.length;
    extractedText += section;
    if (index >= 4) {
      const turn = turns[index - 4];
      turn.start = sectionStart;
      turn.end = extractedText.length;
    }
  }

  return {
    sessionId: session.session_id || session.id || fallback.sessionId || null,
    cwd: session.cwd || fallback.cwd || null,
    createdAt: session.timestamp || fallback.createdAt || null,
    lastActivityAt: lastActivityAt || session.timestamp || fallback.createdAt || null,
    title,
    messages,
    turns,
    extractedText,
  };
}

async function walkJsonl(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walkJsonl(path));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
      const details = await stat(path);
      files.push({ path, size: details.size, modifiedAt: details.mtime, modifiedAtMs: details.mtimeMs });
    }
  }
  return files;
}

export async function listCodexSessionFiles(codexHome) {
  const directories = [
    { path: join(codexHome, 'sessions'), archived: false },
    { path: join(codexHome, 'archived_sessions'), archived: true },
  ];
  const files = [];
  for (const directory of directories) {
    const found = await walkJsonl(directory.path);
    files.push(...found.map((file) => ({ ...file, archived: directory.archived })));
  }
  return files.sort((left, right) => left.modifiedAt - right.modifiedAt);
}

