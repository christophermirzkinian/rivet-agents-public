# Set up Rivet's main agent

Rivet works best with one **main agent**: a single chat that you talk to, which opens a chat for each job, keeps
track of every ask, saves what it learns and reports back. Out of the box it is switched off, and every phone message
starts a new chat of its own. This prompt switches it on and checks the whole engine.

**How to use it:** finish the README install first (steps 1 to 5). Then, in a terminal in this folder (the Rivet
clone), run `claude`, paste everything between the two lines below, and answer its few questions. It takes about 10
minutes and ends with a pass/fail table. [`docs/setup-checklist.md`](docs/setup-checklist.md) is the same check as
tick boxes.

---

You are setting up Rivet's main agent on this Mac. The current folder is the Rivet clone. You are a setup session,
not the main agent: do not act on reports, asks or chats. Check each step, fix what is missing, and keep a list of
what you found and what you changed. Ask me only for what you can't find out yourself. Never print, copy or move a
token or secret. `.env` holds Rivet's tokens: never Read, open, `cat` or `grep` it (apart from `grep -c`, which prints
only a count), and change it only with the `set-env` command below. Never delete anything. Never edit
a file git tracks here, and never write outside this clone, `~/.rivet-agents/` and the memory folder, unless I say yes.
If a check fails, report it rather than patching Rivet's code.

`set-env` means this command, run in this folder. It sets each `NAME=value` line in `.env`, adds the ones that are
missing, turns a leading `~/` in a value into your home folder, and prints only the names it set:

    node -e 'const fs=require("fs");let t=fs.readFileSync(".env","utf8");for(let kv of process.argv.slice(1)){const k=kv.split("=")[0];kv=kv.replace(/^([^=]+)=~\//,(m,n)=>n+"="+require("os").homedir()+"/");const re=new RegExp("^"+k+"=.*$","gm");t=re.test(t)?t.replace(re,()=>kv):t.replace(/\n*$/,"\n")+kv+"\n";console.log("set "+k)}fs.writeFileSync(".env",t)' NAME=value NAME2=value2

1. **The main agent's name.** It is this folder's name (`basename "$PWD"`). Rivet uses the same word for the chat
   name, the folder name and `RIVET_MONITOR_CHAT`. The name must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. If it
   doesn't (spaces, for example), stop and tell me to rename or re-clone the folder. If the folder is
   `~/.rivet-agents/app`, stop and tell me to run this in my own clone instead.
2. **`.env`.** Check `.env` exists (`test -f .env`). If it doesn't, tell me to run `npm run setup` first, and stop.
   Ask me for my time zone (an IANA name such as `America/New_York`) and which GitHub repos (`owner/name`,
   comma-separated) my agents work in. Then `set-env RIVET_MONITOR_CHAT=<name> RIVET_TIME_ZONE=<zone>`, plus
   `RIVET_REPOS=<repos>` if I gave any. If `grep -c '^RIVET_URL=' .env` prints 0, also
   `set-env RIVET_URL=http://127.0.0.1:8130` (the address the `rivet` CLI already uses by default), so the main
   agent's pass timer can watch the board. Then `chmod 600 .env`.
3. **The state file.** If `~/.rivet-agents/monitor/state.md` is missing, create it with the headings
   `## Memory folder`, `## Open asks`, `## Open chats`, `## Waiting on` and `## Holds`, and nothing under them.
4. **Memory.** Find the memory folder Claude Code gives a session in this folder (your own instructions name it; it
   is usually under `~/.claude/projects/`). If there is none, use `~/.rivet-agents/memory/`, create it, and add an
   empty index file to it. Write the folder's path under `## Memory folder` in the state file. The main agent reads
   it there at every start.
5. **Rivet's mind.** `set-env RIVET_MIND_MEMORY_DIR=<memory folder>`. Ask me if I keep a notes folder, and if so
   `set-env RIVET_MIND_NOTES_DIR=<notes folder>`. Then install it with `.env` loaded, which prints nothing from it:
   `node --env-file=.env -e 'require("child_process").execFileSync("scripts/install-mind.sh",{stdio:"inherit"})'`.
   Check it with `scripts/install-mind.sh --status`.
6. **The bridge picks up the new settings.** Run `npm run install-bridge`, then `npm run install-bridge -- --status`.
   Both agents should be loaded. From now on a phone message with no Reply goes to the main agent.
7. **Hooks.** Check that `.claude/settings.json` lists `.claude/hooks/session-start.mjs` under SessionStart. Then run
   the hook by hand as the main agent's session would:
   `echo '{"cwd":"'"$PWD"'"}' | RIVET_MONITOR_CHAT=<name> CLAUDE_PROJECT_DIR="$PWD" node .claude/hooks/session-start.mjs`.
   Its JSON output must contain `You are the monitor`. If it is empty, check that you are on the latest Rivet
   (`git pull`).
8. **Start the main agent.** It must start with `.env` loaded, so it learns its name. If `npm run chat -- ls` already
   shows a chat named `<name>`, close it (`npm run chat -- close <name>`), because it was started without its job.
   Then run
   `node --env-file=.env scripts/rivet-chat.mjs new <name> --cwd "$PWD" --prompt "Start your first pass."`
   and, after a minute, `npm run chat -- read <name> --lines 60`. You should see that it read its job and state file
   and started `node scripts/pass-timer.mjs` in the background.
9. **Smoke test.** Ask me to send one message from the phone with no Reply, such as "What is open?". Check, with
   `npm run chat -- read <name>`, that it arrived in the main agent and not in a new chat. Then ask the main agent (by
   phone, or `npm run chat -- send <name> --text "..."`) to open one throwaway chat in another folder with a one-line
   PLAN ONLY brief. Check that the chat's report appears in `~/.rivet-agents/chats/reports/`, that the main agent acts
   on it without being asked, and that it closes the chat.
10. **Work repos (only with my yes).** Show me the "Starter CLAUDE.md for a work repo" block from
    `docs/how-rivet-works.md`. For each repo I name, add it to that repo's `CLAUDE.md` only if I say yes.
11. **Report.** End with a table: each step, PASS / FIXED / FAIL, and one line on what you saw. Then list anything
    only I can do. After that I talk to the main agent, and this session can be closed.

---
