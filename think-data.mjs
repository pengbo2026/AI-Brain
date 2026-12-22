import { pool, libraryBuckets, editLibraryEntry, deleteLibraryEntry, restoreDeletedLibraryEntry, moveEntryToTransit, moveAnalysisQueueToTransit, restoreEntryFromTransit,
  verifyToolCandidate, listAnalysisRecords, listAnalysisProposals, reviewAnalysisProposal, acceptAnalysisProposal,
  searchDatabaseSemantically } from './database.mjs';
import { cognitionCandidate, dashboard, reviewCognition, restoreCognitionCandidate, listCognitionCandidatesInTransit } from './cognition-workflow.mjs';
import { entryFields } from './entry-fields.mjs';

const sources = { ...libraryBuckets, information: {
  join: 'JOIN information_assets i ON i.data_id=m.data_id AND i.version=m.current_version',
  status: 'true', content: 'i.extracted_text',
  detail: "jsonb_build_object('media_type',i.media_type,'extraction_status',i.extraction_status,'source_type',m.source_object_type)",
} };
const buckets = Object.keys(sources);
const text = {type:'string'};
const integer = {type:'integer',minimum:0};
const bucket = {type:'string',enum:buckets};
const list = {type:'array',items:text};
const schema = (properties, required=[]) => ({type:'object',properties,required,additionalProperties:false});
const choice = (...values) => ({type:'string',enum:values});
const changeFields = {
  title:text,content:text,summary:text,claim:text,scope:text,domain:text,limitations:text,
  extracted_text:text,capabilities:list,dependencies:list,publisher:text,component_type:text,
  side_effect_class:text,trigger_conditions:list,exceptions:list,decision_effect:text,operationalization:text,
};

function sourceFor(bucket) {
  if (!Object.hasOwn(sources,bucket)) throw Error('请选择信息、工具、知识或认知库。');
  return sources[bucket];
}

async function browse({bucket,query='',offset=0,transit=false,deleted=false}) {
  const s=sourceFor(bucket);
  if (!Number.isSafeInteger(offset) || offset<0 || typeof query!=='string' || query.length>500) throw Error('分页位置或关键词无效。');
  const where = transit ? "m.status='transit'" : deleted ? "m.status='deleted'" : "m.status NOT IN ('transit','deleted') AND "+s.status;
  const from = ' FROM metadata_main m '+s.join+' WHERE m.bucket=$1 AND '+where+
    " AND ($2='' OR m.title ILIKE '%'||$2||'%' OR "+s.content+" ILIKE '%'||$2||'%' OR ("+s.detail+")::text ILIKE '%'||$2||'%')";
  const sql = "WITH matching AS (SELECT m.data_id,m.title,m.status,m.current_version AS version,"
    + "m.metadata->>'library_edit_revision' AS revision,m.updated_at,left("+s.content+",220) AS excerpt,"
    + "coalesce(("+s.detail+")->>'domain',("+s.detail+")->'context'->>'domain') AS domain"+from+") "
    + "SELECT (SELECT count(*)::int FROM matching) AS total,"
    + "coalesce((SELECT jsonb_agg(p ORDER BY p.updated_at DESC,p.data_id) FROM "
    + "(SELECT * FROM matching ORDER BY updated_at DESC,data_id LIMIT 30 OFFSET $3) p),'[]') AS items";
  const {rows:[page]}=await pool.query(sql,[bucket,query,offset]);
  return {bucket,transit,deleted,total:page.total,items:page.items,next_offset:offset+page.items.length<page.total?offset+page.items.length:null};
}
async function overview() {
  const counts=await Promise.all(buckets.map(async bucket=>{
    const s=sources[bucket];
    const {rows:[row]}=await pool.query('SELECT count(*)::int AS total FROM metadata_main m '+s.join+
      " WHERE m.bucket=$1 AND m.status NOT IN ('transit','deleted') AND "+s.status,[bucket]);
    return [bucket,row.total];
  }));
  return Object.fromEntries(counts);
}

async function readEntry({bucket,data_id,offset=0}) {
  const s=sourceFor(bucket);
  if (!Number.isSafeInteger(offset)||offset<0) throw Error('正文读取位置无效。');
  const {rows:[r]}=await pool.query(`SELECT m.data_id,m.bucket,m.title,m.status,m.current_version AS version,
    m.metadata->>'library_edit_revision' AS revision,m.metadata->'source'->>'source_data_id' AS source_data_id,
    ${s.content} AS body,${s.detail} AS details
    FROM metadata_main m ${s.join} WHERE m.data_id=$1 AND m.bucket=$2 AND m.status<>'deleted' AND (m.status='transit' OR (${s.status}))`,[data_id,bucket]);
  if (!r) throw Error('这个库中没有可读取的对应条目，请先查目录核对编号。');
  const {body,details,...header}=r;
  const doc=bucket==='information'?body:JSON.stringify({summary:body,details,...(['knowledge','cognition'].includes(bucket) && {fields:entryFields(bucket,details)})});
  const end=offset+10000;
  return {...header,...(bucket==='information'&&{details}),text:(doc||'').slice(offset,end),length:(doc||'').length,next_offset:end<doc.length?end:null};
}

const sections=['analysis_records','analysis_proposals','cognition_signals','cognition_candidates','transit_candidates','cognition_candidate','media','history','audit','references','projects','chats','chat_messages'];
const actions=['move_to_transit','restore_entry','verify_tool','accept_proposal','reject_proposal','route_to_cognition','confirm_cognition','revise_cognition','return_cognition','dispute_cognition','hold_cognition','restore_cognition'];

export function createDataTools({editInformation, listMedia, history, isActiveChat}) {
  async function workflow({section,status,offset=0,data_id,history_type}) {
    if (!Number.isSafeInteger(offset)||offset<0) throw Error('分页位置无效。');
    if (section==='cognition_candidate') return cognitionCandidate(data_id);
    if (section==='analysis_proposals') {
      const result=await listAnalysisProposals({status:status||'all',limit:10,page:1+Math.floor(offset/10)});
      return {...result,next_offset:result.page*10<result.total?result.page*10:null};
    }
    if (section==='projects' || section==='chats') {
      const sql=section==='projects' ? 'SELECT id,title FROM think_projects ORDER BY created_at DESC,id'
        : 'SELECT id,title,project_id,updated_at FROM think_chats WHERE ($1::uuid IS NULL OR project_id=$1) ORDER BY updated_at DESC,id';
      const result=section==='projects' ? await pool.query(sql+' LIMIT 21 OFFSET $1',[offset])
        : await pool.query(sql+' LIMIT 21 OFFSET $2',[data_id||null,offset]);
      return {items:result.rows.slice(0,20),next_offset:result.rowCount>20?offset+20:null};
    }
    if (section==='chat_messages') {
      const {rows:[row]}=await pool.query(`SELECT title,updated_at::text AS revision, jsonb_array_length(messages) AS total,
        messages->$2::int->>'role' AS role, messages->$2::int->>'text' AS text
        FROM think_chats WHERE id=$1`,[data_id,offset]);
      if (!row) throw Error('没有找到对话。');
      return {...row,next_offset:offset+1<row.total?offset+1:null};
    }
    if (section==='audit' || section==='references') {
      const sql=section==='audit'
        ? "SELECT event_type,data_id,actor_ref,result,occurred_at FROM audit_events WHERE ($1::text IS NULL OR data_id=$1) ORDER BY occurred_at DESC,event_id"
        : "SELECT from_data_id,from_version,to_data_id,to_version,relation_type,source_locator FROM metadata_ref WHERE from_data_id=$1 OR to_data_id=$1 ORDER BY created_at DESC,ref_id";
      return (await pool.query(sql+' LIMIT 20 OFFSET $2',[data_id||null,offset])).rows;
    }
    let items;
    if (section==='analysis_records') {
      items=await listAnalysisRecords({status:status||'all',limit:13,offset});
      return {items:items.slice(0,12),next_offset:items.length>12?offset+12:null};
    } else if (section==='transit_candidates') items=await listCognitionCandidatesInTransit();
    else if (section==='media') items=(await listMedia()).items;
    else if (section==='history') items=history(history_type);
    else if (['cognition_signals','cognition_candidates'].includes(section)) {
      const d=await dashboard({compact:true});
      items=section==='cognition_signals'?d.signals:d.candidates;
    } else throw Error('未知的业务记录类型。');
    if(status && status!=='all')
      items=items.filter(i=>[i.status,i.proposal_status,i.publication_status].includes(status));
    return {total:items.length,items:items.slice(offset,offset+12),next_offset:offset+12<items.length?offset+12:null};
  }

  async function editWorkspace({action,id,value,revision,message_index}) {
    if (!value?.trim() || value.includes('\0')) throw Error('请提供有效的修改内容。');
    if(action.startsWith('rename_') && value.trim().length>80) throw Error('名称最多 80 个字符。');
    if(action!=='rename_project' && isActiveChat(id)) throw Error('这段对话正在生成，请结束后在另一段对话中修改。');
    let result;
    if(action==='rename_project') result=await pool.query('UPDATE think_projects SET title=$2 WHERE id=$1 RETURNING id,title',[id,value.trim()]);
    else if(action==='rename_chat') result=await pool.query('UPDATE think_chats SET title=$2,updated_at=now() WHERE id=$1 RETURNING id,title',[id,value.trim()]);
    else if(action==='move_chat') result=await pool.query("UPDATE think_chats SET project_id=$2,updated_at=now() WHERE id=$1 AND chat_type<>'recap' RETURNING id,project_id",[id,value==='unfiled'?null:value]);
    else if(action==='edit_message' && Number.isSafeInteger(message_index) && message_index>=0 && revision)
      result=await pool.query(`UPDATE think_chats SET messages=jsonb_set(messages,ARRAY[$2::text,'text'],to_jsonb($3::text)),updated_at=now()
        WHERE id=$1 AND updated_at=$4::timestamptz AND jsonb_array_length(messages)>$2::int RETURNING id`,[id,String(message_index),value,revision]);
    else throw Error('修改消息需要最新的对话版本和消息位置。');
    if(!result.rowCount) throw Error('记录不存在或已经变化，请重新查询。');
    return {saved:true,...result.rows[0]};
  }
  async function transition({action,data_id,version,reason='',edited}) {
    if (typeof data_id!=='string' || !data_id.trim()) throw Error('缺少条目编号。');
    const entry={dataId:data_id,actor:'think_agent'};
    const review={proposalId:data_id,reviewer:'think_agent',note:reason};
    let result;
    switch(action) {
      case 'move_to_transit': result=await moveEntryToTransit(entry); break;
      case 'restore_entry': result=await restoreEntryFromTransit(entry); break;
      case 'verify_tool': result=await verifyToolCandidate({dataId:data_id,reviewer:'think_agent'}); break;
      case 'accept_proposal': result=await acceptAnalysisProposal(review); break;
      case 'reject_proposal': case 'route_to_cognition':
        result=await reviewAnalysisProposal({...review,decision:action==='reject_proposal'?'reject':'cognition'}); break;
      case 'restore_cognition': result=await restoreCognitionCandidate(data_id,version); break;
      default: {
        const decision={confirm_cognition:'confirmed',revise_cognition:'revised',return_cognition:'returned',dispute_cognition:'disputed',hold_cognition:'transit'}[action];
        if(!decision) throw Error('未知的操作。');
        result=await reviewCognition(data_id,{decision,version,reason,edited}); break;
      }
    }
    if (!result) throw Error('记录不存在或已经处理，请刷新后再试。');
    return result;
  }

  return [
    {name:'library_overview',label:'统计四库',description:'查看本机四库页面当前实际条目总数。',inputSchema:schema({}),run:overview},
    {name:'semantic_library_search',label:'按含义搜索',description:'按含义搜索某一库的已索引资料，返回相似片段。',inputSchema:schema({bucket,query:text},['bucket','query']),
      run:async({bucket,query})=>{sourceFor(bucket);if(!query?.trim()||query.length>2000) throw Error('请填写简短的搜索问题。');
        return (await searchDatabaseSemantically({bucket,query,limit:10})).map(row=>({data_id:row.data_id,title:row.title,excerpt:row.preview,score:row.similarity}));}},
    {name:'browse_library',label:'查阅资料目录',description:'列举或搜索本机资料，问某库有哪些、主题概览时直接省略关键词，读取全部分页。transit=true 查中转区，deleted=true 查已删除且可恢复的条目。目录包含版本和修订号，可直接用于精准修改或删除。',inputSchema:schema({bucket,query:text,offset:integer,transit:{type:'boolean'},deleted:{type:'boolean'}},['bucket']),run:browse},
    {name:'read_library_entry',label:'读取资料正文',description:'按真实编号读取条目正文、字段及版本。长内容按 next_offset 续读。修改之前用此工具取得版本和 revision。',inputSchema:schema({bucket,data_id:text,offset:integer},['bucket','data_id']),run:readEntry},
    {name:'edit_library_entry',label:'修改资料',write:true,requiresApproval:false,description:'直接写回已入库条目，受设置中的“修改 AI Brain 资料与对话”总开关控制。所有库可以改标题。信息库可改原文；知识库可改摘要、内容、适用范围、领域、限制条件；认知库可改认知表述、适用范围、领域、限制条件、触发条件、例外和行动建议；工具库可改能力、依赖、发布方和类型。修改前读取真实条目、版本和修订号，changes 只传用户要求的字段。',inputSchema:schema({bucket,data_id:text,version:integer,revision:{type:['string','null']},changes:schema(changeFields)},['bucket','data_id','version','revision','changes']),
      run:async({bucket,data_id,version,revision,changes})=>{
        sourceFor(bucket);
        if(bucket==='information') return editInformation(data_id,version,changes);
        const r=await editLibraryEntry(bucket,data_id,{version,revision,changes},'think_agent');
        return {saved:true,bucket,data_id,revision:r.edit_revision,changed:Object.keys(changes)};
      }},
    {name:'move_analysis_queue_to_transit',label:'批量转入中转区',write:true,requiresApproval:false,description:'将“知识与工具分析”页面当前全部可处理的文本资料一次性转入中转区。仅处理信息库中已完成文本化且可进入分析队列的原始资料，并返回转移数量和部分标题。只有用户明确要求批量转入时调用。',inputSchema:schema({}),run:()=>moveAnalysisQueueToTransit({actor:'think_agent'})},
    {name:'delete_library_entry',label:'从资料库删除条目',write:true,requiresApproval:false,description:'直接从信息库、工具库、知识库或认知库移除单条记录，受设置中的“修改 AI Brain 资料与对话”总开关控制。删除会立即从资料库目录、检索、图谱和处理队列隐藏，保留原件、来源、分析历史和审计记录，并可通过 browse_library 的 deleted=true 查找后恢复。先从目录确认准确标题、编号、版本和修订号，再调用。',inputSchema:schema({bucket,data_id:text,title:text,version:integer,revision:{type:['string','null']}},['bucket','data_id','title','version','revision']),
      run:({bucket,data_id,title,version,revision})=>deleteLibraryEntry(bucket,data_id,{title,version,revision},'think_agent')},
    {name:'restore_deleted_library_entry',label:'恢复已删除资料',write:true,requiresApproval:false,description:'恢复之前由智库从资料库移除的单条记录。先用 browse_library 并设置 deleted=true 获取准确标题、编号、版本和修订号。',inputSchema:schema({bucket,data_id:text,title:text,version:integer,revision:{type:['string','null']}},['bucket','data_id','title','version','revision']),
      run:({bucket,data_id,title,version,revision})=>restoreDeletedLibraryEntry(bucket,data_id,{title,version,revision},'think_agent')},
    {name:'read_workflow',label:'查阅业务记录',description:'分页查询分析队列、分流、认知提炼与审核、OCR、操作历史（history_type）、审计、来源关系、智库项目和历史对话。chat_messages 用 data_id 和 offset 逐条读消息并取得 revision。',inputSchema:schema({section:choice(...sections),status:text,offset:integer,data_id:text,history_type:choice('codex','project_materials','media','storage')},['section']),run:workflow},
    {name:'edit_chat_workspace',label:'修改项目或历史对话',write:true,description:'按用户要求重命名项目、重命名或移动对话（value 为项目 ID 或 unfiled）、修改历史消息正文（带原 revision 和 message_index）。',inputSchema:schema({action:choice('rename_project','rename_chat','move_chat','edit_message'),id:text,value:text,revision:text,message_index:integer},['action','id','value']),run:editWorkspace},
    {name:'manage_entry',label:'处理资料',write:true,description:'办理条目移入中转区、恢复、验证工具、分流和认知审核。按当前记录的真实 ID、版本及用户要求操作；候选不能当作正式条目。',inputSchema:schema({action:choice(...actions),data_id:text,version:integer,reason:text,edited:schema({claim:text,subject_id:text,scope:text,decision_effect:text,operationalization:text})},['action','data_id']),run:transition},
  ];
}
