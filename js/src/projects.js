import { graph, pages } from "./graphql.js";
import { digest } from "./git.js";

const enc = encodeURIComponent;
const projectFields = `... on ProjectV2FieldCommon { id name dataType }
 ... on ProjectV2SingleSelectField { options { id name color description } }
 ... on ProjectV2MultiSelectField { multiSelectOptions { id name color description } }
 ... on ProjectV2IterationField { configuration { duration iterations { id title startDate duration } completedIterations { id title startDate duration } } }`;
const projectItems = `id isArchived type content {
 __typename
 ... on Issue { id number title url repository { id } }
 ... on PullRequest { id number title url repository { id } }
 ... on DraftIssue { id title body }
}`;
const values = [
  "Date",
  "Number",
  "Text",
  "SingleSelect",
  "MultiSelect",
  "Iteration",
]
  .map(
    (t) =>
      `... on ProjectV2ItemField${t}Value { field { ... on ProjectV2FieldCommon { id name } } ${t === "SingleSelect" ? "name optionId" : t === "MultiSelect" ? "options { id name }" : t === "Iteration" ? "iterationId title" : t.toLowerCase()} }`,
  )
  .join("\n");

export async function projects(api, repo) {
  const {
    http: { list },
    base,
    dialect,
  } = api;
  if (dialect === "gitlab") {
    const rows = await list(base + "/boards");
    for (const row of rows)
      row.lists = await list(base + "/boards/" + enc(row.id) + "/lists");
    return rows;
  }
  if (dialect !== "github")
    throw Error("Projects require GitHub Projects or GitLab boards");
  const rows = await pages(
    api,
    repo.node_id,
    "Repository",
    "projectsV2",
    "id number title url public closed readme shortDescription",
  );
  for (const row of rows) {
    row.fields = await pages(api, row.id, "ProjectV2", "fields", projectFields);
    row.items = await pages(api, row.id, "ProjectV2", "items", projectItems);
    for (const item of row.items)
      item.values = await pages(
        api,
        item.id,
        "ProjectV2Item",
        "fieldValues",
        "__typename " + values,
      );
  }
  return rows;
}

async function mutate(api, verb, input, selection) {
  const type = verb[0].toUpperCase() + verb.slice(1) + "Input";
  const data = await graph(
    api,
    `mutation($input:${type}!) { ${verb}(input:$input){ ${selection} } }`,
    { input },
  );
  if (!data[verb]) throw Error("Missing " + verb + " result");
  return data[verb];
}

async function copyBoard(api, board, { save, ledger, log, dryRun }, key) {
  const {
    http: { list, call },
    base,
  } = api;
  const path = base + "/boards";
  const all = await list(path);
  const name = board.name ?? board.title;
  let target = all.find((b) => b.id === ledger[key]?.id);
  if (!target) {
    if (all.some((b) => b.name === name))
      throw Error("Unmanaged GitLab board " + name);
    log("create board " + name);
    if (dryRun) return;
    target = await call(path, "POST", { name });
    save(key, { id: target.id });
  }
  const endpoint = path + "/" + enc(target.id) + "/lists";
  const existing = await list(endpoint);
  const labels = await list(base + "/labels");
  const columns =
    board.lists?.map((l) => l.label?.name) ??
    board.fields
      ?.find((f) => f.name === "Status")
      ?.options?.map((o) => o.name) ??
    [];
  for (const name of columns) {
    if (!name || existing.some((l) => l.label?.name === name)) continue;
    log("create board column " + name);
    if (dryRun) continue;
    const label =
      labels.find((l) => l.name === name) ??
      (await call(base + "/labels", "POST", { name, color: "#808080" }));
    await call(endpoint, "POST", { label_id: label.id });
  }
}

function iterations(field) {
  const config = field?.configuration;
  return [
    ...(config?.completedIterations ?? []),
    ...(config?.iterations ?? []),
  ];
}

const choices = (field) => field?.multiSelectOptions ?? field?.options;

async function copyFields(api, source, target) {
  for (const field of source.fields ?? []) {
    if (
      ![
        "TEXT",
        "NUMBER",
        "DATE",
        "SINGLE_SELECT",
        "MULTI_SELECT",
        "ITERATION",
      ].includes(field.dataType)
    )
      continue;
    const current = target.fields.find((f) => f.name === field.name);
    if (current && current.dataType !== field.dataType)
      throw Error("Incompatible project field " + field.name);
    const options = (choices(field) ?? []).filter(
      (o) => !choices(current)?.some((old) => old.name === o.name),
    );
    if (current && !options.length) continue;
    const input = current
      ? { fieldId: current.id }
      : { projectId: target.id, name: field.name, dataType: field.dataType };
    if (choices(field)) {
      const property =
        field.dataType === "MULTI_SELECT"
          ? "multiSelectOptions"
          : "singleSelectOptions";
      // GitHub replaces the option list. Preserve local IDs and selections.
      input[property] = [
        ...(choices(current) ?? []),
        ...options.map(({ name, color, description }) => ({
          name,
          color,
          description: description ?? "",
        })),
      ];
    }
    if (field.configuration) {
      const rows = iterations(field).map(({ title, startDate, duration }) => ({
        title,
        startDate,
        duration,
      }));
      if (!rows.length) continue;
      input.iterationConfiguration = {
        duration: field.configuration.duration,
        startDate: rows[0].startDate,
        iterations: rows,
      };
    }
    const result = await mutate(
      api,
      current ? "updateProjectV2Field" : "createProjectV2Field",
      input,
      `projectV2Field { ${projectFields} }`,
    );
    if (current) Object.assign(current, result.projectV2Field);
    else target.fields.push(result.projectV2Field);
  }
}

function mappedValue(value, field, source) {
  if (value.options) {
    const ids = value.options.map(
      (o) => choices(field)?.find((f) => f.name === o.name)?.id,
    );
    if (ids.some((id) => !id)) throw Error("Unmapped project option");
    return { multiSelectOptionIds: ids.sort() };
  }
  if (value.iterationId) {
    const original = iterations(
      source.fields.find((f) => f.id === value.field.id),
    ).find((i) => i.id === value.iterationId);
    if (!original) return null;
    const mapped = iterations(field).find(
      (i) => i.title === original.title && i.startDate === original.startDate,
    );
    return mapped ? { iterationId: mapped.id } : null;
  }
  const option = field.options?.find((o) => o.name === value.name);
  if (option) return { singleSelectOptionId: option.id };
  const scalar = ["text", "number", "date"].find((k) => value[k] != null);
  return scalar ? { [scalar]: value[scalar] } : null;
}

async function copyItems(api, data, source, target, { save, ledger, log }) {
  const projectId = target.id;
  for (const item of source.items ?? []) {
    const key = digest(["project-item", projectId, item.id]);
    const content = item.content;
    if (!content) {
      log("archive only restricted project item");
      continue;
    }
    let current = target.items.find((i) => i.id === ledger[key]?.id);
    if (current?.isArchived && !item.isArchived)
      await mutate(
        api,
        "unarchiveProjectV2Item",
        { projectId, itemId: current.id },
        "item { id }",
      );
    if (current && content.__typename === "DraftIssue") {
      const draft = current.content;
      const hash = digest([content.title, content.body]);
      if (
        draft?.__typename !== "DraftIssue" ||
        (digest([draft.title, draft.body]) !== hash &&
          ledger[key].hash !== digest([draft.title, draft.body]))
      ) {
        log("preserve edited project draft " + current.id);
      } else if (ledger[key].hash !== hash) {
        await mutate(
          api,
          "updateProjectV2DraftIssue",
          { draftIssueId: draft.id, title: content.title, body: content.body },
          "draftIssue { id }",
        );
        save(key, { id: current.id, hash });
      }
    }
    if (!current) {
      if (content.__typename === "DraftIssue") {
        const { title, body } = content;
        current = (
          await mutate(
            api,
            "addProjectV2DraftIssue",
            { projectId, title, body },
            "projectItem { id }",
          )
        ).projectItem;
      } else {
        const type = content.__typename === "Issue" ? "issue" : "pull";
        const record =
          ledger[digest([data.sourceId, type, String(content.number)])];
        if (content.repository.id !== data.repo.node_id || !record) {
          log("archive only project item " + item.id);
          continue;
        }
        const mapped = await api.http.call(
          api.base + "/issues/" + enc(record.number),
        );
        current =
          target.items.find((i) => i.content?.id === mapped.node_id) ??
          (
            await mutate(
              api,
              "addProjectV2ItemById",
              { projectId, contentId: mapped.node_id },
              "item { id }",
            )
          ).item;
      }
      save(key, {
        id: current.id,
        hash: digest([content.title, content.body]),
      });
    }
    for (const value of item.values) {
      const field = target.fields.find((f) => f.name === value.field?.name);
      if (!field) continue;
      const next = mappedValue(value, field, source);
      if (!next) {
        log("archive only field " + field.name);
        continue;
      }
      const old = current.values?.find((v) => v.field?.id === field.id);
      if (old && digest(mappedValue(old, field, target)) === digest(next))
        continue;
      await mutate(
        api,
        "updateProjectV2ItemFieldValue",
        { projectId, itemId: current.id, fieldId: field.id, value: next },
        "projectV2Item { id }",
      );
    }
    if (item.isArchived && !current.isArchived)
      await mutate(
        api,
        "archiveProjectV2Item",
        { projectId, itemId: current.id },
        "item { id }",
      );
  }
}
export async function copyProjects(api, repo, data, context) {
  if (!data.resources?.projects?.length) return;
  const { save, ledger, dryRun, log } = context;
  const all = api.dialect === "github" ? await projects(api, repo) : [];
  for (const source of data.resources.projects) {
    const key = digest(["project", data.sourceId, source.id]);
    if (api.dialect === "gitlab") {
      await copyBoard(api, source, context, key);
      continue;
    }
    if (api.dialect !== "github") {
      log("archive only project " + source.id);
      continue;
    }
    let target = all.find((p) => p.id === ledger[key]?.id);
    const title = source.title ?? source.name;
    if (!target) {
      log("create private project " + title);
      if (dryRun) continue;
      const { projectV2 } = await mutate(
        api,
        "createProjectV2",
        { ownerId: repo.owner.node_id, repositoryId: repo.node_id, title },
        "projectV2 { id }",
      );
      save(key, { id: projectV2.id });
      target = {
        id: projectV2.id,
        items: [],
        fields: await pages(
          api,
          projectV2.id,
          "ProjectV2",
          "fields",
          projectFields,
        ),
      };
    }
    if (dryRun) continue;
    await copyFields(api, source, target);
    await copyItems(api, data, source, target, context);
    const { readme, shortDescription, closed } = source;
    if (
      target.title !== title ||
      target.readme !== readme ||
      target.shortDescription !== shortDescription ||
      target.closed !== closed
    )
      await mutate(
        api,
        "updateProjectV2",
        {
          projectId: target.id,
          title,
          readme,
          shortDescription,
          closed,
          public: false,
        },
        "projectV2 { id }",
      );
  }
}
