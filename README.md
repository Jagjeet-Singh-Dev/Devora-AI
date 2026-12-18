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
devora rules           show or create the rule book (--regenerate)
devora vault set|list|remove
```

Settings such as the budget are in `~/.devora/config.json`.

Commands run on your machine with your user permissions. Read "Limits of running without a sandbox" in DESIGN.md.

## Development

`npm run typecheck`, `npm test`
