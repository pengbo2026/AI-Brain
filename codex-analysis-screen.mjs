const codexAnalysisScreeningVersion = 'codex-analysis-screen-v1';
const reusableWorkflowFileExtensions = new Set(['.md', '.mdx', '.yaml', '.yml', '.toml', '.json', '.docx', '.pdf']);

const explicitWorkflowAction = /(?:提炼|沉淀|固化|抽取|总结|整理|创建|编写|生成|封装|转成|转化|制作|做成|复用)/i;
const workflowObject = /(?:skill|技能|工作流|流程|sop|模板|规范|操作指南|可复用|复用)/i;
const approvalSignal = /(?:正是我想要|符合预期|效果(?:很好|不错)|(?<!不)(?:很好|非常好|特别好|挺好)|(?:非常|特别|挺|确实|真的)?(?:好用|满意|棒)|太好了|这就对了|解决了|可以了|就按这个|按这个方案|确认通过|我认可|采用这个|没问题了|(?<!不)不错)/i;
const rejectionSignal = /(?:但是|不过|不对|不行|不好|还要|需要修改|再改|失败|错误|有问题|没有解决|不是很满意|不满意)/i;

function workflowIntentIn(messages) {
  return messages.find((message) => {
    const text = String(message || '');
    return explicitWorkflowAction.test(text) && workflowObject.test(text);
  }) || null;
}

function explicitApprovalIn(messages) {
  const latest = String(messages.at(-1) || '').trim();
  if (!latest || rejectionSignal.test(latest) || !approvalSignal.test(latest)) return null;
  return latest;
}

function excerpt(message) {
  return String(message || '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function screeningMetadata({ eligible, reason, signal, kind = 'conversation' }) {
  return {
    analysis_eligibility: eligible ? 'automatic' : 'manual_only',
    analysis_screening_version: codexAnalysisScreeningVersion,
    analysis_screening: {
      kind,
      reason,
      signal: excerpt(signal),
      screened_at: new Date().toISOString(),
    },
  };
}

export function screenCodexConversation(parsedSession) {
  const userMessages = (parsedSession?.turns || [])
    .map((turn) => String(turn.user_message || turn.user || '').trim())
    .filter(Boolean);
  const workflowIntent = workflowIntentIn(userMessages);
  if (workflowIntent) {
    return screeningMetadata({
      eligible: true,
      reason: '用户明确要求提炼、沉淀或复用 Skill / 工作流',
      signal: workflowIntent,
      kind: 'conversation',
    });
  }
  const approval = explicitApprovalIn(userMessages);
  if (approval) {
    return screeningMetadata({
      eligible: true,
      reason: '会话最后一条用户消息明确认可结果',
      signal: approval,
      kind: 'conversation',
    });
  }
  return screeningMetadata({
    eligible: false,
    reason: '未检测到明确认可或 Skill / 工作流提炼意愿，保留在信息库供手动选择',
    signal: userMessages.at(-1) || '',
    kind: 'conversation',
  });
}

export function screenCodexArtifact({ sourceObjectType, path, relatedSessions = [] }) {
  if (sourceObjectType !== 'codex_task_output') {
    return screeningMetadata({ eligible: true, reason: '结构化 Codex 配置资料按原有流程分析', signal: sourceObjectType, kind: 'artifact' });
  }

  const extension = String(path || '').match(/\.[^.\\/]+$/)?.[0]?.toLowerCase() || '';
  const workflowSession = relatedSessions.map((session) => ({
    session,
    screening: session?.analysis_screening
      ? session.analysis_screening
      : session?.source?.analysis_screening
        ? session.source.analysis_screening
        : session?.parsed
          ? screenCodexConversation(session.parsed).analysis_screening
          : null,
  })).find(({ screening }) => screening?.reason === '用户明确要求提炼、沉淀或复用 Skill / 工作流');
  const eligible = Boolean(workflowSession && reusableWorkflowFileExtensions.has(extension));
  return screeningMetadata({
    eligible,
    reason: eligible
      ? '文件关联到明确的 Skill / 工作流提炼请求，且属于可复用文档或配置'
      : '任务产出文件默认仅登记。需要时可从信息库手动送入分析',
    signal: workflowSession?.screening?.signal || path,
    kind: 'artifact',
  });
}

export function screenStoredCodexConversation(record) {
  const text = String(record?.extracted_text || '');
  const turns = [];
  const pattern = /(?:^|\n\n)第\s+(\d+)\s+轮\n用户\n([\s\S]*?)\nCodex\n([\s\S]*?)(?=\n\n第\s+\d+\s+轮\n|$)/g;
  for (const match of text.matchAll(pattern)) turns.push({ turn_number: Number(match[1]), user_message: match[2] });
  return screenCodexConversation({ turns });
}

export { codexAnalysisScreeningVersion };
