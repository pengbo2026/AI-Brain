import unittest

from server import system_prompt_for, validate_request, validate_result


class AnalysisAgentContractTests(unittest.TestCase):
    def setUp(self):
        self.request = {
            "data_id": "mat_test123",
            "trace_id": "tr_test123",
            "source_version": 1,
            "title": "脱敏样本",
            "source_object_type": "codex_task_output",
            "chunks": [
                {
                    "chunk_id": "chunk_1",
                    "source_locator": "character_range:0-54",
                    "text": "使用 PostgreSQL 保存结构化数据，并用 pgvector 做语义检索。",
                },
            ],
        }

    def test_request_requires_stable_source_identity_and_location(self):
        self.assertEqual(validate_request(self.request)["data_id"], "mat_test123")
        invalid_request = {**self.request, "chunks": [{"chunk_id": "chunk_1", "text": "没有来源位置"}]}
        with self.assertRaises(ValueError):
            validate_request(invalid_request)

    def test_human_selected_target_is_validated_and_given_to_the_agent_as_a_routing_hint(self):
        request = {**self.request, "preferred_bucket": "knowledge"}
        self.assertEqual(validate_request(request)["preferred_bucket"], "knowledge")
        self.assertIn("人工指定的目标库：knowledge", system_prompt_for(request))
        self.assertIn("只在证据支持时输出标签 knowledge", system_prompt_for(request))
        with self.assertRaises(ValueError):
            validate_request({**self.request, "preferred_bucket": "information"})

    def test_conversation_summary_requires_bounded_batch_context_and_adds_synthesis_guidance(self):
        summary = {
            "mode": "codex_session_synthesis",
            "batch_count": 1,
            "turn_count": 2,
            "batch_findings": [{"batch_number": 1, "turn_numbers": [1, 2], "routes": [], "association_tags": []}],
        }
        request = {**self.request, "conversation_summary": summary}
        self.assertEqual(validate_request(request)["conversation_summary"], summary)
        self.assertIn("会话级汇总阶段", system_prompt_for(request))
        with self.assertRaises(ValueError):
            validate_request({**self.request, "conversation_summary": {**summary, "mode": "other"}})
        with self.assertRaises(ValueError):
            validate_request({**self.request, "conversation_summary": {**summary, "batch_findings": []}})
    def test_codex_conversation_batches_keep_the_turn_context_prompt(self):
        request = {**self.request, "source_object_type": "codex_conversation"}
        self.assertIn("完整问答轮次", system_prompt_for(request))
    def test_classification_rejects_invented_evidence(self):
        result = {
            "status": "classified",
            "routes": [
                {
                    "label": "knowledge",
                    "chunk_ids": ["chunk_1"],
                    "confidence": 0.8,
                    "rationale": "描述可复用的技术方法。",
                    "evidence": [{
                        "chunk_id": "chunk_1",
                        "quote": "使用 PostgreSQL 保存结构化数据",
                    }],
                    "candidate": {
                        "title": "PostgreSQL 与 pgvector",
                        "summary": "用 PostgreSQL 保存结构化数据并执行语义检索。",
                        "content": "使用 PostgreSQL 保存结构化数据，并用 pgvector 做语义检索。",
                        "subtype": "method",
                        "domain": "data_infrastructure",
                        "scope": "",
                        "limitations": "",
                        "capabilities": [],
                        "dependencies": [],
                        "side_effect_class": "none",
                        "publisher": "",
                    },
                },
            ],
        }
        self.assertEqual(validate_result(result, self.request)["routes"], result["routes"])
        result["routes"][0]["evidence"][0]["quote"] = "PostgreSQL 自动判断认知"
        with self.assertRaises(ValueError):
            validate_result(result, self.request)

    def test_cognition_is_only_a_signal_and_requires_source_evidence(self):
        result = {
            "status": "classified",
            "routes": [
                {
                    "label": "cognition_signal",
                    "chunk_ids": ["chunk_1"],
                    "confidence": 0.7,
                    "rationale": "出现了判断规则线索，等待独立认知 Agent 处理。",
                    "evidence": [{"chunk_id": "chunk_1", "quote": "并用 pgvector 做语义检索"}],
                    "candidate": None,
                },
            ],
        }
        self.assertEqual(validate_result(result, self.request)["routes"][0]["label"], "cognition_signal")
        result["routes"][0]["evidence"] = []
        with self.assertRaises(ValueError):
            validate_result(result, self.request)


    def signal(self, *quotes):
        return {
            "label": "cognition_signal",
            "chunk_ids": ["chunk_1"],
            "confidence": 0.8,
            "rationale": "验证引文",
            "evidence": [{"chunk_id": "chunk_1", "quote": quote} for quote in quotes],
            "candidate": None,
        }

    def test_formatting_differences_are_restored_to_the_exact_original(self):
        source = '🎙️ 使用 “ＡＩ” 记录，\r\n再复核 １０ 次。'
        self.request["chunks"][0]["text"] = source
        quote = '使用"AI"记录, 再复核10次.'
        result = validate_result({
            "status": "classified", "routes": [self.signal(quote)],
            "association_tags": [{"tag": "复核", "evidence": "再复核10次"}],
        }, self.request)
        self.assertEqual(result["routes"][0]["evidence"][0]["quote"], source[source.index('使用'):])
        self.assertEqual(result["association_tags"][0]["evidence"], '再复核 １０ 次')
        self.assertEqual(result["evidence_check"]["repaired_quotes"], 2)
        self.assertEqual(self.request["chunks"][0]["text"], source)

    def test_bad_evidence_does_not_discard_other_quotes_or_routes(self):
        valid = self.signal("虚构的引文", "使用PostgreSQL保存结构化数据")
        invalid = self.signal("原文没有这些字")
        invalid["label"] = "tool"
        invalid["candidate"] = {"title": "工具", "summary": "工具说明"}
        result = validate_result({"status": "classified", "routes": [invalid, valid, self.signal()]}, self.request)
        self.assertEqual(len(result["routes"]), 1)
        self.assertEqual(result["routes"][0]["evidence"], [
            {"chunk_id": "chunk_1", "quote": "使用 PostgreSQL 保存结构化数据"},
        ])
        check = result["evidence_check"]
        self.assertEqual(check["skipped_quotes"], 2)
        self.assertEqual([item["number"] for item in check["skipped_routes"]], [1, 3])
        self.assertEqual(check["repaired_quotes"], 1)

    def test_normalization_does_not_guess_at_meaning_or_ambiguous_locations(self):
        self.request["chunks"][0]["text"] = "数值为 -1.5 秒，禁止自动发布。按原文，核实。按原文，核实。not able。"
        for quote in ["数值为1.5秒", "数值为-15秒", "数值为-1.6秒", "数值为-1.5分", "允许自动发布", "按原文,核实", "notable", "原文"]:
            with self.subTest(quote=quote), self.assertRaisesRegex(ValueError, "重新分析"):
                validate_result({"status": "classified", "routes": [self.signal(quote)]}, self.request)

    def test_evidence_must_come_from_a_declared_chunk(self):
        self.request["chunks"].append({"chunk_id": "chunk_2", "text": "其他片段的句子。"})
        route = self.signal("使用 PostgreSQL", "其他片段的句子")
        route["evidence"][1]["chunk_id"] = "chunk_2"
        route["evidence"].append({"chunk_id": "missing", "quote": "使用 PostgreSQL"})
        result = validate_result({"status": "classified", "routes": [route]}, self.request)
        self.assertEqual(result["routes"][0]["evidence"], route["evidence"][:1])
        self.assertEqual(result["evidence_check"]["skipped_quotes"], 2)

    def test_only_provisional_batches_can_defer_all_unverified_routes(self):
        request = {**self.request, "source_object_type": "codex_conversation"}
        result = {"status": "classified", "routes": [self.signal("原文没有")]}
        batch = validate_result(result, {**request, "conversation_batch": {"batch_number": 1}})
        self.assertEqual(batch["status"], "needs_review")
        self.assertEqual(batch["routes"], [])
        self.assertTrue(batch["evidence_check"]["retry_from_source"])
        self.assertEqual(len(batch["evidence_check"]["skipped_routes"]), 1)
        with self.assertRaisesRegex(ValueError, "重新分析"):
            validate_result(result, {**request, "conversation_summary": {"mode": "codex_session_synthesis"}})

    def test_contract_conflicts_are_checked_before_skipping_invalid_quotes(self):
        empty = validate_result({"status": "no_candidates", "routes": []}, self.request)
        self.assertEqual(empty["status"], "no_candidates")
        route = self.signal("无效的引文")
        with self.assertRaisesRegex(ValueError, "无候选状态不应包含分类结果"):
            validate_result({"status": "no_candidates", "routes": [route]}, self.request)
        route["candidate"] = {"title": "不应生成的草稿"}
        with self.assertRaisesRegex(ValueError, "认知信号或非分流分类不能生成条目草稿"):
            validate_result({"status": "classified", "routes": [route]}, self.request)


if __name__ == "__main__":
    unittest.main()


