# Rivet setup checklist (5 minutes)

Tick these after running [`SETUP-PROMPT.md`](../SETUP-PROMPT.md), or any time Rivet feels as if it isn't
coordinating. "Rivet folder" means your clone, not `~/.rivet-agents/app`. "Name" means the Rivet folder's name.

**Settings**
- [ ] `.env` in the Rivet folder has `RIVET_MONITOR_CHAT=<name>`, `RIVET_URL`, your `RIVET_TIME_ZONE` and, if your
      agents work on GitHub, `RIVET_REPOS`.
- [ ] `npm run install-bridge -- --status` shows both agents loaded (run `npm run install-bridge` again after any
      `.env` change).

**The main agent**
- [ ] `npm run chat -- ls` lists a chat called `<name>`, running in the Rivet folder.
- [ ] `npm run chat -- read <name> --lines 60` shows that it read its job and state file and that a
      `pass-timer.mjs` runs in its background.
- [ ] `~/.rivet-agents/monitor/state.md` exists, lists what's open and names the memory folder.

**The round trip**
- [ ] A phone message with no Reply lands in the main agent, not in a new chat.
- [ ] Given an ask, the main agent opens a separate chat for it, with a PLAN ONLY brief, and doesn't do the work itself.
- [ ] That chat's report appears in `~/.rivet-agents/chats/reports/`, the main agent acts on it without being asked,
      and it closes the chat when the work is done.

**Memory**
- [ ] The memory folder has an index file, and it grows when you correct the main agent.
- [ ] Rivet's mind on the phone shows that folder (`scripts/install-mind.sh --status`).
- [ ] Each work repo's `CLAUDE.md` has the "Working with Rivet" block from `docs/how-rivet-works.md`.

**If a box won't tick**
- Main agent missing its job: it was started without `.env`. Close it and start it again from the Rivet folder with
  `node --env-file=.env scripts/rivet-chat.mjs new <name> --cwd "$PWD"`. The job loads only at session start.
- Phone messages still opening new chats: `.env` lacks `RIVET_MONITOR_CHAT`, or the bridge wasn't reinstalled
  after you set it.
- Nothing happens between your messages: the pass timer isn't running. Tell the main agent "arm your pass timer".
