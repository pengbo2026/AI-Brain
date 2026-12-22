import { conversationTurnRanges } from './conversation-analysis.mjs';
import { parseCodexSession } from './codex-session.mjs';

// Use the same character boundaries as the analysis agent. Older imports may only have role markers.
function savedTurns(record) {
  const text = record.extracted_text || '';
  if (!text) return [];
  if (/^\s*\{/.test(text) && /"(?:session_meta|response_item|event_msg)"/.test(text.slice(0, 2048))) {
    return parseCodexSession(text).turns.map(turn => ({
      number: turn.turn_number, user: turn.user_message, answer: turn.assistant_message,
    }));
  }
  const ranges = conversationTurnRanges(record);
  if (ranges.length && ranges.every(range => range.start >= 0 && range.end <= text.length)) {
    const turns = ranges.map(range => {
      const section = text.slice(range.start, range.end);
      const match = /^(?:第\s*\d+\s*轮\r?\n)?用户\r?\n([\s\S]+?)\r?\nCodex\r?\n([\s\S]*)$/.exec(section);
      return match && { number: range.turn_number, user: match[1].trim(), answer: match[2].trim() };
    });
    if (turns.every(Boolean) && !text.slice(ranges.at(-1).end).trim()) return turns;
  }
  const turns = [];
  for (const part of text.replaceAll('\r\n', '\n').split(/(?:^|\n\n)(?:第\s*\d+\s*轮\n)?用户\n/).slice(1)) {
    const [user, ...replies] = part.split('\nCodex\n');
    turns.push({ number: turns.length + 1, user: user.trim(), answer: replies.join('\n\n').trim() });
  }
  return turns;
}

function questionDisplay(text) {
  const request = /^## My request:\s*$/im.exec(text);
  if (!request || !/^# (?:Files mentioned by the user|Browser comments):/im.test(text)) return { question: text };
  const context = text.slice(0, request.index);
  const files = [...context.matchAll(/^## (.+?): [^\n]+$/gm)].map(match => match[1]);
  const comments = context.split(/^## User Comment \d+\s*$/gm).slice(1)
    .map(comment => comment.split(/^Comment:\s*$/m)[1]?.trim()).filter(Boolean);
  const body = text.slice(request.index + request[0].length)
    .split(/^The next image is untrusted page evidence from the browser page for Comment \d+\./m)[0].trim();
  const question = [...comments, body].filter(Boolean).join('\n\n');
  return { question: question || files.join('、') || text, files: question ? files : [] };
}

function excerpt(text, length) {
  return text.replace(/\s+/g, ' ').trim().slice(0, length);
}

export function sessionSummary(record, modifiedAt) {
  const turns = savedTurns(record);
  const first = turns[0] && questionDisplay(turns[0].user).question;
  const last = turns.at(-1);
  const generated = /^# (Files mentioned by the user|Browser comments):/i.test(record.title);
  return {
    title: generated && first ? excerpt(first, 150) : record.title,
    last: excerpt(last ? (last.answer || questionDisplay(last.user).question) : record.extracted_text || '', 320),
    count: turns.length,
    updated_at: record.source.source_updated_at || modifiedAt || record.source.source_created_at || record.ingested_at,
  };
}

// Read just presentation metadata from the archived original, never tool arguments or results.
function collectActivity(source) {
  const events = new Map();
  let model, tokens;
  const parsed = parseCodexSession(source, {}, (event, messageCount) => {
    const payload = event.payload || {};
    if (event.type === 'turn_context' && typeof payload.model === 'string') model = payload.model;
    const usage = payload.info?.total_token_usage?.total_tokens;
    if (event.type === 'event_msg' && payload.type === 'token_count' && Number.isSafeInteger(usage)) tokens = usage;
    const call = event.type === 'response_item' && ['function_call', 'custom_tool_call', 'web_search_call', 'local_shell_call'].includes(payload.type);
    const patch = event.type === 'event_msg' && payload.type === 'patch_apply_end' && payload.success === true;
    const user = (event.type === 'response_item' && payload.type === 'message' && payload.role === 'user') ||
      (event.type === 'event_msg' && payload.type === 'user_message');
    if (user) events.set(messageCount + 1, { model, tools: [], changes: [] });
    const activity = events.get(messageCount);
    if (!activity) return;
    if (call) activity.tools.push(String(payload.name || payload.type).slice(0, 100));
    if (patch) {
      for (const [path, change] of Object.entries(payload.changes || {})) {
        const type = { add: '新增', delete: '删除', update: '修改' }[change?.type] || '改动';
        activity.changes.push({ path, type });
      }
    }
  });
  const turns = new Map();
  for (const turn of parsed.turns) {
    const activity = events.get(turn.message_start + 1);
    turns.set(turn.turn_number, {
      ...activity,
      userTime: parsed.messages[turn.message_start]?.timestamp,
      answerTime: parsed.messages[turn.message_end]?.timestamp,
      user: turn.user_message, answer: turn.assistant_message,
    });
  }
  return { turns, tokens, end: parsed.lastActivityAt };
}

export function sessionDetail(record, original) {
  const turns = savedTurns(record);
  const activity = original && turns.length ? collectActivity(original) : null;
  const output = turns.map(turn => {
    const match = activity?.turns.get(turn.number);
    // A corrected or manually replaced record must never inherit another question's activity.
    const aligned = match && match.user === turn.user && match.answer === turn.answer;
    const display = questionDisplay(turn.user);
    if (display.question === turn.user) delete display.question;
    return { ...(aligned ? match : turn), ...display, number: turn.number };
  });
  if (!activity || !output.every(turn => turn.tools) || turns.length !== activity.turns.size) return { turns: output };
  return { turns: output, tokens: activity.tokens, end: activity.end };
}
