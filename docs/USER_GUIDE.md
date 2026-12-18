# Devora AI: User Guide

- [Part 1: Overview](#part-1-overview) (for everyone)
- [Part 2: Setup and use](#part-2-setup-and-use) (for developers)
- [Part 3: An end-to-end example](#part-3-an-end-to-end-example)

---

## Part 1: Overview

### What is Devora AI?

Devora is a program you run in your terminal. You describe a job in plain language, such as "fix the wrong total on discounted orders", and a team of AI agents works on your PHP project to do it. You approve the plan before any code changes, and you approve again before anything is committed or published.

### The team

| Agent | What it does | Can it change code? |
|---|---|---|
| **CORTEX** | The lead. Understands your request, writes the plan, summarizes the result | No |
| **Analyzer** | Explains the problem in simple words and asks you questions | No |
| **Context bot** | Finds the relevant code | No |
| **Developer** | Writes the code | Yes |
| **Reviewer** | Checks correctness, your rules, performance and side effects | No |
| **QA** | Writes and runs tests for edge cases | Temporary tests only |

Small jobs skip the agents they don't need. The plan tells you which ones will run.

### Benefits

- **You stay in control.** Approval is required for the plan, commit, push and pull request.
- **Understand before changing.** The problem is explained and unclear points are asked first.
- **Built-in review and testing.** Problems go back to the Developer automatically, for up to 3 rounds.
- **Follows your team's rules.** Write them once; broken rules are reported by name.
- **Knows your codebase.** It keeps a search index of your project, built on your machine.
- **Predictable spending.** Each task has a budget ($5 by default, estimated). It asks before going over.
- **Honest reporting.** The summary lists what was not done, not tested or still open.
- **Traceable.** Approvals and commands are logged.

### What to know before you start

- **Your code is sent to Anthropic.** "Local" means storage. The code the agents read goes to Anthropic's API.
- **There is no sandbox.** Commands run on your machine with your permissions. Tests can erase a real database, so always point them at a test database.
- **AI can be wrong.** Read the plan and the diff before approving.
- **Current limits:** PHP projects, one user, no load testing.

---

## Part 2: Setup and use

### Requirements

Node.js 24 or newer, git, PHP, [Ollama](https://ollama.com), the [GitHub CLI `gh`](https://cli.github.com), an OS keyring, and a Claude account or an Anthropic API key.

### Install (once)

Run these in the `devora-ai` folder:

```bash
npm install
npm run build
npm link                        # adds the `devora` command
ollama pull nomic-embed-text    # local model used for code search
gh auth login
```

Then sign in, one of two ways:

```bash
devora login                    # your Claude account (personal use only)
```

```bash
devora login --api-key
devora vault set ANTHROPIC_API_KEY --global   # key is stored in your OS keyring
```

Check everything:

```bash
devora doctor                   # every line should say "ok"
```

### Prepare your project (once per repo)

```bash
cd /path/to/your-php-project
devora index                    # build the search index
devora rules init               # optional: draft rule files for you to approve
```

### Daily use

1. `cd` into your project and switch to the branch you want changed. Devora does not create branches unless you ask.
2. Run `devora`.
3. Type your task at the `Task` prompt.
4. Answer questions and approve or reject each step.
5. Type `exit` to leave.

**Tips for good tasks**

- Say what happens, what should happen, and where: *"On checkout, a 10% coupon is applied twice. It should apply once."*
- Keep one task to one goal.
- You can also just ask questions: *"How are refunds calculated?"*

### Commands

| Command | Purpose |
|---|---|
| `devora` | Start a chat |
| `devora resume [id]` | Continue a session |
| `devora sessions` | List sessions |
| `devora index` | Update the search index |
| `devora index status` | Show what is indexed and what changed |
| `devora rules init` | Draft the missing rule files |
| `devora rules list [files]` | Show which rules apply |
| `devora vault set\|list\|remove` | Manage secrets |
| `devora login` / `logout` | Sign in or out |
| `devora doctor` | Check the setup |

### Rules

Rules are Markdown files in your project: `.devora/rules/global.md` (always applies) and one per module folder under `app/` or `src/`. Each `##` heading is one rule.

```markdown
---
paths:
  - "app/Billing/**"
---
## no-float-money
Money is stored and calculated as integer cents, never as float.
```

Devora also reads your project's `CLAUDE.md`. Agents cannot edit `.devora/`.

### Commands Devora runs in your project

The first time, you approve a list such as `php -l`, PHPUnit, Pest or PHPStan, and set test variables such as `DB_DATABASE=app_test`.

- The Developer runs listed commands without asking.
- **QA asks before every command.**
- Installs, network access, deletes and migrations always ask.
- `git` and `gh` are refused. Only Devora commits and pushes, after you approve.

Note that a listed test command runs whatever code was just written, without another question.

### Settings

`~/.devora/config.json` holds the models, budget (`budgetUsd`), turn limit (`maxTurns`), embedding model and Ollama address. Your sessions, index and logs are also under `~/.devora/`.

### Troubleshooting

| Problem | Fix |
|---|---|
| `Not signed in` or `No API key` | `devora login`, or set the key in the vault |
| Ollama check fails | Start Ollama, then `ollama pull nomic-embed-text` |
| `gh` check fails | `gh auth login` |
| "Another session is editing..." | Finish the other session in this repo |
| "The branch changed" | Don't switch branches during a task |
| "No rules in this repo" | Optional: `devora rules init` |

---

## Part 3: An end-to-end example

> This is an illustration based on how the program works, not a recorded run. The project, files, messages and numbers are invented.

**Situation:** customers say a 10% coupon takes off too much. You are on branch `fix-coupon`.

### 1. Start

```text
$ cd ~/projects/shop
$ devora
Session a1b2 in /home/you/projects/shop. Type a task, or "exit".
Task: A 10% coupon is applied twice on checkout. It should apply once.
```

### 2. Triage and analysis

CORTEX classifies this as a small bug. The Analyzer reads the code and reports:

```text
Analysis
The discount is subtracted when the cart is totaled, and again when the order is created.
Cause: OrderService::create() repeats the discount done in CartTotal.
Questions: Should existing wrong orders be corrected too?
```

You answer: `No, only new orders.`

### 3. Plan approval (first checkpoint)

```text
Plan
Remove the second discount so the coupon is applied only in CartTotal.

Steps:
- Use the cart total in OrderService::create()
- Add a test for an order with a coupon
Files:
- app/Billing/OrderService.php
- tests/Billing/CouponTest.php
Risks:
- Other code may call OrderService without a cart total
Agents: context, developer, reviewer, qa
Skipped: none

Approve this plan?  > Approve / Ask for changes / Cancel
```

Nothing has changed yet. You choose **Approve**.

### 4. Context

The Context bot finds `OrderService.php`, `CartTotal.php` and the places that call them.

### 5. Test setup (first run in this repo only)

```text
Commands that would run without asking
php -l
vendor/bin/phpunit
Allow these without asking each time?  yes
Variables for test runs: DB_DATABASE=shop_test,APP_ENV=testing
Run commands with this environment?  yes
```

### 6. Develop, review, fix

The **Developer** edits the two files and runs `php -l` and PHPUnit.

The **Reviewer** finds a problem:

```text
Broken rules
no-float-money
[high] app/Billing/OrderService.php:42 The total is calculated as a float.
       Suggested fix: use integer cents.

Fix round 1 of 3.
```

The Developer fixes it and the Reviewer approves.

### 7. QA

QA writes temporary tests in `tests/_devora/` and asks before running them:

```text
Command needs approval
["vendor/bin/phpunit","tests/_devora"]
Reason: check coupon edge cases
Run it?  yes
```

Cases such as no coupon, 100% coupon and rounding all pass. The temporary tests are then removed.

### 8. Summary

```text
Summary
Done:
- Coupon is applied once
- Test added for an order with a coupon
Not done:
- Existing orders were not corrected
QA cases:
- pass: no coupon
- pass: 100% coupon
- pass: rounding of odd cents
```

### 9. Commit, push, pull request (three separate approvals)

```text
(diff is shown)
Commit these files?                       yes
Push fix-coupon to origin?                yes
(pull request title and text are shown)
Open this pull request?                   yes
https://github.com/your-org/shop/pull/128
Estimated cost: $0.90
```

Saying "no" at the commit step leaves the changes in your working folder for you to inspect. Saying "no" later keeps the commit or push already made.

### The flow in one line

```text
Task → Analysis → Plan ✋ → Context → Develop ⇄ Review → QA → Summary → Commit ✋ → Push ✋ → PR ✋
```

✋ = your approval. If QA fails, the work goes back to the Developer.
