import { formatIndented, parseIndented } from "lino-objects-codec";
import { readFileSync } from "node:fs";

export function readConfig(file) {
  const text = readFileSync(file, "utf8");
  const value = file.endsWith(".lino")
    ? parseIndented({ text }).obj
    : JSON.parse(text);
  if (!value?.source) throw Error("Missing sync source");
  return value;
}

// JSON keeps provider-specific payloads. These portable links address each
// relationship without recopying issue bodies or downloaded files.
export function relationships(data) {
  const links = [];
  const add = (source, relation, target) =>
    links.push({ source, relation, target });
  const repo = data.sourceId ?? "repository";
  for (const [ref, oid] of Object.entries(data.refs ?? {})) add(repo, ref, oid);
  for (const [id, oid] of Object.entries(data.reviews ?? {}))
    add("pull/" + id, "head", oid);
  for (const item of data.records ?? []) {
    const key = item.type + "/" + item.number;
    add(repo, item.type, key);
    for (const task of item.children ?? [])
      add(key, "subIssue", task.url ?? "issue/" + task.number);
    if (item.head) add(key, "head", "refs/heads/" + item.head);
    if (item.base) add(key, "base", "refs/heads/" + item.base);
    for (const kind of ["comments", "reviews", "inline"]) {
      for (const row of item[kind] ?? []) {
        const child = key + "/" + kind + "/" + (row.number ?? row.id);
        add(key, kind, child);
        if (row.parent) add(child, "replyTo", key + "/comments/" + row.parent);
        for (const note of row.inline ?? [])
          add(child, "inline", child + "/" + note.id);
      }
    }
  }
  for (const [key, values] of Object.entries(data.resources ?? {})) {
    if (Array.isArray(values) && key !== "snippetOwner")
      for (const [index, row] of values.entries()) {
        const resource =
          key + "/" + (row.id ?? row.sha256 ?? row.name ?? index);
        add(repo, key, resource);
        for (const item of row.items ?? [])
          add(resource, "item", item.content?.id ?? item.id);
        if (key === "projects" && data.resources.provider === "gitlab")
          for (const column of row.lists ?? []) {
            const list = resource + "/lists/" + column.id;
            add(resource, "column", list);
            for (const issue of column.issues ?? [])
              if (issue.projectId === data.repo.id)
                add(list, "card", "issue/" + issue.iid);
          }
        for (const note of row.comments ?? []) {
          const child = resource + "/comments/" + note.id;
          add(resource, "comment", child);
          if (note.parent != null)
            add(child, "replyTo", resource + "/comments/" + note.parent);
        }
      }
  }
  return formatIndented({ id: "mirror", obj: { repo, links } });
}
