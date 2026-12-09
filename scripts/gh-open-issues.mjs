/**
 * Every open issue of a repository, a page at a time through GitHub's GraphQL API, in the JSON `gh issue list --json`
 * prints for the same fields and in its order (newest first). `gh issue list --limit 1000` drops the oldest issues past
 * its limit without a word; this reads until GitHub says there is no next page. The caller runs each page's query
 * through its own gh, with PAGE_TIMEOUT_MS and up to PAGE_TRIES tries, and treats a page it still cannot read as the
 * whole list unread. An issue whose labels or assignees run past one page fails the page rather than coming back short.
 */

export const PAGE_SIZE = 100;
// One 1,000-issue read with bodies ran past a 60 s limit.
export const PAGE_TIMEOUT_MS = 120_000;
export const PAGE_TRIES = 2;

const SELECTIONS = {
  id: "id",
  number: "number",
  title: "title",
  body: "body",
  createdAt: "createdAt",
  author: "author{login}",
  labels: "labels(first:100){pageInfo{hasNextPage} nodes{id name description color}}",
  assignees: "assignees(first:100){pageInfo{hasNextPage} nodes{id login name databaseId}}",
  parent: "parent{id number state title url}",
  subIssuesSummary: "subIssuesSummary{completed percentCompleted total}",
};

/** The page query for `gh issue list --json` field names, with variables owner, name and after. @param {string[]} fields */
export function openIssuesQuery(fields) {
  return `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){issues(states:OPEN,first:${PAGE_SIZE},after:$after,orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{${fields.map((field) => SELECTIONS[field]).join(" ")}}}}}`;
}

function nodes(issue, key) {
  if (issue[key].pageInfo.hasNextPage) throw new Error(`#${issue.number} has more than 100 ${key}`);
  return issue[key].nodes;
}

// gh prints a label's description and a user's name as "" when GitHub has none.
const ROW = {
  labels: (issue) => nodes(issue, "labels").map(({ id, name, description, color }) => ({ id, name, description: description ?? "", color })),
  assignees: (issue) => nodes(issue, "assignees").map(({ id, login, name, databaseId }) => ({ id, login, name: name ?? "", databaseId })),
};

/**
 * One page of a `gh api graphql` response to openIssuesQuery: its issues as gh lists them, and the cursor of the next
 * page, null after the last. Throws for a response that is not a whole page, and for a list that stops moving forward
 * (an empty page with more after it, or an issue an earlier page already gave), so a read can never page forever.
 * @param {any} response @param {string[]} fields @param {string | null} after the cursor this page was read with
 * @param {Set<number>} [seen] the issue numbers earlier pages of the same read gave; this page's are added to it
 */
export function openIssuesPage(response, fields, after, seen = new Set()) {
  if (response?.errors?.length) throw new Error(response.errors.map((entry) => entry.message).join("; "));
  const issues = response?.data?.repository?.issues;
  if (!issues) throw new Error("no issues in the response");
  const next = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
  if (issues.pageInfo.hasNextPage && (!next || next === after)) throw new Error("the issue list's next page has no new cursor");
  if (issues.pageInfo.hasNextPage && !issues.nodes.length) throw new Error("the issue list has a next page after an empty one");
  const repeat = issues.nodes.find((issue) => issue.number !== undefined && seen.has(issue.number));
  if (repeat) throw new Error(`#${repeat.number} came back on a later page: the issue list is not moving forward`);
  const rows = issues.nodes.map((issue) => Object.fromEntries(fields.map((field) => [field, ROW[field] ? ROW[field](issue) : issue[field]])));
  for (const issue of issues.nodes) if (issue.number !== undefined) seen.add(issue.number);
  return { rows, after: next };
}
