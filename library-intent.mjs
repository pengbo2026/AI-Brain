export function isExplicitLibraryLookup(text = '') {
  const message = String(text).trim().toLowerCase();
  if (!message) return false;

  const dataContext = /(?:信息库|知识库|工具库|认知库|资料库|库内|数据库|本地资料|入库记录|采集记录|导入记录|处理队列|待处理|处理状态|分流记录|审核记录|运行日志|操作日志|历史(?:聊天|会话|对话|记录)|聊天记录|项目列表|知识与工具分析|知识工具分析|分析队列|分析页|中转区)/u.test(message);
  const libraryChange = /(?:删除|删掉|删改|移除|修改|编辑|改写|更新|更正|写入|移入中转区|转入中转区|送入中转区|放入中转区|恢复入库|恢复)/u.test(message);
  if (libraryChange && dataContext) return true;
  if (/(?:不要|别|无需|不用)\s*(?:再)?\s*(?:查|搜索|检索|读取|浏览)/u.test(message)) return false;

  const lookupAction = /(?:查询|查找|查阅|查看|查一下|查一查|查(?:信息库|知识库|工具库|认知库|资料库|库内|历史记录|历史对话)|搜索|搜一下|检索|读取|读一下|浏览|找(?:一下|出|到|一找)?|列(?:出|举)|统计|回忆|复盘|梳理|盘点|归纳|总结)/u.test(message);
  const personalContext = /(?:我之前|我以前|我曾经|以前的?对话|之前的?对话|历史(?:聊天|会话|对话|记录)|我对.{0,32}(?:要求|习惯|偏好|规则)|我的(?:要求|习惯|偏好|规则)|你记得我)/u.test(message);
  const personalQuestion = /(?:有哪些|有什么|是什么|什么要求|怎么说|提过什么|说过什么)/u.test(message);
  const libraryContentsQuestion = /(?:信息库|知识库|工具库|认知库|资料库)(?:里|中|内)(?:都)?/u.test(message)
    && /(?:有哪些|有什么|收录|保存|记录|条目|内容)/u.test(message);
  const workflowQuestion = /(?:处理队列|待处理|分流记录|审核记录|运行日志|操作日志|入库记录|采集记录|导入记录)/u.test(message)
    && /(?:有哪些|有什么|多少|当前|现在|状态|记录)/u.test(message);

  return (lookupAction && dataContext)
    || (personalContext && (personalQuestion || lookupAction))
    || libraryContentsQuestion
    || workflowQuestion;
}

