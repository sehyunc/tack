# tack

A visual issue board for projects that agents work on.

Tickets are cards on a canvas. Each card is to the right of the tickets that block it. Agents read and write the board through an MCP server. A human watches the board live in a browser.

![The board](docs/board.png)

## What it does

- Puts cards left to right by dependency, with lines between a ticket and its blockers.
- Groups cards in milestone frames with a progress footer. A milestone can collapse to one chip.
- Has parent tickets that open and close to show their child tickets.
- Highlights the lines and the linked cards of the card under the pointer.
- Shows the detail of a ticket in a side panel, with "Copy as prompt".
- Has a phone layout below a width of 768 px: "Now" (work in progress, your decisions, next work, last results), "Activity" (the changes, newest first) and a read-only board.
- Serves the same data to agents through MCP: `ready`, `claim`, `comment`, `close` and 23 more tools.

The agent is the primary writer. On the page, a human can change a ticket status and add or remove a blocker line. All other changes go through MCP.

## Quick start

You need Node 22 or later.

```sh
git clone https://github.com/sehyunc/tack.git && cd tack
npm ci
npm run build
npm start
```

Open http://127.0.0.1:5810.

The board list is empty at first. To see a sample board, stop the server, then:

```sh
mkdir -p data && cp scripts/fixtures/demo.json data/
npm start
```

## Connect an agent

The MCP endpoint is `http://127.0.0.1:5810/mcp` (streamable HTTP, no login).

Claude Code:

```sh
claude mcp add --transport http tack http://127.0.0.1:5810/mcp
```

Other clients: add a remote MCP server with that URL.

Then tell the agent, for example: "Make a tack board for this project." The server instructions tell the agent to call `prime` first. `prime` gives the workflow guide and the board state.

### The agent loop

`ready` → `show` → `claim` → `comment` → `close`

| Tool | Function |
| --- | --- |
| `prime` | Workflow guide and board state. Call it first. |
| `ready` | Open tickets with no open blocker, by priority. |
| `show` | One ticket with its blockers, children and comments. |
| `claim` / `unclaim` | Take or release a ticket. Only one actor can hold a ticket. |
| `comment` | Add a note to a ticket. |
| `close` / `reopen` | Close a ticket with a reason, or open it again. |
| `human` | Hand a decision to the human (status "needs human"). |
| `blocked` | Tickets that wait, and what they wait for. |

Board tools: `list_boards`, `get_board`, `create_board`, `create_milestone`, `update_milestone`, `list_tickets`, `get_ticket`, `get_ticket_prompt`, `create_ticket`, `update_ticket`, `delete_ticket`, `add_blocker`, `remove_blocker`, `list_context`, `get_context`, `put_context`, `delete_context`.

The loop follows the model of [beads](https://github.com/gastownhall/beads).

## Settings

| Variable | Default | Function |
| --- | --- | --- |
| `PORT` | `5810` | Port of the server. |
| `BOARD_DATA_DIR` | `./data` | Folder of the board files. |
| `TLDRAW_LICENSE_KEY` | not set | License key of the tldraw SDK. See "License". |

## Data

Each board is one JSON file in `BOARD_DATA_DIR`, with a change log beside it (`<board>.events.jsonl`). There is no database. To make a backup, copy the folder.

## Security

**The server has no login.** It listens on `127.0.0.1` only. Each program that can connect to the port can read and change all boards. Do not put it on the open internet. To use it from a different machine, use a private network (for example Tailscale or an SSH tunnel).

## Tests

```sh
npm run check:layout
npm run test:collapse
npm run test:agent
npm run test:mobile
```

`npm run test:mcp` and `npm run smoke` need a server that runs on test data. The first lines of `scripts/mcp-test.mjs` and `scripts/smoke.mjs` give the commands. `smoke` needs Google Chrome.

## License

The canvas is the [tldraw SDK](https://tldraw.dev). The tldraw SDK is not open source software. It has its own license:

- Without a key, the SDK is for development only. It works on `localhost`.
- For daily use, each person or team that runs tack needs their own key from tldraw. For a personal, non-commercial project, tldraw gives a hobby key on request: https://tldraw.dev/get-a-license/hobby
- Set the key in `TLDRAW_LICENSE_KEY`. With a hobby key, the "made with tldraw" mark must stay on the canvas. Do not remove it.

Read the terms: https://tldraw.dev/community/license

tack is not a tldraw product and has no connection with tldraw Inc. Its look follows the issue board that the tldraw team showed in public posts.
