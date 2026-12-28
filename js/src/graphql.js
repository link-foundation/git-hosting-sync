export async function graph(api, query, variables) {
  const result = await api.http.call(api.graphql, "POST", { query, variables });
  if (!result?.data || result.errors?.length)
    throw Error(
      "Incomplete GraphQL response" +
        (result?.errors?.[0]?.type === "INSUFFICIENT_SCOPES"
          ? ". Check read:project for reads and project for writes"
          : ""),
    );
  return result.data;
}
export async function pages(api, id, type, field, selection) {
  const seen = new Set();
  const rows = [];
  let after = null;
  do {
    const query = `query($id:ID!, $after:String) {
      node(id:$id) { ... on ${type} {
        ${field}(first:50,after:$after) {
          nodes { ${selection} } pageInfo { endCursor hasNextPage }
        }
      }}
    }`;
    const page = (await graph(api, query, { id, after })).node?.[field];
    if (
      !Array.isArray(page?.nodes) ||
      typeof page.pageInfo?.hasNextPage !== "boolean" ||
      page.nodes.some((n) => !n)
    )
      throw Error("Missing GraphQL connection " + field);
    rows.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
    if (!after || seen.has(after)) throw Error("Invalid GraphQL cursor");
    seen.add(after);
  } while (after);
  return rows;
}
