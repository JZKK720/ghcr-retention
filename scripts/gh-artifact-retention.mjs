#!/usr/bin/env node
/**
 * GitHub Actions artifact retention.
 *
 * Artifacts are the other half of the storage bill: a chatty workflow can park
 * thousands of build outputs in a repository even after its container images
 * have been pruned. This deletes every artifact that is not one of the newest
 * KEEP_PER_WORKFLOW artifacts of its workflow, and always keeps anything younger
 * than MIN_AGE_HOURS so a run still reading its own output is never broken.
 *
 * Deletion is opt-in: without DELETE=true the run only reports.
 */

const API = 'https://api.github.com';
const { pathToFileURL } = await import('node:url');

const env = (k, d = '') => (process.env[k] ?? d).toString().trim();

const TOKEN = env('GH_TOKEN') || env('GITHUB_TOKEN');
const OWNER = env('ARTIFACT_OWNER') || env('GITHUB_REPOSITORY_OWNER');
const KEEP_PER_WORKFLOW = Number(env('KEEP_PER_WORKFLOW', '3'));
const MIN_AGE_HOURS = Number(env('MIN_AGE_HOURS', '24'));
const CONCURRENCY = Number(env('CONCURRENCY', '6'));
const MAX_DELETE = Number(env('MAX_DELETE', '6000'));
const DELETE = env('DELETE').toLowerCase() === 'true';
const REPOS = env('REPOS')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function fail(msg) {
  console.error(`gh-artifact-retention: ${msg}`);
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gh(path, { method = 'GET' } = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'gh-artifact-retention',
      },
    });
    if (res.status === 204 || res.status === 404) return res.status === 204;
    if (res.ok) return res.json();
    if (res.status === 403 || res.status === 429 || res.status >= 500) {
      const retry = Number(res.headers.get('retry-after') || 0);
      await sleep(retry > 0 ? retry * 1000 : 2000 * 2 ** attempt);
      continue;
    }
    throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  }
  throw new Error(`${method} ${path} -> retries exhausted`);
}

async function listArtifacts(repo, includeExpired = false) {
  const out = [];
  for (let page = 1; page <= 100; page++) {
    const suffix = includeExpired ? '&include_expired=true' : '';
    const chunk = await gh(
      `/repos/${OWNER}/${repo}/actions/artifacts?per_page=100&page=${page}${suffix}`
    );
    if (!chunk?.artifacts?.length) break;
    out.push(...chunk.artifacts);
    if (chunk.artifacts.length < 100) break;
  }
  return out;
}

/**
 * Pure selector, unit-tested separately: which artifacts may go.
 *
 * The per-workflow top-N is an absolute floor: a rarely-run workflow whose newest
 * artifacts are months old still keeps them, because deleting them would leave
 * the repository with nothing.
 *
 * @param {Array<{id:number,name:string,size_in_bytes:number,expired:boolean,created_at:string,workflow_run:{id:number}}>} artifacts
 */
function selectArtifacts(artifacts, opts = {}) {
  const { keepPerWorkflow = KEEP_PER_WORKFLOW, minAgeHours = MIN_AGE_HOURS, now = Date.now() } = opts;

  const ageMs = (a) => now - Date.parse(a.updated_at ?? a.created_at);
  const tooYoung = (a) => ageMs(a) < minAgeHours * 3600 * 1000;

  // Expired artifacts are already invisible to the API consumer but still bill
  // until deleted, so they never consume a keep slot.
  const live = artifacts.filter((a) => !a.expired);
  const ranked = [...live].sort(
    (a, b) => Date.parse(b.created_at ?? b.updated_at) - Date.parse(a.created_at ?? a.updated_at)
  );

  const keepIds = new Set();
  const perWorkflow = new Map();
  for (const a of ranked) {
    const wf = String(a.workflow_run?.workflow_id ?? a.workflow_run?.id ?? 'unknown');
    const seen = perWorkflow.get(wf) ?? 0;
    if (seen < keepPerWorkflow) {
      keepIds.add(a.id);
      perWorkflow.set(wf, seen + 1);
    }
  }

  const selected = artifacts.filter((a) => !tooYoung(a) && (a.expired || !keepIds.has(a.id)));

  return {
    artifacts,
    selected,
    kept: artifacts.filter((a) => !selected.includes(a)),
  };
}

async function main() {
  if (!TOKEN) fail('GH_TOKEN / GITHUB_TOKEN is required');
  if (!OWNER) fail('ARTIFACT_OWNER or GITHUB_REPOSITORY_OWNER is required');
  if (REPOS.length === 0) fail('Set REPOS=owner/repo1,owner/repo2');

  let budget = MAX_DELETE;
  const rows = [];

  for (const raw of REPOS) {
    const repo = raw.includes('/') ? raw.split('/')[1] : raw;
    const artifacts = await listArtifacts(repo, true);
    const { selected } = selectArtifacts(artifacts);
    const row = {
      repo,
      artifacts: artifacts.length,
      delete: selected.length,
      deleted: 0,
      failed: 0,
      bytes: selected.reduce((n, a) => n + (a.size_in_bytes ?? 0), 0),
    };

    if (DELETE) {
      const todo = selected.slice(0, Math.max(0, budget));
      let i = 0;
      const worker = async () => {
        while (i < todo.length) {
          const a = todo[i++];
          try {
            const ok = await gh(`/repos/${OWNER}/${repo}/actions/artifacts/${a.id}`, {
              method: 'DELETE',
            });
            if (ok) row.deleted++;
          } catch (e) {
            row.failed++;
            console.error(`! ${repo}/${a.id}: ${e.message || e}`);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.max(1, Math.min(CONCURRENCY, todo.length)) }, worker)
      );
      budget -= row.deleted;
    }

    rows.push(row);
    console.log(
      `${DELETE ? 'pruned  ' : 'would   '}${repo.padEnd(24)} artifacts=${String(row.artifacts).padStart(
        5
      )} ${DELETE ? 'deleted' : 'delete'}=${String(DELETE ? row.deleted : row.delete).padStart(
        5
      )} freed=${(row.bytes / 1024 ** 2).toFixed(0)}MB${row.failed ? ` failed=${row.failed}` : ''}`
    );
  }

  const totals = rows.reduce(
    (a, r) => ({
      artifacts: a.artifacts + r.artifacts,
      delete: a.delete + r.delete,
      deleted: a.deleted + r.deleted,
      failed: a.failed + r.failed,
      bytes: a.bytes + r.bytes,
    }),
    { artifacts: 0, delete: 0, deleted: 0, failed: 0, bytes: 0 }
  );

  console.log(
    `\n${DELETE ? 'DELETED' : 'WOULD DELETE'} ${DELETE ? totals.deleted : totals.delete} of ${
      totals.artifacts
    } artifacts (${(totals.bytes / 1024 ** 2).toFixed(0)} MB${totals.failed ? `, failed ${totals.failed}` : ''})`
  );

  const fs = await import('node:fs');
  fs.writeFileSync(
    'gh-artifact-retention-report.json',
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        owner: OWNER,
        keepPerWorkflow: KEEP_PER_WORKFLOW,
        minAgeHours: MIN_AGE_HOURS,
        dryRun: !DELETE,
        totals,
        repositories: rows,
      },
      null,
      2
    )
  );

  if (totals.failed > 0) process.exit(1);
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export { selectArtifacts };
