import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Stable is the Linux container, not a desktop release. Keep the required jobs
// here in sync with Docker bridge CI, which has no desktop-runner dependency.
const required = {
  "docker-bridge-ci.yml": ["verify", "linux-and-policy"],
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function green(item) {
  return item?.status === "completed" && item?.conclusion === "success";
}

export async function verifyStableRelease(get, { repository, branch, sha }) {
  assert(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? ""), "Missing or invalid GitHub repository");
  assert(typeof branch === "string" && branch.length > 0, "Missing default branch");
  assert(/^[0-9a-f]{40}$/.test(sha ?? ""), "Missing or invalid commit SHA");

  const repo = `/repos/${repository}`;
  const branchPath = `${repo}/branches/${encodeURIComponent(branch)}`;
  async function verifyHead() {
    const metadata = await get(repo);
    assert(metadata?.fork === true && metadata?.default_branch === branch,
      "Image release requires the fork's current default branch");
    const ref = await get(branchPath);
    assert(ref?.commit?.sha === sha, `Release commit ${sha} is no longer the head of ${branch}`);
  }
  await verifyHead();
  const checks = [];
  const verifiedRuns = [];
  for (const [workflow, jobNames] of Object.entries(required)) {
    const filters = { head_sha: sha, branch, event: "push", per_page: "100" };
    const result = await get(`${repo}/actions/workflows/${workflow}/runs`, filters);
    const runs = result?.workflow_runs;
    assert(Array.isArray(runs) && Number.isSafeInteger(result.total_count)
      && result.total_count === runs.length, `${workflow}: incomplete workflow-run data`);
    const candidates = runs.filter(run => run?.head_sha === sha && run?.head_branch === branch && run?.event === "push"
      && run?.head_repository?.full_name?.toLowerCase() === repository.toLowerCase());
    assert(candidates.length > 0 && candidates.every(run => Number.isSafeInteger(run.run_number)),
      `${workflow}: no verifiable push run for ${branch} at ${sha}`);
    const latest = candidates.reduce((a, b) => (a.run_number > b.run_number ? a : b));
    assert(green(latest) && Number.isSafeInteger(latest.id) && latest.id > 0
      && Number.isSafeInteger(latest.run_attempt) && latest.run_attempt > 0,
    `${workflow}: most recent exact-commit push run has not passed (${latest.status ?? "unknown"}/${latest.conclusion ?? "none"})`);

    const runPath = `${repo}/actions/runs/${latest.id}`;
    const attempt = await get(`${runPath}/attempts/${latest.run_attempt}/jobs`, { per_page: "100" });
    assert(Array.isArray(attempt?.jobs) && attempt.total_count === attempt.jobs.length,
      `${workflow}: incomplete workflow-job data`);
    for (const name of jobNames) {
      const matching = attempt.jobs.filter(job => job?.name === name);
      assert(matching.length === 1 && green(matching[0]) && matching[0].head_sha === sha
        && matching[0].run_id === latest.id && matching[0].run_attempt === latest.run_attempt,
        `${workflow}: required job "${name}" did not pass on this attempt (rerun all jobs)`);
    }
    verifiedRuns.push({ workflow, runPath, latest });
    checks.push(`${workflow} #${latest.run_number} (attempt ${latest.run_attempt})`);
  }
  for (const { workflow, runPath, latest } of verifiedRuns) {
    const current = await get(runPath);
    assert(green(current) && current.id === latest.id && current.run_attempt === latest.run_attempt
      && current.head_sha === sha && current.head_branch === branch && current.event === "push",
    `${workflow}: run changed during verification`);
  }
  await verifyHead();
  return checks;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const { GITHUB_API_URL, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, RELEASE_DEFAULT_BRANCH } = process.env;
    assert(GITHUB_TOKEN && GITHUB_API_URL, "Missing GitHub Actions API context");
    const get = async (path, search = {}) => {
      const url = new URL(GITHUB_API_URL.replace(/\/$/, "") + path);
      url.search = new URLSearchParams(search).toString();
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      assert(response.ok, `GitHub API returned HTTP ${response.status} for ${path}`);
      return response.json();
    };
    const checks = await verifyStableRelease(get, {
      repository: GITHUB_REPOSITORY, branch: RELEASE_DEFAULT_BRANCH, sha: GITHUB_SHA,
    });
    console.log(`Verified ${GITHUB_SHA}: ${checks.join(", ")}`);
  } catch (error) {
    console.error(`Image release blocked: ${error.message}`);
    process.exitCode = 1;
  }
}
