import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EventEmitter, once } from 'node:events';

// Only the Windows companion initiates a connection. Commands are never put in a shared folder.
export function createBridge(directory) {
  const pending = new Map();
  const events = new EventEmitter();
  let lastSeen = 0, host = {}, instance;
  const online = () => Date.now() - lastSeen < 12000;
  const status = () => ({...host, online: online()});

  async function receive(req, body) {
    const token = await readFile(join(directory, 'agent_secrets', 'windows-agent.key'), 'utf8').catch(() => '');
    const auth = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from('Bearer ' + token.trim());
    if (!token.trim() || auth.length !== expected.length || !timingSafeEqual(auth, expected) || req.headers.origin) {
      throw Object.assign(Error('本机执行器身份验证失败。'), {status: 403});
    }
    if (online() && instance !== body.instance) throw Object.assign(Error('已有执行器在线。'), {status: 409});
    instance = body.instance;
    lastSeen = Date.now();
    if (body.host) host = body.host;
    if (body.result) {
      const {id, value, error} = body.result;
      const item = pending.get(id);
      if (item?.owner === instance) {
        error ? item.reject(Error(error)) : item.resolve(value);
        if(body.handoff===true && item.job.operation==='elevate' && value?.started===true) {
          lastSeen=0;host={};instance=undefined;
        }
      }
      return {ok: true};
    }
    const next = () => [...pending.values()].find(item => !item.owner);
    if (!next() && !body.running?.length) {
      await once(events, 'ready', {signal: AbortSignal.timeout(4000)}).catch(() => {});
    }
    const item = next();
    if (item) item.owner = instance;
    return {job:item?.job, cancel:(body.running || []).filter(id => !pending.has(id))};
  }
  async function call(operation, args, parentSignal, session) {
    if (!online()) throw Error('Windows 执行器离线，请运行「启动 AI Brain.bat」。');
    const id = randomUUID();
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(180000)]);
    signal.throwIfAborted();
    let stop;
    try {
      return await new Promise((resolve, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, {once:true});
        pending.set(id, {resolve, reject, job:{id, session, operation, args}});
        events.emit('ready');
      });
    } finally {
      signal.removeEventListener('abort', stop);
      pending.delete(id);
    }
  }
  return {status, receive, call};
}
