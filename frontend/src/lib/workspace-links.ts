type Place = { pathname: string; search: string };

// Keep return links relative to one project, including when an old bookmark is opened.
export function projectReturnPath(value: string | null, base: string) {
  if (!value?.startsWith(base + "/") || /[\\\u0000-\u001f]/.test(value)) return null;
  try {
    const origin = "https://workspace.invalid";
    const url = new URL(value, origin);
    if (url.origin !== origin || !url.pathname.startsWith(base + "/")) return null;
    if (/%(?:2f|5c)/i.test(url.pathname)) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

const materialAreas = new Set(["materials", "assets", "library", "evidence"]);

export function workspacePath(projectId: string, location: Place) {
  const root = "/projects/" + projectId + "/";
  if (!location.pathname.startsWith(root)) return "";
  const [page, nested] = location.pathname.slice(root.length).split("/");
  const query = new URLSearchParams(location.search);
  if (page === "materials") {
    if (query.get("tab") === "trash") return "materials?tab=trash";
    if (!["processing", "search"].includes(query.get("tab") || "") && query.get("source") === "generated")
      return "materials?source=generated";
  }
  if (page === "settings") {
    const section = query.get("section");
    if (section === "quota" || section === "channels" || section === "creative") return "settings?section=" + section;
    return "settings?section=project";
  }
  if (page === "assets" && nested === "import") return "assets/import";
  if (page === "shots") return "storyboard";
  if (page === "agent" || (page === "tasks" && query.get("operation") === "agent")) return "tasks?operation=agent";
  return page;
}

export function workspaceStagePath(target: string) {
  const [page] = target.split(/[/?]/);
  if (page === "methods") return "skills";
  return materialAreas.has(page) ? "materials" : page;
}

export function workspaceLink(projectId: string, target: string, location: Place) {
  const root = "/projects/" + projectId;
  const [page, search] = target.split("?");
  const current = location.pathname.slice(root.length + 1).split("/")[0];
  const params = new URLSearchParams(search);
  const source = new URLSearchParams(location.search);
  const ownProject = location.pathname.startsWith(root + "/");
  const toMaterials = materialAreas.has(page.split("/")[0]);
  if (ownProject && page === "assets/import" && location.pathname === root + "/assets") {
    // Directory import is a child of the filtered catalog. Return to the same list on cancel or success.
    params.set("return", location.pathname + location.search);
  } else if (ownProject && (toMaterials || page === "tasks")) {
    let back: string | null;
    if ((toMaterials && materialAreas.has(current)) || page === current) {
      back = projectReturnPath(source.get("return"), root);
      if (location.pathname === root + "/assets/import" && page !== "assets/import" &&
          back?.split("?")[0] === root + "/assets") {
        if (page === "assets") return back;
        back = projectReturnPath(new URLSearchParams(back.split("?")[1]).get("return"), root);
      }
    } else {
      // Do not build a chain of nested return links when moving between tools.
      source.delete("return");
      source.delete("import");
      if (current === "workbench" && page === "tasks") {
        source.delete("message");
        source.delete("ordinal");
      }
      back = projectReturnPath(location.pathname + (source.size ? "?" + source : ""), root);
    }
    if (back && back.split("?")[0] !== root + "/" + page) params.set("return", back);
  }
  return root + "/" + page + (params.size ? "?" + params : "");
}
