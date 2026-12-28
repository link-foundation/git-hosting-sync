import { readBoards, copyBoard } from "./boards.js";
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
  const { dialect } = api;
  if (dialect === "gitlab") return readBoards(api, repo);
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
        const repositoryId =
          data.resources.provider === "gitlab"
            ? data.repo.id
            : data.repo.node_id;
        if (
          !repositoryId ||
          content.repository?.id !== repositoryId ||
          !record
        ) {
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
    for (const field of target.fields) {
      const value = item.values.find((v) => v.field?.name === field.name);
      const old = current.values?.find((v) => v.field?.id === field.id);
      if (
        !value &&
        (!old || !source.fields?.some((f) => f.name === field.name))
      )
        continue;
      const next = value ? mappedValue(value, field, source) : null;
      if (value && !next) {
        log("archive only field " + field.name);
        continue;
      }
      const fieldKey = digest([
        "project-value",
        projectId,
        current.id,
        field.id,
      ]);
      const previous = ledger[fieldKey]?.hash;
      const actual = digest(old ? mappedValue(old, field, target) : null);
      const hash = digest(next);
      if (actual === hash) continue;
      if (previous ? actual !== previous : old) {
        log("preserve edited project field " + field.name);
        continue;
      }
      const input = { projectId, itemId: current.id, fieldId: field.id };
      await mutate(
        api,
        next ? "updateProjectV2ItemFieldValue" : "clearProjectV2ItemFieldValue",
        next ? { ...input, value: next } : input,
        "projectV2Item { id }",
      );
      save(fieldKey, { hash });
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
      await copyBoard(api, source, data, context, key);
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
      (readme !== undefined && target.readme !== readme) ||
      (shortDescription !== undefined &&
        target.shortDescription !== shortDescription) ||
      (closed !== undefined && target.closed !== closed)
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
