export function readableText(value, keys = [], parse = true, separator = '、') {
  if (typeof value === 'string') {
    const text = value.trim();
    if (parse && keys.length && /^(?:\{|\[)/.test(text)) {
      try { return readableText(JSON.parse(text), keys, false, separator); }
      catch { return text; }
    }
    return text;
  }
  if (Array.isArray(value)) return value.map(item => readableText(item, keys, parse, separator)).filter(Boolean).join(separator);
  if (value && typeof value === 'object') {
    return keys.map(key => readableText(value[key], keys, false, separator)).find(Boolean) || '';
  }
  return '';
}

export const scopeKeys = ['scope', 'description', 'text', 'applies_to', '适用范围', '场景', '客户'];

export function entryFields(bucket, details) {
  const knowledge = bucket === 'knowledge';
  const context = knowledge ? details.scope : details.context;
  const domain = knowledge ? details.domain : context?.domain;
  return {
    scope: readableText(context, scopeKeys),
    domain: domain === 'ai_infra' ? 'AI 基建' : readableText(domain),
    limitations: readableText(knowledge ? details.limitations : details.known_limitations, ['text', 'description', 'reason'], true, '\n'),
  };
}

export function editedEntryDetails(bucket, details, changes) {
  const knowledge = bucket === 'knowledge';
  const contextKey = knowledge ? 'scope' : 'context';
  let context = details[contextKey];
  if (typeof context === 'string') {
    try { context = JSON.parse(context); } catch { /* Older entries can have plain text here. */ }
  }
  const primaryKey = knowledge ? 'description' : 'scope';
  const next = { ...details };
  if ('scope' in changes || (!knowledge && 'domain' in changes)) {
    const object = context && typeof context === 'object' && !Array.isArray(context)
      ? { ...context } : { [primaryKey]: entryFields(bucket, details).scope };
    if ('scope' in changes) {
      for (const key of scopeKeys) delete object[key];
      object[primaryKey] = changes.scope;
    }
    if (!knowledge && 'domain' in changes) object.domain = changes.domain;
    next[contextKey] = object;
  }
  if (knowledge && 'domain' in changes) next.domain = changes.domain;
  if ('limitations' in changes) {
    next[knowledge ? 'limitations' : 'known_limitations'] = changes.limitations.split('\n').map(line => line.trim()).filter(Boolean);
  }
  return next;
}

export function entrySearchText(bucket, title, summary, details) {
  const fields = entryFields(bucket, details);
  const proseKeys = ['text', 'content', 'body', 'description', 'condition'];
  const extra = bucket === 'knowledge'
    ? [details.content, details.scope?.excludes, details.scope?.stage, details.scope?.domain]
    : [details.trigger_conditions, details.decision_effect, details.operationalization, details.exceptions, details.context?.stage];
  return [title, summary, ...extra.map(value => readableText(value, proseKeys)), fields.scope, fields.domain, fields.limitations]
    .filter(Boolean).join('\n');
}
