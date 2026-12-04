import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectArtifacts } from './gh-artifact-retention.mjs';

const HOUR = 3600 * 1000;
const NOW = Date.parse('2026-12-04T00:00:00Z');

function artifact(id, { hoursAgo = 1, workflowId = 1, expired = false, mb = 1 } = {}) {
  const ts = new Date(NOW - hoursAgo * HOUR).toISOString();
  return {
    id,
    name: `artifact-${id}`,
    size_in_bytes: mb * 1024 ** 2,
    expired,
    created_at: ts,
    updated_at: ts,
    workflow_run: { id: workflowId, workflow_id: workflowId },
  };
}

test('keeps the newest N artifacts per workflow', () => {
  const artifacts = [
    artifact(1, { hoursAgo: 100, workflowId: 7 }),
    artifact(2, { hoursAgo: 90, workflowId: 7 }),
    artifact(3, { hoursAgo: 80, workflowId: 7 }),
    artifact(4, { hoursAgo: 70, workflowId: 7 }),
    artifact(5, { hoursAgo: 60, workflowId: 7 }),
  ];
  const { selected, kept } = selectArtifacts(artifacts, {
    keepPerWorkflow: 3,
    minAgeHours: 24,
    now: NOW,
  });

  assert.deepEqual(kept.map((a) => a.id).sort(), [3, 4, 5]);
  assert.deepEqual(selected.map((a) => a.id).sort(), [1, 2]);
});

test('never deletes artifacts younger than the minimum age', () => {
  const artifacts = [
    artifact(1, { hoursAgo: 1 }),
    artifact(2, { hoursAgo: 2 }),
    artifact(3, { hoursAgo: 3 }),
    artifact(4, { hoursAgo: 4 }),
  ];
  const { selected } = selectArtifacts(artifacts, {
    keepPerWorkflow: 1,
    minAgeHours: 24,
    now: NOW,
  });
  assert.equal(selected.length, 0);
});

test('expired artifacts are always candidates', () => {
  const artifacts = [
    artifact(1, { hoursAgo: 100 }),
    artifact(2, { hoursAgo: 100, expired: true }),
  ];
  const { selected } = selectArtifacts(artifacts, {
    keepPerWorkflow: 5,
    minAgeHours: 24,
    now: NOW,
  });
  assert.deepEqual(selected.map((a) => a.id), [2]);
});

test('workflows are ranked independently', () => {
  const artifacts = [
    artifact(1, { hoursAgo: 100, workflowId: 1 }),
    artifact(2, { hoursAgo: 200, workflowId: 1 }),
    artifact(3, { hoursAgo: 300, workflowId: 2 }),
  ];
  const { kept } = selectArtifacts(artifacts, {
    keepPerWorkflow: 1,
    minAgeHours: 24,
    now: NOW,
  });
  // The newest artifact of each workflow survives; #2 is the stale one.
  assert.deepEqual(kept.map((a) => a.id).sort(), [1, 3]);
});
