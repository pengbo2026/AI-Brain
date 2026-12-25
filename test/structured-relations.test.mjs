import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryRelationTypes, validateLibraryRelationInput } from '../database.mjs';

const validInput = {
  subject_data_id: 'mat_subject',
  object_data_id: 'mat_object',
  relation_type: 'supports',
  evidence_data_id: 'mat_source',
  evidence_text: '原文说明了这个方法对该结论的支持关系。',
  source_locator: '第 3 段',
};

test('structured relation input is trimmed and keeps source evidence', () => {
  const result = validateLibraryRelationInput({
    ...validInput,
    subject_data_id: ' mat_subject ',
    evidence_text: '  原文说明了这个方法对该结论的支持关系。  ',
  });

  assert.equal(result.subject_data_id, 'mat_subject');
  assert.equal(result.evidence_text, '原文说明了这个方法对该结论的支持关系。');
  assert.equal(result.evidence_data_id, 'mat_source');
  assert.equal(result.source_locator, '第 3 段');
});

test('structured relation input supports a manual note without a source record', () => {
  const result = validateLibraryRelationInput({
    ...validInput,
    evidence_data_id: '',
    source_locator: '',
  });

  assert.equal(result.evidence_data_id, null);
  assert.equal(result.source_locator, null);
});

test('structured relation input rejects self-links, unknown types and missing evidence', () => {
  assert.throws(
    () => validateLibraryRelationInput({ ...validInput, object_data_id: validInput.subject_data_id }),
    error => error.status === 400,
  );
  assert.throws(
    () => validateLibraryRelationInput({ ...validInput, relation_type: 'maybe_related' }),
    error => error.status === 400,
  );
  assert.throws(
    () => validateLibraryRelationInput({ ...validInput, evidence_text: '   ' }),
    error => error.status === 400,
  );
});

test('relation vocabulary has user-facing Chinese labels', () => {
  assert.equal(libraryRelationTypes.depends_on, '依赖于');
  assert.equal(libraryRelationTypes.applies_to, '适用于');
  assert.equal(Object.keys(libraryRelationTypes).length, 8);
});