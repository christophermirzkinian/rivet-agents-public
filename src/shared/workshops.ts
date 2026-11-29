import { APP_NAME } from "./names.js";

// The projects the desks view groups chats by: one desk per project, keyed by a short id. The server reads them too,
// for a chat's pinned box and the project name its row titles are made under.

export type Workshop = "rivet" | "home" | "garage" | "bakery" | "gifts" | "toys" | "nardi" | "clocks" | "office" | "scales" | "records" | "gamma" | "sketcher" | "stall" | "tavern";

/** Each project's name. */
export const PROJECTS: Record<Workshop, string> = {
  garage: "Third Project",
  bakery: "Other Project",
  gifts: "Gifts",
  toys: "Toys",
  nardi: "Rivet Software",
  rivet: "Rivet",
  home: "Home",
  clocks: "Clocks",
  office: "Office",
  scales: "Scales",
  records: "Records",
  gamma: "Gamma",
  sketcher: "Sketcher",
  stall: "Stall",
  tavern: "Tavern",
};

/** One project per repo; a repo not listed is in no project's box. */
export const REPO_PLACE: Record<string, Workshop> = {
  "example-org/example-repo": "nardi",
  "example-org/third-repo": "garage",
  "example-org/other-repo": "bakery",
};

/** The projects in order, Rivet Software first: the desks. */
export const WORKSHOPS: readonly Workshop[] = ["nardi", "rivet", "home", "garage", "bakery", "gifts", "toys", "clocks", "office", "scales", "records", "gamma", "sketcher", "stall", "tavern"];

export const isWorkshop = (value: unknown): value is Workshop => typeof value === "string" && (WORKSHOPS as readonly string[]).includes(value);

/**
 * The project name a row's short title is made under: Rivet's box is the app's own work, which the owner calls by the app's
 * name; a repo outside the desks has none.
 */
export function titleProject(place: Workshop | undefined): string | undefined {
  return place === undefined ? undefined : place === "rivet" ? APP_NAME : PROJECTS[place];
}

/**
 * A repo's project name for a short title, or its pinned box's when one is given. The default repo's says nothing on its
 * own: it holds Rivet's work too, which the titler names from the words.
 */
export function repoTitleProject(repo: string | undefined, pin?: Workshop): string | undefined {
  if (pin) return titleProject(pin);
  const place = repo ? REPO_PLACE[repo] : undefined;
  return place === "nardi" ? undefined : titleProject(place);
}
