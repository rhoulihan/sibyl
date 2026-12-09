---
description: Register, find, open, question or release saved context windows
argument-hint: "register | find <topic> | list | status | open <window> | ask <handle> <question> | release <handle> | attach <handle>"
disable-model-invocation: true
---

The user ran `/sibyl:ctx $ARGUMENTS`. Run the subcommand below with the Sibyl MCP tool it
names, and follow the Sibyl skill's rules.

| Subcommand | What to do |
|---|---|
| `register` | Save the current session as a context window, following skill rule 8: `register_begin`, show the user the draft and ask, then `register_confirm` or `register_cancel`. Running this command is the user's agreement to begin; saving still waits for their answer. |
| `find <topic>` | Call `find` with the topic as the query; show each match's name, kind, summary, size in tokens, refresh date and staleness. |
| `list` | Call `list`; show every window's name, kind, status, size in tokens and refresh date, or say the collection is empty. |
| `status` | Call `status`; show this session's open and attached incarnations with their idle minutes, or say none are open. |
| `open <window>` | Call `open` with the window's name or id (running this command is the user's agreement); report the handle. |
| `ask <handle> <question>` | Call `ask` with the handle and the question; summarize the answer with its citations and name the window as the source. |
| `release <handle>` | Call `release` with the handle. |
| `attach <handle>` | Call `attach` with the handle; give the user the command it returns to run in a new terminal. |

With no subcommand, or one not in the table, show the usage line
`/sibyl:ctx register | find <topic> | list | status | open <window> | ask <handle> <question> | release <handle> | attach <handle>`
and call no tool.
