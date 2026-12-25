import { createHash } from 'node:crypto';

const maximumSummaryChunks = 30;
const maximumCitationCharacters = 3_000;

export function conversationTurnRanges(record) {
  const stored = record?.source?.conversation_turns;
  if (Array.isArray(stored)) {
    const ranges = stored
      .filter((turn) => Number.isInteger(turn.start) && Number.isInteger(turn.end) && turn.end > turn.start)
      .sort((left, right) => left.start - right.start);
    if (ranges.length) return ranges;
  }

  const fullText = record?.extracted_text || '';
  const roundMarkers = [...fullText.matchAll(/(?:^|\n\n)第\s+(\d+)\s+轮\n/g)];
  const markers = roundMarkers.length
    ? roundMarkers.map((match, index) => ({
      turn_number: Number(match[1]),
      start: match.index + (match[0].startsWith('\n\n') ? 2 : 0),
      end: index + 1 < roundMarkers.length ? roundMarkers[index + 1].index : fullText.length,
    }))
    : [...fullText.matchAll(/(?:^|\n\n)用户\n/g)].map((match, index, userMarkers) => ({
      turn_number: index + 1,
      start: match.index + (match[0].startsWith('\n\n') ? 2 : 0),
      end: index + 1 < userMarkers.length ? userMarkers[index + 1].index : fullText.length,
    }));
  return markers.filter((turn) => /(?:^|\n)用户\n[\s\S]*\nCodex\n\S/.test(fullText.slice(turn.start, turn.end)));
}

function splitOversizedTurn(fullText, start, end, limit) {
  const parts = [];
  let cursor = start;
  while (cursor < end) {
    let boundary = Math.min(cursor + limit, end);
    if (boundary < end) {
      const newline = fullText.lastIndexOf('\n', boundary);
      if (newline > cursor + Math.floor(limit * 0.55)) boundary = newline;
    }
    if (boundary <= cursor) boundary = Math.min(cursor + limit, end);
    parts.push({ start: cursor, end: boundary, text: fullText.slice(cursor, boundary) });
    cursor = boundary;
  }
  return parts;
}

function chunkIdFor(record, start, end, kind = 'turn') {
  return `chunk_${createHash('sha256').update(`${record.data_id}:${record.asset_version}:${kind}:${start}:${end}`).digest('hex').slice(0, 20)}`;
}

export function analysisChunksForConversation(record, startOffset = 0) {
  return packConversationTurns(record, conversationTurnRanges(record), startOffset, 12_000, 4);
}


export function conversationMessageChunks(record, selections, maximumChunks = 12) {
  const fullText = record?.extracted_text || '';
  const requested = new Map();
  for (const selection of selections || []) {
    const turnNumber = Number(selection.turn_number);
    const roles = Array.isArray(selection.roles) ? selection.roles : [selection.role];
    if (!Number.isInteger(turnNumber)) continue;
    const allowedRoles = requested.get(turnNumber) || new Set();
    for (const role of roles) if (role === 'user' || role === 'assistant') allowedRoles.add(role);
    requested.set(turnNumber, allowedRoles);
  }

  const chunks = [];
  for (const turn of conversationTurnRanges(record)) {
    const roles = requested.get(turn.turn_number);
    if (!roles?.size) continue;
    const section = fullText.slice(turn.start, turn.end);
    const header = /^(?:第\s+\d+\s+轮\n)?用户\n/.exec(section);
    const separator = /\nCodex\n/.exec(section.slice(header?.[0].length || 0));
    if (!header || !separator) continue;
    const userStart = turn.start + header[0].length;
    const separatorStart = turn.start + header[0].length + separator.index;
    const answerStart = separatorStart + separator[0].length;
    const spans = [
      { role: 'user', start: userStart, end: separatorStart },
      { role: 'assistant', start: answerStart, end: turn.end },
    ].filter((span) => roles.has(span.role));

    for (const span of spans) {
      let start = span.start;
      let end = span.end;
      while (start < end && /\s/.test(fullText[start])) start += 1;
      while (end > start && /\s/.test(fullText[end - 1])) end -= 1;
      while (start < end) {
        if (chunks.length >= maximumChunks) {
          throw Object.assign(new Error('选择内容超过 ' + maximumChunks + ' 个分析片段，请减少勾选内容后重试。'), { status: 400 });
        }
        let nextEnd = Math.min(start + 3_000, end);
        if (nextEnd < end) {
          const newline = fullText.lastIndexOf('\n', nextEnd);
          if (newline > start + 1_650) nextEnd = newline;
        }
        if (nextEnd <= start) nextEnd = Math.min(start + 3_000, end);
        const chunk = {
          chunk_id: chunkIdFor(record, start, nextEnd, 'selected-' + turn.turn_number + '-' + span.role),
          source_locator: 'character_range:' + start + '-' + nextEnd,
          turn_number: turn.turn_number,
          role: span.role,
          text: fullText.slice(start, nextEnd),
        };
        if (chunk.text.trim()) chunks.push(chunk);
        start = nextEnd;
      }
    }
  }
  if (!chunks.length) throw Object.assign(new Error('所选问答内容为空，无法送入分析。'), { status: 400 });
  return chunks;
}

function packConversationTurns(record, turns, startOffset, maximumChunkCharacters, maximumChunksPerBatch) {
  const fullText = record?.extracted_text || '';
  const segmentStart = Math.max(0, Number(startOffset) || 0);
  const parts = [];
  let groupedPart = null;
  const flushGroupedPart = () => {
    if (!groupedPart || parts.length >= maximumChunksPerBatch) return;
    parts.push(groupedPart);
    groupedPart = null;
  };

  for (const turn of turns) {
    if (turn.end <= segmentStart || parts.length >= maximumChunksPerBatch) continue;
    const turnStart = Math.max(segmentStart, turn.start);
    if (turn.end - turnStart > maximumChunkCharacters) {
      flushGroupedPart();
      if (parts.length >= maximumChunksPerBatch) break;
      for (const piece of splitOversizedTurn(fullText, turnStart, turn.end, maximumChunkCharacters)) {
        if (parts.length >= maximumChunksPerBatch) break;
        parts.push({ ...piece, turn_numbers: [turn.turn_number], turn_split: true });
      }
      continue;
    }

    if (groupedPart && turn.end - groupedPart.start <= maximumChunkCharacters) {
      groupedPart.end = turn.end;
      groupedPart.text = fullText.slice(groupedPart.start, groupedPart.end);
      groupedPart.turn_numbers.push(turn.turn_number);
      continue;
    }

    flushGroupedPart();
    if (parts.length >= maximumChunksPerBatch) break;
    groupedPart = {
      start: turnStart,
      end: turn.end,
      text: fullText.slice(turnStart, turn.end),
      turn_numbers: [turn.turn_number],
      turn_split: false,
    };
  }
  flushGroupedPart();

  const chunks = parts.map((part) => ({
    chunk_id: chunkIdFor(record, part.start, part.end),
    source_locator: `character_range:${part.start}-${part.end}`,
    text: part.text,
  })).filter((chunk) => chunk.text.trim());
  const turnNumbers = [...new Set(parts.flatMap((part) => part.turn_numbers))];
  const inputStart = parts[0]?.start ?? segmentStart;
  const inputEnd = parts.at(-1)?.end ?? segmentStart;
  return {
    chunks,
    input_start: inputStart,
    input_end: inputEnd,
    input_truncated: inputEnd < (turns.at(-1)?.end || fullText.length),
    turn_count: turnNumbers.length,
    turn_numbers: turnNumbers,
    turn_split: parts.some((part) => part.turn_split),
    analysis_end: turns.at(-1)?.end || fullText.length,
  };
}
function boundedText(value, maximum = 700) {
  return typeof value === 'string' ? value.slice(0, maximum) : '';
}

function compactCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  return {
    title: boundedText(candidate.title, 160),
    summary: boundedText(candidate.summary, 400),
    subtype: boundedText(candidate.subtype, 60),
    domain: boundedText(candidate.domain, 80),
    scope: boundedText(candidate.scope, 220),
    limitations: boundedText(candidate.limitations, 220),
  };
}
function makeCitationContext(record, sourceChunk, quote) {
  if (!quote || quote.length < 3 || quote.length > 300) return null;
  const fullText = record.extracted_text || '';
  const sourceRange = /^character_range:(\d+)-(\d+)$/.exec(sourceChunk?.source_locator || '');
  if (!sourceRange) return null;
  const sourceStart = Number(sourceRange[1]);
  const sourceEnd = Number(sourceRange[2]);
  let searchStart = 0;
  while (searchStart < sourceChunk.text.length) {
    const relativeStart = sourceChunk.text.indexOf(quote, searchStart);
    if (relativeStart < 0) return null;
    const absoluteStart = sourceStart + relativeStart;
    if (absoluteStart + quote.length <= sourceEnd) {
      const turn = conversationTurnRanges(record).find((item) => absoluteStart >= item.start && absoluteStart < item.end);
      const turnStart = turn?.start ?? sourceStart;
      const turnEnd = turn?.end ?? sourceEnd;
      let start = Math.max(turnStart, absoluteStart - 1200);
      let end = Math.min(turnEnd, absoluteStart + quote.length + 1200);
      if (end - start > maximumCitationCharacters) {
        start = Math.max(turnStart, absoluteStart - 1300);
        end = Math.min(turnEnd, start + maximumCitationCharacters);
        if (absoluteStart + quote.length > end) start = absoluteStart + quote.length - maximumCitationCharacters;
      }
      const text = fullText.slice(start, end);
      if (text.indexOf(quote) >= 0 && text.indexOf(quote) === text.lastIndexOf(quote)) {
        return {
          chunk_id: chunkIdFor(record, start, end, 'summary-evidence'),
          source_locator: `character_range:${start}-${end}`,
          text,
          quote,
        };
      }
    }
    searchStart = relativeStart + 1;
  }
  return null;
}
function reviewBatchSource(record, turns, batch) {
  const first = batch.chunks[0]?.source_locator?.match(/^character_range:(\d+)-/);
  const last = batch.chunks.at(-1)?.source_locator?.match(/-(\d+)$/);
  if (!first || !last) return [];
  const start = Number(first[1]);
  const end = Number(last[1]);
  const ranges = turns.filter((turn) => turn.end > start && turn.start < end)
    .map((turn) => ({ ...turn, start: Math.max(turn.start, start), end: Math.min(turn.end, end) }));
  return packConversationTurns(record, ranges, start, maximumCitationCharacters, maximumSummaryChunks).chunks;
}

export function createConversationSummaryInput(record, batches) {
  const turns = conversationTurnRanges(record);
  const chunks = [];
  const included = new Set();
  function includeContext(context) {
    if (!context) return false;
    if (included.has(context.chunk_id)) return true;
    if (chunks.length >= maximumSummaryChunks) return false;
    const { chunk_id, source_locator, text } = context;
    chunks.push({ chunk_id, source_locator, text });
    included.add(chunk_id);
    return true;
  }

  const batchFindings = [];
  const pending = batches.map((batch, index) => {
    const findings = [];
    batchFindings.push({
      batch_number: index + 1,
      turn_numbers: batch.turn_numbers || [],
      routes: findings,
      association_tags: [],
    });
    const contexts = [];
    const secondary = [];
    const routes = [...(batch.result.routes || [])]
      .sort((left, right) => (right.confidence || 0) - (left.confidence || 0))
      .slice(0, 4);
    for (const route of routes) {
      const finding = {
        label: route.label,
        confidence: route.confidence,
        title: boundedText(route.candidate?.title || route.title, 240),
        summary: boundedText(route.candidate?.summary || route.summary, 700),
        rationale: boundedText(route.rationale, 700),
        candidate: compactCandidate(route.candidate),
        evidence: [],
      };
      findings.push(finding);
      let first = true;
      for (const item of route.evidence || []) {
        const source = batch.chunks.find((chunk) => chunk.chunk_id === item.chunk_id);
        const context = makeCitationContext(record, source, item.quote);
        if (!context) continue;
        const target = first ? contexts : secondary;
        target.push({ context, finding });
        first = false;
      }
    }
    if (batch.result.evidence_check?.retry_from_source) {
      for (const context of reviewBatchSource(record, turns, batch)) contexts.push({ context });
    }
    return { contexts, secondary };
  });

  // Share the input budget across batches. Every finding gets a turn before second quotes.
  for (const kind of ['contexts', 'secondary']) {
    const depth = Math.max(0, ...pending.map((batch) => batch[kind].length));
    for (let position = 0; position < depth; position += 1) {
      for (const batch of pending) {
        const entry = batch[kind][position];
        if (!entry || !includeContext(entry.context) || !entry.finding) continue;
        const { chunk_id, quote } = entry.context;
        entry.finding.evidence.push({ chunk_id, quote });
      }
    }
  }

  for (const [index, batch] of batches.entries()) {
    const tags = batchFindings[index].association_tags;
    let added = 0;
    for (const tag of batch.result.association_tags || []) {
      if (!chunks.some((chunk) => chunk.text.includes(tag.evidence))) {
        if (added >= 3) continue;
        const source = batch.chunks.find((chunk) => chunk.text.includes(tag.evidence));
        if (!includeContext(makeCitationContext(record, source, tag.evidence))) continue;
        added += 1;
      }
      tags.push({ tag: boundedText(tag.tag, 80), evidence: boundedText(tag.evidence, 300) });
    }
  }

  if (!chunks.length) {
    const firstBatch = batches[0];
    const original = firstBatch?.chunks?.[0];
    if (original) {
      const range = /^character_range:(\d+)-(\d+)$/.exec(original.source_locator || '');
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), start + maximumCitationCharacters);
        chunks.push({
          chunk_id: chunkIdFor(record, start, end, 'summary-fallback'),
          source_locator: `character_range:${start}-${end}`,
          text: (record.extracted_text || '').slice(start, end),
        });
      }
    }
  }

  return {
    chunks,
    conversation_summary: {
      mode: 'codex_session_synthesis',
      source_data_id: record.data_id,
      batch_count: batches.length,
      turn_count: turns.length,
      batch_findings: batchFindings,
    },
  };
}








