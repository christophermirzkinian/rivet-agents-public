import { agentName, paintAiTag } from "../cloud-agent.js";
import { h } from "../dom.js";
import { copyButtons } from "./agents.js";
import { showRivetChat } from "./chat.js";
import { closeSheet, openSheet } from "./sheet.js";

// Rivet's pop-up: a tap on him at his desk opens Copy summary and the way to his chat.

export function openRivetSummary(): void {
  const chat = h(
    "button",
    {
      class: "btn",
      attrs: { type: "button", "data-use": "desks.rivet.chat" },
      on: {
        click: () => {
          closeSheet();
          showRivetChat();
        },
      },
    },
    `${agentName()}'s chat`,
  );
  openSheet(agentName(), { mount: (el) => el.append(copyButtons()), unmount: () => {} }, "Close", chat, { className: "rivet-sum", use: "rivet-summary" });
  // The desk's sheet is headed by the agent's name: on a hosted machine with its AI tag, as the band and Chat are.
  const heading = document.querySelector<HTMLElement>(".rivet-sum .sheet-title");
  if (heading) paintAiTag(heading);
}
