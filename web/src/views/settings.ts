import { APP_NAME, RIVET_NAME } from "../../../src/shared/names.js";
import "./sheets.css";

import { clock, dayDate, dayHeading } from "../../../src/shared/when.js";
import * as api from "../api.js";
import { button, describe, h, keepFocus } from "../dom.js";
import { loadPushHealth, onPushChanged, PUSH_NEEDS_PASSKEY, pushBanner, pushChanged } from "../push-health.js";
import type { PasskeysResponse } from "../../../src/shared/passkeys.js";
import { gateWords } from "../gate-words.js";
import { disablePush, enablePush, pushState, type PushState } from "../push.js";
import { onSessionReset, setSignedInByCode, signedInByCode } from "../session.js";
import { app, changed, sameSession, signedOut, subscribe } from "../state.js";
import type { BehaviourSection } from "../../../src/shared/behaviours.js";
import { behavioursPanel, loadBehaviours } from "./behaviours.js";
import { closeModels, loadModels, modelSettings } from "./model-settings.js";
import { infoTip } from "./info-tip.js";
import { failedWords, STALE_WORDS } from "./reading.js";
import { flash } from "./toast.js";
import { voiceSettings } from "./voice-settings.js";

// The header's settings sheet: who does what (each job's model, kept on the Mac), then
// this phone's read-aloud voice, notifications and devices.

let push: PushState | null = null;
/** The last read of this phone's push failed: `push` is the state read before it. */
let pushStale = false;
let pushBusy = false;
let unsubscribe: (() => void) | null = null;
let stopListening: (() => void) | null = null;
type SettingsTab = "general" | "behaviours";
/** General is today's page; Behaviours lists what Rivet does by itself. Each open starts on General. */
let tab: SettingsTab = "general";

/** Bumped by each read and each Turn on or off, so only the latest answer lands. */
let pushReads = 0;
/** Whether "Sign out desktop apps" shows: the server signs a device in by a code alone, or such a session is still live. */
let desktopApps = false;
let desktopAsk = false;
let desktopBusy = false;
/** Reads of the desktop apps started: only the latest one's answer counts, so a slow older one, failed or not, never undoes a newer. */
let desktopReads = 0;
/** Settings › Passkeys: the list, or why it is not shown; null while it is being read. */
let passkeyList: PasskeysResponse | null = null;
let passkeyError: string | null = null;
/** The passkey whose Remove is being confirmed, by its key. */
let passkeyAsk: string | null = null;
let passkeyBusy = false;
/** Only the latest read's answer counts, as with the desktop apps. */
let passkeyReads = 0;
/** This window signed in with a code alone: such a session can add no device and turn on no notifications (the server refuses it). */
const byCode = (): boolean => signedInByCode() === true;
onSessionReset(() => {
  desktopApps = desktopAsk = desktopBusy = false;
  passkeyList = passkeyError = passkeyAsk = null;
  passkeyBusy = false;
  passkeyReads++;
});

function readDesktopApps(): void {
  const current = sameSession();
  const mine = ++desktopReads;
  const latest = () => mine === desktopReads;
  void api.me().then(
    (me) => {
      if (!current() || !latest()) return;
      desktopApps = me.deviceSession === true || (me.deviceSessions ?? 0) > 0;
      setSignedInByCode(me.via === "device-code");
      changed();
    },
    // Unread, there may be desktop apps signed in: the sign-out stays offered, and says so if none was.
    () => {
      if (!current() || !latest()) return;
      desktopApps = true;
      changed();
    },
  );
}

function readPasskeys(): void {
  const current = sameSession();
  const mine = ++passkeyReads;
  const latest = () => current() && mine === passkeyReads;
  void api.passkeys().then(
    (list) => {
      if (!latest()) return;
      passkeyList = list;
      passkeyError = null;
      changed();
    },
    (error: unknown) => {
      if (!latest()) return;
      if (error instanceof api.ApiError && error.status === 401) return signedOut("Signed out.");
      // A window a code alone signed in: it sees no passkeys, and the panel says where to look instead.
      if (api.needsPasskey(error)) setSignedInByCode(true);
      else passkeyError = gateWords(error, "devices");
      changed();
    },
  );
}

function removePasskey(key: string): void {
  const current = sameSession();
  passkeyBusy = true;
  changed();
  void api.removePasskey(key).then(
    ({ ended, signedOut: own }) => {
      if (!current()) return;
      if (own) return signedOut("Signed out.");
      passkeyAsk = null;
      passkeyBusy = false;
      flash(ended === 0 ? "Passkey removed." : ended === 1 ? "Passkey removed. 1 sign-in ended." : `Passkey removed. ${ended} sign-ins ended.`, "ok");
      readPasskeys();
      readDesktopApps();
    },
    (error: unknown) => {
      if (!current()) return;
      if (error instanceof api.ApiError && error.status === 401) return signedOut("Signed out.");
      passkeyAsk = null;
      passkeyBusy = false;
      // A window a code alone signed in: the panel goes, as when the list is read.
      if (api.needsPasskey(error)) {
        setSignedInByCode(true);
        changed();
        return;
      }
      flash(error instanceof api.PasskeyCheckError ? "Not removed: the passkey check didn't finish." : `Not removed: ${gateWords(error, "devices")}`, "error");
      readPasskeys();
    },
  );
}

function signOutDesktopApps(): void {
  const current = sameSession();
  desktopBusy = true;
  changed();
  void api.revokeDeviceSessions().then(
    ({ ended, signedOut: own }) => {
      if (!current()) return;
      if (own) return signedOut("Signed out.");
      desktopAsk = desktopBusy = false;
      flash(ended === 0 ? "No desktop app was signed in." : ended === 1 ? "1 desktop app signed out." : `${ended} desktop apps signed out.`, "ok");
      readDesktopApps();
      changed();
    },
    (error: unknown) => {
      if (!current()) return;
      if (error instanceof api.ApiError && error.status === 401) return signedOut("Signed out.");
      desktopBusy = false;
      flash(`Not signed out: ${gateWords(error, "devices")}`, "error");
      changed();
    },
  );
}

function readPushState(): void {
  const mine = ++pushReads;
  // A failed read over a state read before keeps it and its controls, marked as the last read.
  const failed = () => {
    if (mine !== pushReads) return;
    pushStale = push !== null && push !== "unread";
    if (!pushStale) push = "unread";
    changed();
  };
  void pushState().then((state) => {
    if (state === "unread") return failed();
    if (mine !== pushReads) return;
    push = state;
    pushStale = false;
    changed();
  }, failed);
}

/** Try again on a failed read: "Checking…" until its answer comes. */
function retryPushState(): void {
  push = null;
  changed();
  readPushState();
}

export function mount(el: HTMLElement): void {
  unmount();
  tab = "general";
  const render = () => renderSettings(el);
  unsubscribe = subscribe(render);
  stopListening = onPushChanged(readPushState);
  render();
  void loadModels();
  void loadPushHealth();
  // Read on every open: a resync or the phone's own settings may have changed it since.
  readPushState();
  desktopAsk = false;
  readDesktopApps();
  passkeyAsk = null;
  if (!byCode()) readPasskeys();
}

export function unmount(): void {
  unsubscribe?.();
  unsubscribe = null;
  stopListening?.();
  stopListening = null;
  closeModels();
}

/** `done` is said only when the task ends in `expect`: a blocked phone answers "denied", never "on". */
function runPush(task: () => Promise<PushState | void>, done?: string, expect?: PushState): void {
  if (pushBusy) return;
  pushBusy = true;
  pushReads += 1;
  changed();
  task().then(
    (state) => {
      if (state) {
        push = state;
        pushStale = false;
      }
      if (done && (!expect || state === expect)) flash(done);
      else if (state === "denied") flash(PUSH_TEXT.denied, "warn");
      else if (done && state) flash("Notifications are still off.", "warn");
    },
    (error: unknown) => flash(describe(error), "error"),
  ).finally(() => {
    pushBusy = false;
    changed();
    // Reads the phone again (a read started meanwhile was dropped) and the server's phone count.
    void pushChanged();
  });
}

const PUSH_TEXT: Record<PushState, string> = {
  "ios-install": `Add ${APP_NAME} to your Home Screen first: tap Share, then Add to Home Screen, and open it from there.`,
  unsupported: "This browser can't show notifications.",
  unconfigured: "Push is not set up on the server yet.",
  unread: failedWords("notifications"),
  denied: `Notifications are blocked. Turn them on in Settings for ${APP_NAME}.`,
  off: "Off.",
  get on() {
    return `On. ${RIVET_NAME} pings you when a new card lands.`;
  },
};

function notifications(): HTMLElement {
  if (byCode()) return h("section", { class: "panel box notify" }, h("h3", { class: "panel-title" }, "Notifications on this phone"), h("p", { class: "panel-text" }, PUSH_NEEDS_PASSKEY));
  const state = push;
  return h(
    "section",
    { class: "panel box notify" },
    h(
      "h3",
      { class: "panel-title" },
      "Notifications on this phone",
      " ",
      infoTip("notifications", [state === "off" ? "Get a ping when a new card lands." : "", state === "on" || state === "off" ? "Needs you: sound. FYI: quiet." : ""]),
    ),
    h("p", { class: "panel-text", attrs: state === "unread" ? { role: "status" } : {} }, state ? PUSH_TEXT[state] : "Checking…"),
    pushStale ? h("p", { class: "reading-stale", attrs: { role: "status" } }, STALE_WORDS) : null,
    state === "unread" ? button("Try again", retryPushState, "primary big", pushBusy, "settings.push.retry") : null,
    state === "off" ? button("Turn on notifications", () => runPush(enablePush, "Notifications are on.", "on"), "primary big", pushBusy, "settings.push.on") : null,
    state === "on"
      ? h(
          "div",
          { class: "panel-actions" },
          button(
            "Send a test",
            () =>
              runPush(async () => {
                const result = await api.pushTest();
                flash(result.sent ? "Sent. Check your lock screen." : "No device took it. Turn notifications off and on.", result.sent ? "ok" : "warn");
              }),
            "big",
            pushBusy,
            "settings.push.test",
          ),
          button("Turn off", () => runPush(disablePush, "Notifications are off.", "off"), "ghost big", pushBusy, "settings.push.off"),
        )
      : null,
  );
}

/** When a passkey was last used: `Today 2:14pm`, `Sat 24 Oct 9:00am`. */
const usedAt = (at: string): string => `${dayHeading(at)} ${clock(at)}`;

/** "Passkey 3", "Passkeys 3 and 4", "Passkeys 2, 3 and 4". */
function passkeyNames(numbers: number[]): string {
  if (numbers.length === 1) return `Passkey ${numbers[0]}`;
  return `Passkeys ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;
}

/** What Remove does, said whole: only what the server ends is called ended, and what it leaves is named. */
function removeWords(passkey: PasskeysResponse["passkeys"][number], list: PasskeysResponse): string[] {
  const lines = [
    list.passkeys.length === 1
      ? "Remove your only passkey? After this, only your set-up link can sign in, and every device this passkey signed in is signed out."
      : passkey.current
        ? "Remove this passkey? It can't sign in again, and this device and every other it signed in are signed out."
        : "Remove this passkey? It can't sign in again, and every device it signed in is signed out.",
  ];
  const made = list.passkeys.flatMap((other, index) => (other.addedFrom === passkey.key ? [index + 1] : []));
  if (made.length === 1) lines.push(`${passkeyNames(made)} was made from its sign-in and stays. Remove it too if it isn't yours.`);
  if (made.length > 1) lines.push(`${passkeyNames(made)} were made from its sign-ins and stay. Remove them too if they aren't yours.`);
  if (list.unlinked === 1) lines.push("1 older sign-in isn't tied to any passkey. It stays signed in until it signs out or its 30 days end.");
  if (list.unlinked > 1) lines.push(`${list.unlinked} older sign-ins aren't tied to any passkey. They stay signed in until they sign out or their 30 days end.`);
  return lines;
}

function passkeyRow(passkey: PasskeysResponse["passkeys"][number], index: number, list: PasskeysResponse): HTMLElement {
  const only = list.passkeys.length === 1;
  const asking = passkeyAsk === passkey.key;
  const from = passkey.addedFrom === null ? -1 : list.passkeys.findIndex((other) => other.key === passkey.addedFrom);
  const fromWords = passkey.addedFrom === "removed" ? " from a removed passkey's sign-in" : from >= 0 ? ` from Passkey ${from + 1}'s sign-in` : "";
  return h(
    "div",
    { class: "passkey" },
    h("p", { class: "passkey-name" }, `Passkey ${index + 1}`, passkey.current ? h("span", { class: "passkey-here" }, "Signed in here") : null),
    h("p", { class: "panel-text" }, `Added ${dayDate(passkey.addedAt, Date.now())}${fromWords}`),
    h("p", { class: "panel-text" }, passkey.lastUsedAt ? `Last used ${usedAt(passkey.lastUsedAt)}` : "Not used to sign in since it was added"),
    asking
      ? h(
          "div",
          { class: "device-desktop" },
          ...removeWords(passkey, list).map((line) => h("p", { class: "panel-text" }, line)),
          h(
            "div",
            { class: "panel-actions" },
            button("Remove it", () => removePasskey(passkey.key), "danger big", passkeyBusy, "settings.passkey.remove-yes"),
            button(
              "Cancel",
              () => {
                passkeyAsk = null;
                changed();
              },
              "ghost big",
              passkeyBusy,
              "settings.passkey.remove-no",
            ),
          ),
        )
      : only && !list.lastRemovable
        ? h("p", { class: "panel-text" }, "Your only passkey. To remove it, make a passkey on another device first.")
        : button(
            "Remove",
            () => {
              passkeyAsk = passkey.key;
              changed();
            },
            "ghost big",
            passkeyBusy,
            "settings.passkey.remove",
          ),
  );
}

/** Settings › Passkeys: each saved passkey, when it was added and last used, and a Remove. A code alone's window sees none. */
function passkeys(): HTMLElement | null {
  if (byCode()) return null;
  const list = passkeyList;
  return h(
    "section",
    { class: "panel box device passkeys" },
    h(
      "h3",
      { class: "panel-title" },
      "Passkeys",
      " ",
      infoTip("passkeys", [
        "Removing a passkey signs out the devices it signed in. Your passkey checks it's you first.",
        "A sign-in from before passkeys were listed here isn't tied to any passkey. It stays until it signs out or its 30 days end.",
      ]),
    ),
    ...(passkeyError
      ? [h("p", { class: "panel-text" }, `Passkeys not read: ${passkeyError}`)]
      : list === null
        ? [h("p", { class: "panel-text" }, "Reading your passkeys…")]
        : list.passkeys.length === 0
          ? [h("p", { class: "panel-text" }, "No passkeys saved.")]
          : list.passkeys.map((passkey, index) => passkeyRow(passkey, index, list))),
  );
}

function device(): HTMLElement {
  const code = app.device;
  return h(
    "section",
    { class: "panel box device" },
    h("h3", { class: "panel-title" }, "Devices"),
    code
      ? h(
          "div",
          { class: "device-code" },
          h("p", { class: "panel-text" }, "On the new device, open this link or enter the code:"),
          h("p", { class: "code" }, code.code),
          h("p", { class: "panel-text break" }, `${location.origin}/#code=${code.code}`),
          h("p", { class: "panel-text" }, `Works once, until ${clock(code.expiresAt)}.`),
          button(
            "Done",
            () => {
              app.device = null;
              changed();
            },
            "ghost big",
            false,
            "settings.device.done",
          ),
        )
      : byCode()
        ? h("p", { class: "panel-text" }, "Add a device from a phone or computer signed in with a passkey.")
        : button(
            "Add a device",
            () => {
              const current = sameSession();
              void api.deviceCode().then(
                (value) => {
                  if (!current()) return;
                  app.device = value;
                  changed();
                },
                (error: unknown) => {
                  if (!current()) return;
                  // The server's word that a code alone made this session, where the window had not heard yet: the line above.
                  if (api.needsPasskey(error)) {
                    setSignedInByCode(true);
                    return changed();
                  }
                  flash(error instanceof api.PasskeyCheckError ? "No code made: the passkey check didn't finish." : gateWords(error, "devices"), "error");
                },
              );
            },
            "big",
            false,
            "settings.device.add",
          ),
    !desktopApps
      ? null
      : desktopAsk
        ? h(
            "div",
            { class: "device-desktop" },
            h("p", { class: "panel-text" }, "Sign out every desktop app that signed in with a code? Each needs a new code to come back."),
            h(
              "div",
              { class: "panel-actions" },
              button("Sign them out", signOutDesktopApps, "big", desktopBusy, "settings.device.desktop-yes"),
              button(
                "Cancel",
                () => {
                  desktopAsk = false;
                  changed();
                },
                "ghost big",
                desktopBusy,
                "settings.device.desktop-no",
              ),
            ),
          )
        : button(
            "Sign out desktop apps",
            () => {
              desktopAsk = true;
              changed();
            },
            "ghost big",
            false,
            "settings.device.desktop",
          ),
    // Signed out only once the server says so (or the session had already ended): a sign-out that never reached it
    // leaves the session live, so saying "Signed out." then would be wrong.
    button(
      "Sign out",
      () =>
        void api.logout().then(
          () => signedOut("Signed out."),
          (error: unknown) => (error instanceof api.ApiError && error.status === 401 ? signedOut("Signed out.") : flash(`Not signed out: ${gateWords(error, "devices")}`, "error")),
        ),
      "ghost big",
      false,
      "settings.device.signout",
    ),
  );
}

/** Shows a tab; the preview opens Behaviours with it. */
export function openTab(next: SettingsTab): void {
  tab = next;
  if (next === "behaviours") void loadBehaviours();
  changed();
}

function tabs(el: HTMLElement): HTMLElement {
  const tabButton = (name: SettingsTab, label: string) => {
    const pick = h("button", { class: "set-tab", attrs: { type: "button", role: "tab", "aria-selected": String(tab === name), "data-use": `settings.tab.${name}` } }, label);
    pick.addEventListener("click", () => {
      if (tab === name) return;
      openTab(name);
      const body = el.querySelector(".set");
      if (body) body.scrollTop = 0;
    });
    return pick;
  };
  return h("div", { class: "set-tabs box", attrs: { role: "tablist", "aria-label": "Settings" } }, tabButton("general", "General"), tabButton("behaviours", "Behaviours"));
}

/** A linked behaviour opens its section on General. */
function openSection(el: HTMLElement, section: BehaviourSection): void {
  openTab("general");
  el.querySelector(`[data-section="${section}"]`)?.scrollIntoView({ block: "start" });
}

function marked(panel: HTMLElement, section: BehaviourSection): HTMLElement {
  panel.dataset.section = section;
  return panel;
}

function renderSettings(el: HTMLElement): void {
  const scroll = el.querySelector(".set")?.scrollTop ?? 0;
  const body = h(
    "div",
    { class: "set" },
    tabs(el),
    ...(tab === "behaviours"
      ? [behavioursPanel((section) => openSection(el, section))]
      : [pushBanner(), marked(modelSettings(), "models"), marked(voiceSettings(), "voice"), marked(notifications(), "push"), passkeys(), device()]),
  );
  const refocus = keepFocus(el);
  el.replaceChildren(body);
  refocus();
  body.scrollTop = scroll;
}
