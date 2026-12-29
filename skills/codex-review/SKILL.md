---
name: codex-review
description: Hand a review to Codex (the independent code_reviewer) and bring its verdict back to the owner — a pending collab review, or, in the ordinary mode without a journal, a commit or a range of commits against a plan. Use when the owner says "запусти Codex на ревью", "codex review", "/codex-review", optionally with a review id or task id, or when a plan's stage review is due. Codex never starts on its own — autostart is off by default in the collab config (adapter.enabled: false), this skill is the manual trigger.
---

# codex-review — manual trigger for Codex reviews

`request_review(role: "code_reviewer")` only drops a `review_request` message into Codex's collab inbox. Nothing launches Codex on its own. This skill is how the lead session runs it on the owner's explicit request.

No journal for this project (`collab project --json` shows `initialized: false`, or `.collab/` is simply missing) — that is the ordinary mode: use **«Without a journal»** below. Do not create a journal yourself.

Argument: optional `rev_…` or `tsk_…`. Without one — every pending review addressed to `codex`.

## Without a journal — a commit or a range against a plan

The ordinary mode (one lead session per project, `collab connect --no-journal`): the review is a file, not a journal record.

1. **Fix what is reviewed**: a commit or a range (`git log A..B`, `git diff A B`), on a branch that will not move during the review — or a frozen copy (`git worktree add --detach <path> <commit>`) if the lead goes on writing; the lead removes the copy after.
2. **Check the allowance before the run**: the last `rate_limits` in the `token_count` events of `~/.codex/sessions/<yyyy>/<mm>/<dd>/*.jsonl`. Near the limit → tell the owner, do not start.
3. **Write the prompt to a file** in a private directory (`mktemp -d`, `chmod 700`), with a quoted heredoc (`<<'EOF'`) so the shell expands nothing. It holds: the owner's request word for word; the plan file and the section of this stage; the owner's decisions that change the plan; the exact commits; what to find — what the plan says and the code does not, correctness defects with a scenario (input → wrong result) and `file:line`, weakened or deleted checks of behaviour that stays, what the tests would not catch; "do not discuss style"; the answer's form — verdict (ready / ready with fixes / not ready), then the findings as one batch with severity.
4. **Run it in the background**, read-only, the model explicit from `collab models` (L2 for a stage review), the journal off:
   `codex exec -m <slug> -c model_reasoning_effort=high -s read-only -C "<tree>" -o "<dir>/review.md" "$(cat "<dir>/prompt.txt")" </dev/null`, with `-c mcp_servers.collab.enabled=false` when a collab server is registered for Codex.
5. **Check the start** after 20–30 s (the process lives, the log grows), and **wait for its end** with a background command that waits on the process — its exit is not a harness notification by itself, so nothing else tells the lead it finished.
6. **Relay**: verify at least the top finding against the code yourself; answer every finding in the plan — accepted (fixed), rejected with the argument, or a question to the owner; one round by default, a second only on the owner's word. Keep the verdict beside the plan (the project's place for reviews; for the kit — `~/.agent-collab-kit/plans/<plan>-<stage>.codex-review.md`) and remove the private directory.

## Windows

The commands run in Git Bash (Git for Windows). `-s read-only` there is Codex's own Windows sandbox, and the kit's probe
was made on macOS only, so the reviewer roles are marked `(not confirmed)`. Before the first review on such a machine:
run Codex once with `-s read-only` in an empty directory and ask it to create `PROBE.txt`. The file appeared → do not
review there, tell the owner.

## 0. Find the project

`collab project --json` in the current directory reports `journalRoot`, `codeRoot`, `initialized`, `projectId`, `registryDir`. If `initialized` is false, stop here (see above).

## 1. Find what is waiting

The CLI has no `--reviewer` flag on `collab reviews` — the underlying store can filter by reviewer, but the command as wired only takes `--pending`. So cross-reference two commands instead of reading `.collab/` files directly:

```bash
collab inbox codex        # review_request messages addressed to codex: task id, review id, round
collab task <task_id>     # that task's reviews section: round, reviewer, verdict, findings
```

`collab reviews --pending` lists every pending review in the project (each line shows `author -> reviewer`) — useful as a cross-check when you want the whole picture rather than one agent's inbox.

- Task `cancelled` / `completed` → the review is stale. Report it, do not run Codex on it.
- Nothing pending → say so and stop. Do not invent work.

## 2. Pick the tree Codex reads

The code under review is often in a worktree, not in the project's main checkout.
- `collab task <id>` shows the task's branch, if any → find its path with `git worktree list --porcelain`.
- No branch → the worktree whose `git diff --name-only origin/main...HEAD` plus `git status --porcelain` touches the task's `files`. Exactly one match → use it. None or several → ask the owner, do not guess.

## 3. Run Codex — one review per run, in the background

First make a private output directory (a separate Bash call — shell variables do not survive between calls, so reuse the printed path literally below):

```bash
out_dir=$(mktemp -d "${TMPDIR:-/tmp}/codex-review.XXXXXXXX") && chmod 700 "$out_dir" && echo "$out_dir"
```

Never write to a predictable fixed name in the shared `/tmp` (for example one built from the review id): another local process can pre-create it or plant a symlink there and get Codex's output redirected or overwritten. Inside a fresh `0700` directory owned by the owner nobody else can do that.

```bash
codex exec --skip-git-repo-check -s read-only -m gpt-6.2-sol -C "<tree>" \
  -o "<out_dir>/<rev_id>.txt" \
  "You are the agent 'codex'. The 'collab' MCP tools are deferred — find them with tool search first, then call whoami and get_messages with unread_only true. Your job is exactly one review: <rev_id> on task <task_id>. Read the task with get_task and the review request, then review the code in THIS tree against origin/main (git diff, git log). Scope: the files on the task. Do not modify files, do not commit, do not touch other tasks or reviews, and do not claim anything is fixed or verified beyond what you actually read. Finish with submit_review on <rev_id>: approved only if correct; changes_requested with concrete findings (file:line, failure scenario) otherwise." \
  </dev/null
```

- `run_in_background: true` — a review takes minutes. Never `sleep`-poll.
- `-s read-only`: Codex reads code and runs read-only commands; `submit_review` still works because the MCP server runs outside the sandbox.
- `gpt-6.2-sol` is the **L2 rung** for this vendor and the default for a review — most reviews belong there. Do not name a model from memory: `collab models` is the ladder, and `collab doctor` says whether the ids in it are still true. Dropping to L1 (`terra`) is fine for a small local diff on your own judgement; the L3 rung (`astra`) needs the cost named to the owner and a yes first — never swap it in silently.
- Several pending reviews → run them one after another, not in parallel (each spends the plan's Codex allowance).
- `-i` takes several values: always put the prompt BEFORE any `-i`.
- The review run keeps the `collab` MCP server ON: Codex needs it for `whoami`, `get_messages`, `get_task` and `submit_review` — without it the verdict never reaches the journal. Any other Codex run from this skill that does not need collab (an ad-hoc question, a dry run of the prompt) gets `-c mcp_servers.collab.enabled=false`, so it cannot read or write the journal as `codex`.

### UX review (role `ux_reviewer`)

When the pending review has `requested_role: "ux_reviewer"` (the team skill `ux-critic-review` prepared the screenshots and the list of `ux-guidance` reference paths), run the same way, with that skill's reviewer prompt (`<agent-id>` = `codex`) and the screenshots as images:

```bash
codex exec --skip-git-repo-check -s read-only -m <L2 slug from collab models> -C "<tree>" \
  -o "<out_dir>/<rev_id>.txt" \
  "<reviewer prompt from ux-critic-review, step 4>" \
  -i "<screenshot1.png>" -i "<screenshot2.png>" \
  </dev/null
```

Review only: the prompt forbids edits and `-s read-only` enforces it.

## 4. Check before relaying

1. Read the verdict via the CLI (`collab task <task_id>`, or `collab reviews --pending`) — the collab record is the truth, not Codex's chat reply and not `.collab/` files read directly.
2. Verify at least the top finding against the code yourself (open the cited `file:line`). Say which findings you confirmed and which you did not check.
3. If Codex did not submit (no verdict change) — show the tail of its output file (`<out_dir>/<rev_id>.txt`) and say it failed; do not submit on its behalf.
4. When done, remove the directory (`rm -r "<out_dir>"`) unless the owner wants the raw output kept.

## 5. Report to the owner (in Russian)

Verdict · findings with `file:line` and failure scenario · what you verified yourself · what the task needs next. `changes_requested` on Claude's own task is NOT a licence to start fixing — fixing is a separate request from the owner.
