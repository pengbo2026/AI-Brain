// Both wire formats stream into the same conversation view.
async function* events(response) {
  let buffer = '';
  const decoder = new TextDecoder();
  function decode(frame) {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    return data && data !== '[DONE]' ? JSON.parse(data) : null;
  }
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, {stream:true});
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const frame = decode(buffer.slice(0,match.index));
      buffer = buffer.slice(match.index + match[0].length);
      if (frame) yield frame;
    }
  }
  const last = decode(buffer + decoder.decode());
  if (last) yield last;
}

export async function modelReply(config, history, tools, signal, onText, invoke) {
  const responses = config.protocol === 'responses';
  const input = [...history];
  for (let round = 0; round < 40; round++) {
    const specs = tools.map(({name,description,inputSchema}) => {
      const fn = {name, description, parameters:inputSchema};
      return responses ? {type:'function', strict:false, ...fn} : {type:'function', function:fn};
    });
    const body = responses ? {input, store:false} : {messages:input};
    const response = await fetch(config.endpoint.replace(/\/$/, '') + (responses ? '/responses' : '/chat/completions'), {
      method:'POST', signal, redirect:'error',
      headers:{'Content-Type':'application/json', ...(config.key && {Authorization:'Bearer '+config.key})},
      body:JSON.stringify({...body, model:config.model, stream:true, ...(specs.length && {tools:specs})}),
    });
    if (!response.ok) throw Error('模型接口返回 HTTP ' + response.status + '，请检查接口地址、模型名称、密钥和额度。');
    let answer='', reasoning='', output=[], complete=false;
    const indexed = new Map();
    function append(text) { if (text) { answer += text; onText(text); } }
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      for await (const event of events(response)) {
        if (event.error || ['error','response.failed','response.incomplete'].includes(event.type)) throw Error('模型未完成本次回答，请重试。');
        if (responses) {
          if (event.type === 'response.output_text.delta') append(event.delta);
          if (event.type === 'response.completed') { output = event.response.output || []; complete = true; }
        } else {
          const choice = event.choices?.[0];
          if (!choice) continue;
          append(choice.delta?.content);
          reasoning += choice.delta?.reasoning_content || '';
          for (const item of choice.delta?.tool_calls || []) {
            const call = indexed.get(item.index) || {id:'',name:'',arguments:''};
            call.id ||= item.id;
            call.name += item.function?.name || '';
            call.arguments += item.function?.arguments || '';
            indexed.set(item.index,call);
          }
          if (choice.finish_reason) complete=true;
        }
      }
      if (!complete) throw Error('模型连接中断，请重试。');
    } else {
      const json = await response.json();
      if (responses) output = json.output || [];
      else {
        const msg = json.choices?.[0]?.message;
        append(msg?.content);
        reasoning = msg?.reasoning_content || '';
        for (const item of msg?.tool_calls || []) indexed.set(item.id,{id:item.id,...item.function});
      }
    }
    if (responses && !answer) for (const item of output) for (const part of item.content || []) if (part.type==='output_text') append(part.text);
    const calls = responses ? output.filter(c=>c.type==='function_call').map(c=>({...c,id:c.call_id})) : [...indexed.values()];
    if (!calls.length) {
      if (!answer) throw Error('模型返回空回复，请检查接口协议和模型名称。');
      return;
    }
    if (responses) input.push(...output.filter(item=>['message','function_call','reasoning'].includes(item.type)));
    else input.push({role:'assistant',content:answer||null,...(reasoning && {reasoning_content:reasoning}),tool_calls:calls.map(c=>({id:c.id,type:'function',function:{name:c.name,arguments:c.arguments}}))});
    for (const call of calls) {
      signal.throwIfAborted();
      const result = await invoke(call);
      if (responses) input.push({type:'function_call_output',call_id:call.id,output:result});
      else input.push({role:'tool',tool_call_id:call.id,content:result});
    }
  }
  throw Error('本轮工具调用已达到上限，可以继续追问。');
}
