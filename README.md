# tack

A visual board for [beads](https://github.com/gastownhall/beads) (`bd`), the issue tracker that agents use.

Each beads workspace is one board. Tickets are cards on a canvas. Each card is to the right of the tickets that block it. Agents write with the `bd` command; the page follows each change live. The page is read-only.

![The board](docs/board.png)

## What it does

- Puts cards left to right by dependency, with lines between a ticket and its blockers.
- Shows each top-level epic as a frame with a progress footer. A frame can collapse to one chip.
- Shows a ticket with children as a parent card that opens and closes.
- Highlights the lines and the linked cards of the card under the pointer.
- Shows the detail of a ticket in a side panel, with "Copy as prompt".
- Has a phone layout below a width of 768 px: "Now" (work in progress, your decisions, next work, last results), "Activity" (the changes, newest first) and the board.

## Requirements

- Node 22 or later.
- `bd` 1.3.1 or later in `PATH`.

## Quick start

```sh
git clone https://github.com/sehyunc/tack.git && cd tack
npm ci
npm run build
```

Tell tack which beads workspaces to show. Write a JSON list of folders to `~/.config/tack/workspaces.json`:

```json
[
	"/path/to/project-a",
	{ "path": "/path/to/project-b", "id": "b", "name": "Project B" }
]
```

Then start the server and open http://127.0.0.1:5810:

```sh
npm start
```

To add a board, add a line to the file. A restart is not necessary.

To see sample boards, run `npm run fixture /tmp/tack-demo`, then start with `TACK_WORKSPACES=/tmp/tack-demo/workspaces.json npm start`.

## How beads maps to the board

| beads | tack |
| --- | --- |
| Top-level epic | Frame. Issues with no epic go to the frame "No epic". |
| Child of an epic | Card |
| Issue with children | Parent card |
| `blocks` dependency | Line |
| Label `human` | "Needs you" |
| Label `context` | Document in the "Context" list (body in the description) |
| `bd ready` | "Ready to start". The list is the same as the output of `bd ready`. |

System issues (message, event, gate, molecule) do not show.

## Activity

Turn on the events journal in each workspace to see each change:

```sh
bd -C /path/to/project config set events-journal true
```

Without the journal, Activity shows only the times of creation, start and close, and the comments.

## Settings

| Variable | Default | Function |
| --- | --- | --- |
| `PORT` | `5810` | Port of the server. |
| `TACK_WORKSPACES` | `~/.config/tack/workspaces.json` | Path of the workspace list. |
| `TLDRAW_LICENSE_KEY` | not set | License key of the tldraw SDK. See "License". |

tack calls `bd --readonly` only. It never writes to a workspace.

## Move an old tack board to beads

Versions of tack before beads kept each board in a JSON file. To copy one into a beads workspace:

```sh
npm run migrate -- <board.json> <workspace-folder>
```

A second run creates nothing new.

## Security

**The server has no login.** It listens on `127.0.0.1` only. Each program that can connect to the port can read all boards. Do not put it on the open internet. To use it from a different machine, use a private network (for example Tailscale or an SSH tunnel).

## Tests

```sh
npm test
```

The tests build beads workspaces in a temporary folder and need `bd` and Google Chrome.

## License

The canvas is the [tldraw SDK](https://tldraw.dev). The tldraw SDK is not open source software. It has its own license:

- Without a key, the SDK is for development only. It works on `localhost`.
- For daily use, each person or team that runs tack needs their own key from tldraw. For a personal, non-commercial project, tldraw gives a hobby key on request: https://tldraw.dev/get-a-license/hobby
- Set the key in `TLDRAW_LICENSE_KEY`. With a hobby key, the "made with tldraw" mark must stay on the canvas. Do not remove it.

Read the terms: https://tldraw.dev/community/license

tack is not a tldraw product and has no connection with tldraw Inc. Its look follows the issue board that the tldraw team showed in public posts.
