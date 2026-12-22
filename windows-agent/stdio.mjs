import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const clients=new Map();
export async function closeClients() {
  for (const {client,timer} of clients.values()) {
    clearTimeout(timer);
    await client.close().catch(()=>{});
  }
  clients.clear();
}
export async function stdio({session,operation,args},signal,workspace) {
  if(operation==='stdio_open') {
    const client=new Client({name:'ai-brain-windows',version:'1.0'});
    const transport=new StdioClientTransport({command:args.command,args:args.args,cwd:workspace,stderr:'ignore'});
    try {
      await client.connect(transport,{signal,timeout:18000});
      const items=[];
      let cursor;
      do {
        const page=await client.listTools({cursor},{signal,timeout:12000});
        items.push(...page.tools);
        cursor=page.nextCursor;
      } while(cursor);
      const timer=setTimeout(()=>{clients.delete(session);client.close().catch(()=>{});},1900000).unref();
      clients.set(session,{client,timer});
      return items;
    } catch(error) {await client.close().catch(()=>{}); throw error;}
  }
  const entry=clients.get(session);
  if(!entry) throw Error('MCP 会话已关闭。');
  if(operation==='stdio_call') return entry.client.callTool({name:args.name,arguments:args.args},undefined,{signal,timeout:90000});
  clearTimeout(entry.timer);
  clients.delete(session);
  await entry.client.close();
  return {closed:true};
}
