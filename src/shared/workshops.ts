import { APP_NAME } from "./names.js";
import { NO_REPO } from "./repos.js";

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

/** A box pin as the board read serves it: the chat's worktree repo, its name and its box. */
export interface BoxPin {
  repo: string;
  chat: string;
  place: Workshop;
}

/** The pins as rows, from the store's `${repo}\n${chat}` keys. */
export const boxPinRows = (pins: ReadonlyMap<string, Workshop>): BoxPin[] =>
  [...pins].map(([key, place]) => ({ repo: key.slice(0, key.indexOf("\n")), chat: key.slice(key.indexOf("\n") + 1), place }));

/**
 * The box `chat` is pinned to, if any. A pin is kept under the repo of the chat's worktree, which is often not the repo its
 * PRs land in (`repo`): that repo's pin first, then the default repo's, then any.
 */
export function chatPin(pins: readonly BoxPin[], chat: string | null | undefined, repo: string): Workshop | undefined {
  return chat ? pickPin(pins.filter((pin) => pin.chat === chat), repo) : undefined;
}

/** Of `hits`, the pin under `repo`, then the default repo's, then any. */
export const pickPin = (hits: readonly BoxPin[], repo: string): Workshop | undefined =>
  (hits.find((pin) => pin.repo === repo) ?? hits.find((pin) => pin.repo === NO_REPO) ?? hits[0])?.place;
