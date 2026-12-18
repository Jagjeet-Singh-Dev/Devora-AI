# Devora AI

A local CLI that develops in your PHP repos with a team of agents. See [DESIGN.md](DESIGN.md).

## Setup

Needs Node.js 24, git, PHP, [Ollama](https://ollama.com) and [gh](https://cli.github.com).

```
npm install
npm run build
npm link                      # puts `devora` on your PATH
ollama pull nomic-embed-text
gh auth login
devora login                  # your Claude account
devora doctor
```

To use an API key instead: `devora login --api-key`, then `devora vault set ANTHROPIC_API_KEY --global`.

The Claude account option is for your own personal use. Anthropic recommends API keys for Agent SDK projects, and anyone else using Devora needs their own.

## Use

Run `devora` inside a repo, on the branch you want changed.

```
devora                 start a chat
devora resume [id]     continue a session
devora sessions        list sessions
devora index           update the search index
devora index status    show what is indexed and what changed since
devora rules init      draft starter rule files
devora rules list      show which rules apply (optionally: list <files>)
devora vault set|list|remove
```

### Rules

Rules are Markdown files in the target repo: `.devora/rules/global.md` and one per module (a direct subfolder of `app/` or `src/`). Each states its paths, and each `##` heading is one rule:

```
---
paths:
  - "app/Billing/**"
---
## no-float-money
Money is stored and calculated as integer cents, never as float.
```

The global file always applies; a module file applies when a touched file matches. The Reviewer reports broken rules by name. Agents cannot edit `.devora/`.

Settings such as the budget are in `~/.devora/config.json`.

Commands run on your machine with your user permissions. Read "Limits of running without a sandbox" in DESIGN.md.

## Development

`npm run typecheck`, `npm test`
