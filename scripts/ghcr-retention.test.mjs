import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computePlan, clusterWaves, isChurnTag, buildChurnTest, ownershipVerdict } from './ghcr-retention.mjs';

const MIN = 60_000;
const T0 = Date.parse('2026-12-04T00:00:00Z');

// Stacks are spaced further apart than the wave gap so each one is its own wave.
const STACK_SPACING = 300;

/** Build a version list newest-first; `at` is minutes before T0. */
function version(id, atMinutes, tags = [], digest = `sha256:${id.toString().padStart(64, '0')}`) {
  return { id, digest, createdMs: T0 - atMinutes * MIN, tags };
}

/** One buildx push: a tagged index plus its platform children. */
function stack(startMinutes, tags = [], children = 2) {
  const out = [version(startMinutes * 100, startMinutes, tags)];
  for (let i = 1; i <= children; i++) {
    out.push(version(startMinutes * 100 + i, startMinutes + i / 60));
  }
  return out;
}

const flatten = (...stacks) => stacks.flat();
const noGrace = { graceHours: 0 };

test('churn tags are recognised and release tags are not', () => {
  for (const t of [
    'sha-abc1234',
    'sha256-' + 'a'.repeat(64),
    'a'.repeat(40),
    'amd64-1a2b3c',
    'pkg-0123456789abcdef0123456789abcdef',
  ]) {
    assert.equal(isChurnTag(t), true, t);
  }
  for (const t of ['latest', 'latest-rc', 'v0.18.15', 'nightly', '0.3.9', 'main', 'beta', 'main-abcdef0']) {
    assert.equal(isChurnTag(t), false, t);
  }
});

test('waves split only on gaps larger than the threshold', () => {
  const versions = [
    version(1, 0),
    version(2, 5),
    version(3, 29),
    version(4, 60), // 31 minutes after #3 -> new wave
    version(5, 61),
  ];
  const waves = clusterWaves(versions, 30);
  assert.deepEqual(
    waves.map((w) => w.map((v) => v.id)),
    [
      [1, 2, 3],
      [4, 5],
    ]
  );
});

test('keeps the three newest stacks and prunes the rest', () => {
  const oldest = stack(STACK_SPACING * 3, ['v1.0.0']);
  const versions = flatten(
    stack(0, ['latest']),
    stack(STACK_SPACING, ['v1.2.0']),
    stack(STACK_SPACING * 2, ['v1.1.0']),
    oldest
  );

  const plan = computePlan(versions, new Map(), { protectReleaseTags: false, ...noGrace });

  assert.equal(plan.waves.length, 4);
  assert.equal(plan.keep.size, 9);
  assert.deepEqual(
    plan.candidates.map((v) => v.id).sort((a, b) => a - b),
    oldest.map((v) => v.id).sort((a, b) => a - b)
  );
});

test('the grace window suppresses pruning of recent stacks', () => {
  const versions = flatten(
    stack(0, ['latest']),
    stack(STACK_SPACING, ['v1.2.0']),
    stack(STACK_SPACING * 2, ['v1.1.0']),
    stack(STACK_SPACING * 3, ['v1.0.0'])
  );

  const plan = computePlan(versions, new Map(), { protectReleaseTags: false, graceHours: 12 });
  assert.equal(plan.candidates.length, 0);
});

test('never deletes a child that a surviving index still needs', () => {
  const old = stack(STACK_SPACING * 3, ['v0.9.0']);
  const versions = flatten(
    stack(0, ['latest']),
    stack(STACK_SPACING, ['v1.1.0']),
    stack(STACK_SPACING * 2, ['v1.0.0']),
    old
  );
  // The old index stays reachable through its tag, so its children matter.
  const children = new Map(old.map((v) => [v.digest, old.slice(1).map((c) => c.digest)]));

  const plan = computePlan(versions, children, { protectReleaseTags: true, ...noGrace });
  const deleted = new Set(plan.candidates.map((v) => v.digest));

  // Regardless of wave membership, every child of a kept index must survive,
  // otherwise `v0.9.0` would resolve to a broken manifest list.
  for (const [digest, kids] of children) {
    if (!plan.keep.has(digest)) continue;
    for (const kid of kids) {
      assert.equal(deleted.has(kid), false, `child of kept index ${digest} must survive`);
      assert.equal(plan.keep.has(kid), true);
    }
  }
});

test('a release tag keeps its newest carrier out of the delete set', () => {
  const tagged = stack(STACK_SPACING * 4, ['v1.8.0']);
  const versions = flatten(
    stack(0, ['latest']),
    stack(STACK_SPACING, ['v2.0.0']),
    stack(STACK_SPACING * 2, ['v1.9.0']),
    tagged
  );

  const plan = computePlan(versions, new Map(), { protectReleaseTags: true, ...noGrace });

  assert.equal(plan.keep.get(tagged[0].digest), 'tag:v1.8.0');
});

test('protected digests are honoured even when old', () => {
  const pinned = stack(STACK_SPACING * 4, ['legacy-pin']);
  const versions = flatten(
    stack(0, ['latest']),
    stack(STACK_SPACING, ['v1.1.0']),
    stack(STACK_SPACING * 2, ['v1.0.0']),
    pinned
  );

  const plan = computePlan(versions, new Map(), {
    protectReleaseTags: false,
    ...noGrace,
    protectedDigests: new Set([pinned[0].digest]),
  });

  assert.equal(plan.candidates.some((v) => v.digest === pinned[0].digest), false);
  assert.equal(plan.keep.get(pinned[0].digest), 'protected-digest');
});

test('a kept index keeps children that the cutoff alone would prune', () => {
  // A two-platform index whose children were pushed 10 hours after the index,
  // well past the retention cutoff, but the index is still tagged.
  const index = version(70000, 300, ['v0.5.0']);
  const childA = version(70001, 900);
  const childB = version(70002, 901);
  const versions = flatten(
    stack(0, ['latest']),
    stack(STACK_SPACING, ['v1.1.0']),
    stack(STACK_SPACING * 2, ['v1.0.0']),
    [index, childA, childB]
  );
  const children = new Map([[index.digest, [childA.digest, childB.digest]]]);

  const plan = computePlan(versions, children, { protectReleaseTags: true, graceHours: 0 });
  const deleted = new Set(plan.candidates.map((v) => v.digest));

  assert.equal(plan.keep.has(index.digest), true);
  assert.equal(deleted.has(childA.digest), false);
  assert.equal(deleted.has(childB.digest), false);
});

test('derived churn tags are recognised from the package tag list', () => {
  const churn = buildChurnTest([
    'code',
    'code-slim',
    'code-slim-nonroot',
    'code-slim-56c7d4a',
    'code-slim-nonroot-56c7d4a',
    'matrix',
    'main',
  ]);
  // Per-commit variants of a real tag are churn.
  assert.equal(churn('code-slim-56c7d4a'), true);
  assert.equal(churn('code-slim-nonroot-56c7d4a'), true);
  // The base variant is a real, human-meaningful tag.
  assert.equal(churn('code-slim'), false);
  assert.equal(churn('code-slim-nonroot'), false);
  assert.equal(churn('matrix'), false);
  // A suffixed tag whose base is unknown stays protected rather than guessed at.
  assert.equal(churn('unknown-base-deadbee'), false);
  // `<branch>-<sha>` is churn because the bare branch tag also exists.
  assert.equal(churn('main-abcdef0'), true);
  // A long hex suffix is a commit id even when the bare branch tag is absent.
  assert.equal(churn('main-17e48caf8a91'), true);
  // 40-hex bases are churn no matter the suffix.
  assert.equal(churn('399f5bc993515d0a2d8f832e4386d5b8e504f9b9-matrix-acpx'), true);
});

test('`:latest` is protected even when release-tag protection is off', () => {
  const latest = stack(STACK_SPACING * 4, ['latest']);
  const versions = flatten(
    stack(0, ['main']),
    stack(STACK_SPACING, ['v1.1.0']),
    stack(STACK_SPACING * 2, ['v1.0.0']),
    latest
  );

  const plan = computePlan(versions, new Map(), { protectReleaseTags: false, ...noGrace });
  assert.equal(plan.keep.get(latest[0].digest), 'tag:latest');
});

test('a package the repository does not publish is refused, not silently skipped', () => {
  const own = new Set(['my-package']);

  // Dry runs never refuse — you want the full report.
  assert.equal(
    ownershipVerdict({ pkg: 'someone-else', prunable: 5, deleting: false, ownPackages: own }),
    'proceed'
  );
  // Nothing to delete means nothing to refuse.
  assert.equal(
    ownershipVerdict({ pkg: 'someone-else', prunable: 0, deleting: true, ownPackages: own }),
    'proceed'
  );
  // Owned package proceeds.
  assert.equal(
    ownershipVerdict({ pkg: 'my-package', prunable: 5, deleting: true, ownPackages: own }),
    'proceed'
  );
  // Foreign package with work to do is refused rather than 404-ing quietly.
  assert.equal(
    ownershipVerdict({ pkg: 'someone-else', prunable: 5, deleting: true, ownPackages: own }),
    'skip-not-owned'
  );
  // An empty OWN_PACKAGES means "no ownership filtering" (PAT run).
  assert.equal(
    ownershipVerdict({ pkg: 'someone-else', prunable: 5, deleting: true, ownPackages: new Set() }),
    'proceed'
  );
});

test('a runaway burst is capped even though it is one stack', () => {
  // One hour of continuous pushes: 40 versions, each its own tag, no gaps.
  const burst = [];
  for (let i = 0; i < 40; i++) {
    burst.push(version(1000 + i, i * 0.5, [`dev-${i}`]));
  }
  const versions = flatten(burst);
  const waves = clusterWaves(versions, 30);
  assert.equal(waves.length, 1, 'the burst really is a single stack');

  const uncapped = computePlan(versions, new Map(), { protectReleaseTags: false, ...noGrace });
  assert.equal(uncapped.candidates.length, 0, 'wave membership alone keeps everything');

  const capped = computePlan(versions, new Map(), {
    protectReleaseTags: false,
    ...noGrace,
    maxVersions: 5,
  });
  assert.equal(capped.candidates.length, 35);
  // ids ascend from newest to oldest, so the survivors are the newest five.
  assert.deepEqual(
    [...capped.keep.keys()].map((d) => versions.find((v) => v.digest === d).id).sort((a, b) => a - b),
    [1000, 1001, 1002, 1003, 1004]
  );
});

test('the version cap never drops an untagged child of a kept index', () => {
  const index = version(50000, 10, ['dev-a']);
  const childA = version(50001, 10);
  const childB = version(50002, 10);
  const older = [version(50010, 400, ['dev-b']), version(50011, 401, ['dev-c'])];
  const versions = flatten([index, childA, childB], older);
  const children = new Map([[index.digest, [childA.digest, childB.digest]]]);

  const plan = computePlan(versions, children, {
    protectReleaseTags: false,
    ...noGrace,
    maxVersions: 1,
  });
  // Index survives, so both platform children must too.
  assert.equal(plan.keep.has(index.digest), true);
  assert.equal(plan.keep.has(childA.digest), true);
  assert.equal(plan.keep.has(childB.digest), true);
  assert.equal(plan.candidates.length, 2);
});

test('a package with fewer stacks than the keep target loses nothing', () => {
  const versions = flatten(stack(0, ['latest']), stack(STACK_SPACING, ['v1.0.0']));
  const plan = computePlan(versions, new Map(), noGrace);
  assert.equal(plan.candidates.length, 0);
  assert.equal(plan.keep.size, versions.length);
});
