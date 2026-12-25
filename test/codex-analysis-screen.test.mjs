import test from 'node:test';
import assert from 'node:assert/strict';
import {
  codexAnalysisScreeningVersion,
  screenCodexArtifact,
  screenCodexConversation,
  screenStoredCodexConversation,
} from '../codex-analysis-screen.mjs';
import { conversationMessageChunks } from '../conversation-analysis.mjs';

function parsed(users) {
  return { turns: users.map((user_message, index) => ({ turn_number: index + 1, user_message })) };
}

test('Codex analysis screening only auto-selects explicit approval or reusable workflow intent', () => {
  assert.equal(screenCodexConversation(parsed(['能帮我写一段 Python 代码吗？'])).analysis_eligibility, 'manual_only');
  const approval = screenCodexConversation(parsed(['帮我整理这个页面。', '很好，这就是我想要的效果。']));
  assert.equal(approval.analysis_eligibility, 'automatic');
  assert.match(approval.analysis_screening.reason, /明确认可/);
  assert.equal(screenCodexConversation(parsed(['这个结果不太好，请再改一下。'])).analysis_eligibility, 'manual_only');
  assert.equal(screenCodexConversation(parsed(['这个回答不是很满意。'])).analysis_eligibility, 'manual_only');
  const workflow = screenCodexConversation(parsed(['请把这个部署流程沉淀成可复用的 Skill。']));
  assert.equal(workflow.analysis_eligibility, 'automatic');
  assert.match(workflow.analysis_screening.reason, /Skill/);
  assert.equal(codexAnalysisScreeningVersion, 'codex-analysis-screen-v1');
});

test('Codex task output files stay manual unless a related session explicitly extracts a reusable document', () => {
  const ordinary = screenCodexArtifact({ sourceObjectType: 'codex_task_output', path: 'src/main.py' });
  assert.equal(ordinary.analysis_eligibility, 'manual_only');
  const workflow = screenCodexConversation(parsed(['请将这个流程总结为可复用的工作流文档。']));
  const reusableDoc = screenCodexArtifact({
    sourceObjectType: 'codex_task_output',
    path: 'workflow.md',
    relatedSessions: [{ parsed: parsed(['请将这个流程总结为可复用的工作流文档。']) }],
  });
  assert.equal(workflow.analysis_eligibility, 'automatic');
  assert.equal(reusableDoc.analysis_eligibility, 'automatic');
  assert.equal(screenCodexArtifact({
    sourceObjectType: 'codex_task_output',
    path: 'workflow.py',
    relatedSessions: [{ parsed: parsed(['请将这个流程总结为可复用的工作流文档。']) }],
  }).analysis_eligibility, 'manual_only');
});

test('existing saved session text can be screened during startup backfill', () => {
  const screened = screenStoredCodexConversation({
    extracted_text: '会话标题：安装流程\n\n第 1 轮\n用户\n请把安装流程整理为可复用的 Skill。\nCodex\n已整理。',
  });
  assert.equal(screened.analysis_eligibility, 'automatic');
});

test('selected question or answer chunks point to exact original character ranges', () => {
  const firstTurn = '第 1 轮\n用户\n如何避免版本混淆？\nCodex\n为每次构建记录版本号。';
  const secondTurn = '第 2 轮\n用户\n把做法整理成流程。\nCodex\n可以，先记录来源，再校验版本。';
  const prefix = '会话标题：测试\n会话 ID：x\n项目目录：/project\n会话开始时间：未知\n\n';
  const extracted_text = prefix + firstTurn + '\n\n' + secondTurn;
  const firstStart = prefix.length;
  const secondStart = firstStart + firstTurn.length + 2;
  const record = {
    data_id: 'mat_test',
    asset_version: 1,
    extracted_text,
    source: { conversation_turns: [
      { turn_number: 1, start: firstStart, end: firstStart + firstTurn.length },
      { turn_number: 2, start: secondStart, end: secondStart + secondTurn.length },
    ] },
  };
  const chunks = conversationMessageChunks(record, [
    { turn_number: 1, roles: ['user'] },
    { turn_number: 2, roles: ['assistant'] },
  ]);
  assert.deepEqual(chunks.map((chunk) => [chunk.turn_number, chunk.role, chunk.text]), [
    [1, 'user', '如何避免版本混淆？'],
    [2, 'assistant', '可以，先记录来源，再校验版本。'],
  ]);
  for (const chunk of chunks) {
    const [, start, end] = /^character_range:(\d+)-(\d+)$/.exec(chunk.source_locator);
    assert.equal(extracted_text.slice(Number(start), Number(end)), chunk.text);
  }
});
