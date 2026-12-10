// Tests for the docs-only closing check (#2031): a PR that changes only
// documentation may not close a type:feature ticket.
//
// The CLI half runs end to end: a real git repository for the paths, and a
// local HTTP server standing in for GitHub's GraphQL endpoint, so the request,
// the response handling and the exit code are all the shipped code's.
//
// Zero dependencies: node --test only.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { makeRepo } = require("./fixture.js");
const dc = require("./docs-closes.js");

const CLI = path.join(__dirname, "cli.js");
const REPO = "example-org/example-repo";

const issue = (number, labels, extra = {}) => ({
  number, title: `issue ${number}`, repository: { nameWithOwner: REPO },
  labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) }, ...extra,
});
const response = (nodes, totalCount = nodes.length) =>
  ({ data: { repository: { pullRequest: { closingIssuesReferences: { totalCount, nodes } } } } });
const readOf = (nodes, totalCount) => dc.parseClosingRefs(response(nodes, totalCount));

// ── the verdict ─────────────────────────────────────────────────────────────

test("docs-only closing a type:feature ticket fails, naming the issue, Refs, the relabel and the rule", () => {
  const r = dc.judge({ paths: ["docs/design.md"], read: readOf([issue(13, ["type:feature", "P2"])]), repo: REPO });
  assert.equal(r.verdict, "fail");
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /closes #13 \("issue 13"\)/);
  assert.match(r.errors[0], /`Refs #13`/);
  assert.match(r.errors[0], /relabel #13 if its deliverable really is the document/);
  assert.match(r.errors[0], /work-a-doc-describes-has-a-ticket\.md/);
});

test("docs-only closing a ticket whose work is the document passes", () => {
  for (const type of ["type:research", "type:docs", "type:chore"]) {
    const r = dc.judge({ paths: ["docs/design.md", "README.md"], read: readOf([issue(7, [type])]), repo: REPO });
    assert.equal(r.verdict, "pass", type);
    assert.deepEqual(r.errors, []);
  }
});

test("a PR that changes code as well may close a feature ticket, and is judged without a read", () => {
  const r = dc.judge({ paths: ["docs/design.md", "src/collections.ts"], read: null, repo: REPO });
  assert.equal(r.verdict, "pass");
  assert.deepEqual(r.errors, []);
});

test("docs-only with no closing references passes", () => {
  const r = dc.judge({ paths: ["docs/design.md"], read: readOf([]), repo: REPO });
  assert.equal(r.verdict, "pass");
  assert.match(r.notices.join("\n"), /closes nothing/);
});

test("a fragment counts as documentation, by the fragment check's own docs-only rule", () => {
  const r = dc.judge({ paths: ["docs/design.md", "changelog.d/13-collections.md"], read: readOf([issue(13, ["type:feature"])]), repo: REPO });
  assert.equal(r.verdict, "fail");
});

test("a docs-only PR whose read failed could not tell, and says what the caller must grant", () => {
  const r = dc.judge({ paths: ["docs/design.md"], read: null, readError: "GitHub answered HTTP 403", repo: REPO });
  assert.equal(r.verdict, "unknown");
  assert.match(r.errors[0], /could not tell.*HTTP 403/);
  assert.match(r.errors[0], /pull-requests: read.*issues: read/);
});

test("a registered close this token cannot read is could-not-tell, never clean", () => {
  // An issue in a repository the token cannot see comes back as a null node.
  const r = dc.judge({ paths: ["docs/a.md"], read: readOf([null, issue(7, ["type:docs"])]), repo: REPO });
  assert.equal(r.verdict, "unknown");
  assert.match(r.errors.join("\n"), /1 registered closing reference\(s\) could not be read/);
});

test("a registered set larger than one page is could-not-tell", () => {
  const r = dc.judge({ paths: ["docs/a.md"], read: readOf([issue(7, ["type:docs"])], 30), repo: REPO });
  assert.equal(r.verdict, "unknown");
  assert.match(r.errors.join("\n"), /29 registered closing reference\(s\)/);
});

test("an issue with more labels than were read is could-not-tell, unless a read label already fails it", () => {
  const truncated = issue(7, ["type:docs"], { labels: { totalCount: 60, nodes: [{ name: "type:docs" }] } });
  assert.equal(dc.judge({ paths: ["docs/a.md"], read: readOf([truncated]), repo: REPO }).verdict, "unknown");
  const failing = issue(8, ["type:feature"], { labels: { totalCount: 60, nodes: [{ name: "type:feature" }] } });
  assert.equal(dc.judge({ paths: ["docs/a.md"], read: readOf([failing]), repo: REPO }).verdict, "fail");
});

test("a feature ticket that was read still fails beside one that was not", () => {
  const r = dc.judge({ paths: ["docs/a.md"], read: readOf([null, issue(13, ["type:feature"])]), repo: REPO });
  assert.equal(r.verdict, "fail");
  assert.equal(r.errors.length, 2);
});

test("a close in another repository is named with its repository", () => {
  const other = issue(12, ["type:feature"], { repository: { nameWithOwner: "example-org/other" } });
  const r = dc.judge({ paths: ["docs/a.md"], read: readOf([other]), repo: REPO });
  assert.match(r.errors[0], /closes example-org\/other#12/);
});

test("a close the body names that never registered is a warning, and the verdict is the registered set's", () => {
  const r = dc.judge({ paths: ["docs/a.md"], read: readOf([issue(7, ["type:docs"])]), repo: REPO, body: "Closes #7\nCloses #9\n" });
  assert.equal(r.verdict, "pass");
  assert.match(r.warnings.join("\n"), /names #9 after a closing keyword/);
  // The repository-qualified form of a registered local close is the same close.
  const q = dc.judge({ paths: ["docs/a.md"], read: readOf([issue(7, ["type:docs"])]), repo: REPO, body: `Closes ${REPO}#7` });
  assert.deepEqual(q.warnings, []);
});

// ── reading ─────────────────────────────────────────────────────────────────

test("parseClosingRefs: a response with no pull request throws, naming GitHub's error", () => {
  assert.throws(() => dc.parseClosingRefs({ data: { repository: { pullRequest: null } }, errors: [{ message: "Resource not accessible by integration" }] }),
    /Resource not accessible by integration/);
  assert.throws(() => dc.parseClosingRefs({}), /held no pull request/);
});

test("readClosingRefs: sends the query with the token, and refuses a missing token or an HTTP failure", async () => {
  let sent;
  const ok = async (url, init) => { sent = { url, init }; return { ok: true, json: async () => response([issue(1, ["type:docs"])]) }; };
  const r = await dc.readClosingRefs({ repo: REPO, pr: "5", token: "t0", url: "http://example.test/graphql", fetchImpl: ok });
  assert.equal(r.refs[0].number, 1);
  assert.equal(sent.url, "http://example.test/graphql");
  assert.equal(sent.init.headers.authorization, "bearer t0");
  assert.deepEqual(JSON.parse(sent.init.body).variables, { owner: "example-org", repo: "example-repo", pr: 5 });
  await assert.rejects(dc.readClosingRefs({ repo: REPO, pr: 5, token: "", fetchImpl: ok }), /no token/);
  await assert.rejects(dc.readClosingRefs({ repo: REPO, pr: 5, token: "t0", fetchImpl: async () => ({ ok: false, status: 502 }) }), /HTTP 502/);
});

test("settledRead: re-reads while the body names more closes than are registered, then returns the latest", async () => {
  const reads = [readOf([]), readOf([]), readOf([issue(13, ["type:feature"])])];
  let n = 0;
  const waits = [];
  const r = await dc.settledRead({ read: async () => reads[n++], body: "Closes #13", sleep: async (ms) => { waits.push(ms); } });
  assert.equal(n, 3);
  assert.equal(waits.length, 2);
  assert.equal(r.refs[0].number, 13);
});

test("settledRead: a body that names no close reads once", async () => {
  let n = 0;
  await dc.settledRead({ read: async () => { n++; return readOf([]); }, body: "Refs #13", sleep: async () => { throw new Error("waited"); } });
  assert.equal(n, 1);
});

test("settledRead: stops after its retries and returns the last read", async () => {
  let n = 0;
  const r = await dc.settledRead({ read: async () => { n++; return readOf([]); }, body: "Fixes #2", retries: 3, sleep: async () => {} });
  assert.equal(n, 4);
  assert.equal(r.total, 0);
});

test("bodyCloses: keyword forms, qualified refs, and a reference that is not a close", () => {
  assert.deepEqual([...dc.bodyCloses("Closes #1\nfixed: #2\nResolves other/repo#3\nRefs #4\nsee #5")], ["#1", "#2", "other/repo#3"]);
});

// ── the CLI, end to end ─────────────────────────────────────────────────────

/** A stand-in for GitHub's GraphQL endpoint that answers `reply` and records each request. */
async function fakeGitHub(t, reply) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      requests.push({ authorization: req.headers.authorization, body: JSON.parse(body) });
      const { status = 200, json } = reply(requests.length);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${server.address().port}/graphql`, requests };
}

/** Run the CLI without blocking this process, so the fake server can answer it. */
function runCli(r, args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args, "--root", r.root], {
      env: { ...r.env, GITHUB_ACTIONS: "", GITHUB_REPOSITORY: REPO, GH_TOKEN: "test-token", GITHUB_TOKEN: "", GITHUB_GRAPHQL_URL: "", PR_BODY: "", ...env },
    });
    let out = ""; let err = "";
    p.stdout.on("data", (c) => { out += c; });
    p.stderr.on("data", (c) => { err += c; });
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

/** A repo whose PR (main..HEAD) changes `files`. Returns the repo and the base commit. */
function prRepo(t, files) {
  const r = makeRepo(t);
  const base = r.commit("init", { "README.md": "# example\n", "src/app.ts": "export {};\n" });
  r.commit("the PR", files);
  return { r, base };
}

test("cli docs-closes: docs-only closing a type:feature ticket exits 1 and names it", async (t) => {
  const gh = await fakeGitHub(t, () => ({ json: response([issue(13, ["type:feature"])]) }));
  const { r, base } = prRepo(t, { "docs/design.md": "# Design\n" });
  const res = await runCli(r, ["docs-closes", "--base", base, "--pr", "14"], { GITHUB_GRAPHQL_URL: gh.url });
  assert.equal(res.code, 1, res.err);
  assert.match(res.err, /closes #13/);
  assert.equal(gh.requests[0].authorization, "bearer test-token");
  assert.equal(gh.requests[0].body.variables.pr, 14);
});

test("cli docs-closes: docs-only closing a type:research ticket exits 0", async (t) => {
  const gh = await fakeGitHub(t, () => ({ json: response([issue(7, ["type:research"])]) }));
  const { r, base } = prRepo(t, { "docs/findings.md": "# Findings\n" });
  const res = await runCli(r, ["docs-closes", "--base", base, "--pr", "8"], { GITHUB_GRAPHQL_URL: gh.url });
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /docs-closes: pass/);
});

test("cli docs-closes: code and docs closing a type:feature ticket exits 0 and reads nothing", async (t) => {
  const gh = await fakeGitHub(t, () => ({ json: response([issue(13, ["type:feature"])]) }));
  const { r, base } = prRepo(t, { "docs/design.md": "# Design\n", "src/app.ts": "export const built = true;\n" });
  const res = await runCli(r, ["docs-closes", "--base", base, "--pr", "15"], { GITHUB_GRAPHQL_URL: gh.url });
  assert.equal(res.code, 0, res.err);
  assert.equal(gh.requests.length, 0);
});

test("cli docs-closes: docs-only with no closing references exits 0", async (t) => {
  const gh = await fakeGitHub(t, () => ({ json: response([]) }));
  const { r, base } = prRepo(t, { "docs/design.md": "# Design\n" });
  const res = await runCli(r, ["docs-closes", "--base", base, "--pr", "16"], { GITHUB_GRAPHQL_URL: gh.url, PR_BODY: "Refs #13" });
  assert.equal(res.code, 0, res.err);
  assert.equal(gh.requests.length, 1);
});

test("cli docs-closes: unreadable is exit 2, could not tell, for each way a read fails", async (t) => {
  const denied = await fakeGitHub(t, () => ({ json: { data: { repository: { pullRequest: null } }, errors: [{ message: "Resource not accessible by integration" }] } }));
  const httpError = await fakeGitHub(t, () => ({ status: 401, json: { message: "Bad credentials" } }));
  const { r, base } = prRepo(t, { "docs/design.md": "# Design\n" });
  const cases = [
    ["a permission error", { GITHUB_GRAPHQL_URL: denied.url }, /Resource not accessible by integration/],
    ["an HTTP error", { GITHUB_GRAPHQL_URL: httpError.url }, /HTTP 401/],
    ["no server", { GITHUB_GRAPHQL_URL: "http://127.0.0.1:1/graphql" }, /could not tell/],
    ["no token", { GITHUB_GRAPHQL_URL: denied.url, GH_TOKEN: "" }, /no token/],
  ];
  for (const [what, env, says] of cases) {
    const res = await runCli(r, ["docs-closes", "--base", base, "--pr", "17"], env);
    assert.equal(res.code, 2, `${what}: ${res.out}${res.err}`);
    assert.match(res.err, says, what);
    assert.match(res.out, /docs-closes: unknown/, what);
  }
});

test("cli docs-closes: a missing --pr is a usage error, exit 2", async (t) => {
  const { r, base } = prRepo(t, { "docs/design.md": "# Design\n" });
  const res = await runCli(r, ["docs-closes", "--base", base], {});
  assert.equal(res.code, 2);
  assert.match(res.err, /docs-closes --base/);
});
