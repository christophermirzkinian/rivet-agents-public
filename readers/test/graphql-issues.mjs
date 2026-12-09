// `gh api graphql`'s stdout for one page of open issues (gh-open-issues.mjs's openIssuesQuery), from rows shaped as
// `gh issue list --json` prints them. Labels go back into GraphQL's connection shape.

/** @param {Record<string, any>[]} issues @param {string | null} [next] the next page's cursor, null on the last */
export function issuesPage(issues, next = null) {
  const nodes = issues.map((issue) => (Array.isArray(issue.labels) ? { ...issue, labels: { pageInfo: { hasNextPage: false }, nodes: issue.labels } } : issue));
  return JSON.stringify({ data: { repository: { issues: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } } } });
}
