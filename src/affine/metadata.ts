import * as Y from "yjs";
export function makeWorkspacePageEntry(docId: string, title: string): Y.Map<any> {
  const entry = new Y.Map();
  const createdAt = Date.now();
  entry.set("id", docId);
  entry.set("title", title);
  entry.set("createDate", createdAt);
  entry.set("updatedDate", createdAt);
  entry.set("tags", new Y.Array());
  return entry;
}

export function pageIsTrashed(entry: Pick<Y.Map<any>, "get">): boolean {
  const inTrash = entry.get("inTrash"),
    trash = entry.get("trash"),
    trashDate = entry.get("trashDate");
  return typeof inTrash === "boolean"
    ? inTrash
    : typeof trash === "boolean"
      ? trash
      : typeof trashDate === "number" && trashDate > 0;
}
