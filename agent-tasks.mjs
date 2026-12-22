import { randomUUID } from 'node:crypto';
import { pool } from './database.mjs';

const invalid=message=>{throw Object.assign(Error(message),{status:400});};
const intervals={once:0,hourly:3600000,daily:86400000,weekly:604800000};
export function taskQueue(ready, active, runTask) {
  let prepared, polling=false;
  const live=new Map();
  async function init() {
    await ready();
    prepared ??= pool.query(`CREATE TABLE IF NOT EXISTS think_tasks (
      id uuid PRIMARY KEY, chat_id uuid NOT NULL REFERENCES think_chats(id) ON DELETE CASCADE,
      payload jsonb NOT NULL, due_at timestamptz NOT NULL, cadence text NOT NULL,
      state text NOT NULL DEFAULT 'queued', last_result text, updated_at timestamptz NOT NULL DEFAULT now(),
      lease_until timestamptz, runs integer NOT NULL DEFAULT 0
    ); CREATE INDEX IF NOT EXISTS think_tasks_due ON think_tasks (state,due_at);`).catch(e=>{prepared=null;throw e;});
    await prepared;
  }
  async function add(chatId,body) {
    await init();
    const due=body.at ? new Date(body.at) : new Date();
    const cadence=body.cadence || 'once';
    if(!Number.isFinite(+due) || !Object.hasOwn(intervals,cadence)) invalid('请选择有效的时间和重复周期。');
    if(typeof body.text!=='string' || !body.text.trim() || body.text.length>20000) invalid('请填写任务内容，最多两万字。');
    const payload={text:body.text.trim(),skills:Array.isArray(body.skills)?body.skills:[],mcp:body.mcp||false,computer:body.computer===true,modelChoice:body.modelChoice};
    const id=randomUUID();
    if(!chatId) {
      chatId=randomUUID();
      await pool.query(`WITH created AS (INSERT INTO think_chats(id,title,chat_type,project_id) VALUES($1,$2,$3,$4) RETURNING id)
        INSERT INTO think_tasks(id,chat_id,payload,due_at,cadence) SELECT $5,id,$6,$7,$8 FROM created`,
        [chatId,payload.text.slice(0,50),body.chat_type==='recap'?'recap':'chat',body.project_id??null,id,payload,due,cadence]);
    } else {
      await pool.query('INSERT INTO think_tasks(id,chat_id,payload,due_at,cadence) VALUES($1,$2,$3,$4,$5)',[id,chatId,payload,due,cadence]);
    }
    return {id,chatId,at:due,cadence};
  }
  async function list() {
    await init();
    const {rows}=await pool.query(`SELECT id,chat_id,payload->>'text' AS prompt,due_at,cadence,state,last_result,updated_at,runs FROM think_tasks
      ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
      CASE WHEN state='queued' THEN due_at END,updated_at DESC LIMIT 150`);
    return rows.map(row=>{
      const job=live.get(row.id);
      const approval=job?.approval;
      return {...row,step:job?.step,approval:approval && {token:approval.token,...approval.trace}};
    });
  }
  async function change(body) {
    await init();
    const job=live.get(body.id);
    if(body.action==='approve') {
      if(!job?.approval || job.approval.token!==body.token) invalid('这项确认已过期。');
      job.approval.resolve(body.allow===true);
      return {ok:true};
    }
    if(job && body.action==='retry') invalid('上次执行正在结束，请稍后重试。');
    const cancel=body.action==='cancel';
    if(!cancel && body.action!=='retry') invalid('未知任务操作。');
    const sql=cancel ? `UPDATE think_tasks SET state='cancelled',updated_at=now() WHERE id=$1 AND state IN ('queued','running')` :
      `UPDATE think_tasks SET state='queued',due_at=now(),updated_at=now(),last_result=NULL WHERE id=$1 AND state IN ('cancelled','failed','completed')`;
    const result=await pool.query(sql,[body.id]);
    if(!result.rowCount) invalid('任务状态已改变，请刷新。');
    if(cancel) live.get(body.id)?.ctrl.abort();
    return {ok:true};
  }
  // An approval in one conversation must not block unrelated scheduled work.
  async function execute(task) {
    const job={chatId:task.chat_id,ctrl:new AbortController(),step:'开始执行'};
    live.set(task.id,job);
    try {
      const answer=await runTask(task,job);
      const interval=intervals[task.cadence];
      const next=interval ? new Date(+task.due_at+interval*(1+Math.floor(Math.max(0,Date.now()-task.due_at)/interval))) : task.due_at;
      const lastActions=new Map(answer.tools.filter(tool=>tool.state).map(tool=>[tool.name,tool.state]));
      const failed=answer.error || [...lastActions.values()].some(state=>state==='failed' || state==='skipped');
      const state=failed ? 'failed' : interval ? 'queued' : 'completed';
      await pool.query(`UPDATE think_tasks SET state=$2,due_at=$3,last_result=$4,updated_at=now(),runs=runs+1 WHERE id=$1 AND state='running'`,
        [task.id,state,next,(answer.error || answer.text).slice(0,1600)]);
    } catch(error) {
      await pool.query(`UPDATE think_tasks SET state='failed',last_result=$2,updated_at=now() WHERE id=$1 AND state='running'`,[task.id,error.message]);
    } finally {live.delete(task.id);}
  }
  const report=error=>console.warn('智库任务调度',error.code||error.name);
  async function tick() {
    if(!pool || polling || live.size>=3) return;
    polling=true;
    try {
      await init();
      await pool.query(`UPDATE think_tasks SET state='failed',last_result='上次执行中断，请检查对话记录后重试。',updated_at=now()
        WHERE state='running' AND lease_until < now()`);
      const {rows:[task]}=await pool.query(`UPDATE think_tasks SET state='running',updated_at=now(),lease_until=now()+interval '32 minutes'
        WHERE id=(SELECT id FROM think_tasks WHERE state='queued' AND due_at<=now() AND NOT(chat_id=ANY($1::uuid[]))
        ORDER BY due_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,[[...active.keys(),...[...live.values()].map(job=>job.chatId)]]);
      if(!task) return;
      void execute(task).catch(report);
    } finally {polling=false;}
  }
  if(pool) setInterval(()=>tick().catch(report),3000).unref();
  return {add,list,change,tick};
}
