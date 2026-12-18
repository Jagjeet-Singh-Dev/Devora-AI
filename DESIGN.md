# Devora AI: Design

Status: **approved and built**. Not yet run against the Anthropic API, Ollama or `gh`.

## 1. Scope

A local, single-user CLI that automates development work in your PHP repos (4–5 today). Language support is modular, so others can be added.

**"Local" means storage.** Code and context that agents read are sent to Anthropic's API.

Not in v1: load testing, multiple users, Docker or sandboxed execution, languages other than PHP.

## 2. Architecture

The **orchestrator** is plain TypeScript. It owns the pipeline, approvals, budget, locks and git writes. No model can skip these.

Each agent is a separate Agent SDK `query()` call with its own prompt, model and tools, and returns JSON checked against a schema. No agent can start another agent. CORTEX decides *what* should happen; the orchestrator does it.

```
request
  -> CORTEX (triage) -> Analyzer -> CORTEX (plan)
  -> [APPROVE PLAN]
  -> Context bot -> Developer -> Reviewer -> QA      (on failure, back to Developer, max 3 rounds)
  -> CORTEX (summary)
  -> [APPROVE COMMIT] -> [APPROVE PUSH] -> [APPROVE PR]
```

For small tasks CORTEX may propose a shorter path (for example, Developer and Reviewer only). The plan lists which agents will run and which are skipped, so you approve that too.

## 3. Stack

| Part | Choice |
|---|---|
| Runtime | TypeScript on Node.js 24 |
| Agents | `@anthropic-ai/claude-agent-sdk` (0.3.352 checked on 2026-12-18, pinned) |
| CLI | Commander, `@clack/prompts` |
| Schemas | Zod |
| Storage and search | SQLite (`better-sqlite3`) for sessions; LanceDB for the index; ripgrep for text search |
| Embeddings | Ollama, `nomic-embed-text` (configurable) |
| Parsing | tree-sitter with the PHP, JavaScript and TypeScript grammars |
| Secrets | OS keyring via `@napi-rs/keyring` |
| Git and PRs | `git`, `gh` |

Prerequisites not yet installed on this machine: Ollama and `gh`.

## 4. Folder structure

```
devora-ai/
  src/
    cli/            commands, chat loop, terminal prompts, doctor
    orchestrator/   pipeline, setup approvals, budget, repo write lock
    agents/         agent definitions, output schemas, SDK runner
    harness/        tools, policy hook, command runner, git, change tracking, redaction
    rag/            index and search, PHP chunking, embeddings
    rulebook/       load, match and write rules
    vault/          keyring access
    store/          SQLite schema and queries
    config.ts       settings and data paths
    ui.ts           the interface all user questions go through
  tests/
  DESIGN.md
```

Data lives outside your repos:

```
~/.devora/
  config.json              models, budget, embedding model
  devora.db                repos, sessions, tasks, approvals, audit log
  claude/                  SDK transcripts (CLAUDE_CONFIG_DIR)
  repos/<repo-id>/
    index/                 LanceDB table and file hashes
    commands.json          approved commands for this repo
    lock                   the one session allowed to edit and run
  sessions/<session-id>/
    baseline/              copies of files before Devora changed them
    artifacts/             plan, reports, command logs
```

## 5. Agents

| Agent | Model | Role | Input | Output | Tools |
|---|---|---|---|---|---|
| CORTEX | opus-5-5 | Triage, plan, route, summarize | Request, context, analysis, reports | Triage, Plan, Summary | `search_code`, Read |
| Context bot | sonnet-5-5 | Gather relevant code | Approved Plan | ContextPack | `search_code`, Read, `git_read` |
| Analyzer | sonnet-5-5 | Explain the problem simply, list assumptions and questions, propose a plan | Request, Triage | Analysis | Read, `search_code` |
| Developer | opus-5-5 | Write readable, optimized code | Approved Plan, ContextPack, findings | ChangeReport | Read, Edit, Write, `search_code`, `run_command` |
| Reviewer | opus-5-5 | Performance, high traffic, effects on related code | Plan, diff | ReviewReport | Read, `search_code`, `git_read` |
| QA | sonnet-5-5 | Edge cases and the whole workflow, with the repo's own test runner | Plan, diff, ReviewReport | QAReport | Read, `search_code`, `run_command`, `write_temp_test` |

Every agent also receives the applicable rules (section 9) and, if present, the repo's `CLAUDE.md`. Full model IDs are `claude-<name>`.

- **Reviewer** cannot edit or run anything. Its high-traffic check is by reading code: N+1 queries, missing indexes, unbounded queries, caching, locking and race conditions.
- **QA** writes temporary tests only in `tests/_devora/`, which the harness removes afterward. Tests worth keeping are reported and added by the Developer, so they get reviewed.

## 6. Handoffs

All handoffs pass through the orchestrator and are saved. Agents share no conversation history.

| From → To | Data |
|---|---|
| CORTEX → Analyzer | `Triage {goal, type, size, questions[], path[]}` |
| CORTEX → Context bot | the approved `Plan` |
| Context bot → Developer | `ContextPack {brief, files[{path, lines, why}], relatedCallers[], conventions[], unknowns[]}` |
| Analyzer → CORTEX | `Analysis {explanation, cause, assumptions[], questions[], options[], recommendation, steps[], files[], risks[]}` |
| CORTEX → you → Developer | `Plan {explanation, steps[], files[], agents[], testPlan, risks[]}` |
| Developer → Reviewer | `ChangeReport {filesChanged[], summary, commandsRun[]}` plus the real diff |
| Reviewer → Developer or QA | `ReviewReport {verdict, findings[{severity, file, line, problem, fix, rule}]}` |
| QA → Developer or CORTEX | `QAReport {verdict, cases[{name, steps, expected, actual, pass}], notRun[]}` |
| CORTEX → you | `Summary {done, notDone, openFindings[], commitMessage, prText}` |

Rules:
- You are asked `Triage.questions` and `Analysis.questions` before the plan is written, and blocking `ContextPack.unknowns` before development.
- The plan and the summary name the skipped agents.
- The diff comes from the harness, not from the Developer's description.
- After 3 fix rounds, the loop ends and you are shown what is still open. Nothing is committed without your approval.
- If a step needs something outside the approved plan, the plan comes back to you.

## 7. Permissions and harness

### SDK settings for every agent

- `tools`: only the built-ins listed in section 5, so there is no built-in Bash, Agent or web access. `tools` restricts; `allowedTools` only pre-approves.
- Custom tools are served in-process with `createSdkMcpServer`.
- `permissionMode: "dontAsk"`: anything not pre-approved is denied.
- A `PreToolUse` hook checks every call. It, not `canUseTool`, is the gate, because `canUseTool` is skipped for pre-approved calls.
- `settingSources: []`, `strictMcpConfig: true`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, so your personal Claude setup does not leak in.

### File rules

- Read and write only inside the current repo.
- Secret files (`.env*`, keys, certificates, credential configs) are blocked for reading, searching and indexing.
- `.git/` and `.devora/` are never writable by agents.
- Before the first edit of a file, a copy goes to `baseline/`.

### Commands

`run_command` runs on your machine, in your checked-out branch. **QA asks you before every command, listed or not.**

- For the Developer, commands in `commands.json` (for example `php -l`, PHPUnit, Pest, PHPStan) run without asking. You approve this list per repo.
- **Every other command asks you first.** Dependency installs, network access, deletes and database migrations are labelled as such, and are never added to the list.
- Git commands that change state are refused.
- The command gets a clean environment with only the variables approved for it. Output is redacted before an agent sees it.
- After each command the harness checks the branch, commit and refs. An unexpected change stops the task.

### Limits of running without a sandbox

Commands run with your full user permissions. A script, test or Composer hook can delete files, use the network or read secrets, including from an unlocked keyring, and Devora cannot see inside it. Tests can also wipe a real database (for example Laravel's `RefreshDatabase`). So the first time QA runs in a repo, you confirm which database and environment tests use.

A listed command such as PHPUnit, run by the Developer, runs whatever code the task has just written, without a further question.

### Git

No agent can write to git. The orchestrator commits, pushes and opens PRs, each only after your approval.

- Changes are made in the branch you have checked out. No branch is created or switched unless you ask.
- If you switch branches during a task, it pauses.
- Only files changed by the task are committed. If one already had your uncommitted edits, the approval screen warns you that they would be included.

## 8. Approval points

| # | When | You see |
|---|---|---|
| 1 | Rule files first drafted, or a new rule proposed | Full text of the files or the rule |
| 2 | Repo command list and test environment first set, or changed | Commands, database, variables |
| 3 | Plan ready | Explanation, steps, files, agents, risks |
| 4 | Command not on the list | Exact command and reason |
| 5 | Plan must change, or budget reached | What happened and options |
| 6 | Commit | Diff, message, open findings |
| 7 | Push | Remote, branch, commits |
| 8 | Pull request | Base, title, body |

Every answer is written to the audit log. There is no "approve everything" option for 6–8.

## 9. RAG and rule book

**Index, one per repo**
- Updated when a chat starts, at task start and after edits. New repo: full index. Known repo: only new or changed files (by hash); deleted files are removed.
- PHP, JavaScript and TypeScript are split by function and class with tree-sitter; other text files by size.
- Stored per chunk in LanceDB: path, lines, symbol, text, embedding. Embedding is local (Ollama), so indexing costs nothing.
- The Context bot combines vector search, ripgrep and reading the live files. Live files win: a hit from a changed file is re-located or dropped, and cited lines that do not exist are removed from the brief.
- Ignored files, binaries, dependency folders, secret files and files containing recognized keys are skipped.
- If Ollama is down, files stay unindexed until the next run; text search still works.

**Rule book, in the target repo**
- `.devora/rules/global.md` plus one file per module (a direct subfolder of `app/` or `src/`). No RAG: files are read directly and `.devora/` is not indexed.
- Each file states its `paths` in front matter; each `##` heading is a named rule.
- The global file always applies. A module file applies when a file being touched matches: the Analyzer's files while planning, then the planned and really changed files.
- Rules are read once per task, so changes made during a task apply to the next one.
- The Reviewer reports each broken rule by name, and a broken rule goes back to the Developer.
- `devora rules init` has an agent draft the missing files, written after your approval. A rule proposed after a task is added to `global.md`, also only with your approval.

## 10. Vault

- The OS keyring holds the Anthropic API key and per-repo app or database secrets. `gh` keeps its own login.
- Sign-in is either the API key (default) or your own Claude account (`devora login`). The account sign-in runs in Anthropic's own flow through the unmodified Claude Code program, which stores its token under `~/.devora/claude`. Commands running on your machine could read that file.
- With an account, usage counts against your plan limits and dollar budgets are estimates only. It is for your personal use: anyone else needs their own API key.
- Agents see secret names, never values.
- The API key goes only to the SDK process, never to `run_command`.

## 11. Sessions, budget, CLI

- Each session has its own CORTEX, resumed with the SDK's `resume`. Other agents start fresh on every call.
- Any number of sessions can analyze and plan. **Only one per repo can edit and run commands**, from plan approval until the commit is decided. Others wait.
- Budget: $5 per task. The orchestrator totals all calls and passes the remainder as `maxBudgetUsd`. The figure is an estimate and can be slightly exceeded.
- Each call also has a `maxTurns` limit.

```
devora                 start a chat in the current repo
devora resume [id]     continue a session
devora sessions        list sessions
devora login|logout    use your Claude account (login --api-key to switch back)
devora index           update the index
devora index status    what is indexed and what changed since
devora rules init      draft starter rule files
devora rules list      show which rules apply
devora vault set|list|remove
devora doctor          check sign-in, Ollama, gh, keyring
```

## 12. Stored data

| Data | Where | Contents |
|---|---|---|
| Repos | `devora.db` | path, id, last indexed |
| Sessions and tasks | `devora.db` | repo, branch, CORTEX session id, state, cost |
| Approvals and audit | `devora.db` | what, decision, time, commands run |
| Handoffs and logs | `sessions/` | JSON from section 6, redacted output |
| Baselines | `sessions/` | original files |
| Index | `index/` | chunks, vectors, file hashes |
| Transcripts | `claude/` | full agent conversations, which include code |
| Secrets | OS keyring | values only here |

Data is kept until you delete it.

## 13. To verify while building

- How long an in-process tool call can wait for your answer before it times out.
- The `dontAsk`, `PreToolUse` and custom tool combination behaves as described.
- `@napi-rs/keyring` works on your desktop.
- `nomic-embed-text` search quality on your PHP code.

## 14. Build order

1. CLI, config, vault, `doctor`.
2. Harness: file rules, command runner, git guard.
3. Indexer, search, rule book.
4. CORTEX, Context bot, Analyzer and plan approval.
5. Developer, Reviewer, QA and the fix loop.
6. Commit, push, PR.
7. Multiple sessions and resume.

Testing happens only with your permission.
