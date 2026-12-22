import test from 'node:test';
import assert from 'node:assert/strict';
import { isExplicitLibraryLookup } from '../library-intent.mjs';

test('ordinary conversation and general knowledge questions do not open library lookup tools', () => {
  for (const message of ['你好', '今天天气不错', '介绍一下向量数据库', '这个功能怎么用', '知识库是什么']) {
    assert.equal(isExplicitLibraryLookup(message), false, message);
  }
});

test('direct requests to retrieve saved records open library lookup tools', () => {
  for (const message of [
    '帮我查一下知识库里的向量检索方案',
    '列出信息库中待处理的资料',
    '我之前说过的视频制作要求有哪些？',
    '回忆一下我对 AI 视频制作的要求和习惯',
    '查看当前处理队列状态',
    '知识库里有哪些向量检索资料？',
    '当前待处理队列有多少条？',
  ]) {
    assert.equal(isExplicitLibraryLookup(message), true, message);
  }
});

test('explicit library edits and deletions open direct data tools', () => {
  for (const message of [
    '删除认知库里第一条数据',
    '删改知识库里这条条目',
    '修改知识库的适用范围',
    '编辑工具库中的部署步骤',
    '把信息库里这条资料移入中转区',
    '将知识与工具分析中的所有数据转入中转区',
    '恢复已删除的认知库条目',
  ]) {
    assert.equal(isExplicitLibraryLookup(message), true, message);
  }
});

test('an explicit request not to search takes precedence', () => {
  assert.equal(isExplicitLibraryLookup('不要查资料库，直接解释什么是向量检索'), false);
});
