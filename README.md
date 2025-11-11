# Zara — Terminal Jukebox

Zara is a terminal-native music queue that scans your `~/Music` folder for `.mp3`/`.wav` files and lets you control playback with crisp, low-latency CLI feedback. It is built with TypeScript and pipes audio through [`play-sound`](https://github.com/shime/play-sound), so it works with whatever media backend your OS provides.

## Highlights
- Styled prompt, queue table, and "Now Playing" cards so the CLI feels intentional.
- Live spinner while scanning your library so the app never feels laggy.
- Queue controls (`list`, `play`, `pause`, `resume`, `next`, `prev`, `stop`, `current`, `exit`) with colorful status logs.
- Safe directory walk that only collects `.mp3` and `.wav` files (recursively).

## Requirements
- Node.js 18+ (for `fs/promises` and ESM support).
- A command-line audio backend supported by `play-sound` (e.g., `afplay`, `mpg123`, `mplayer`, `ffplay`, or VLC).
- Audio files stored somewhere under `~/Music`.

## Getting Started
1. Install dependencies:
   ```bash
   npm install
   ```
2. Drop `.mp3` or `.wav` tracks into `~/Music` (subfolders are fine).
3. Build and run the player:
   ```bash
   npm run start
   ```
   The `start` script compiles TypeScript to `dist/` and launches the CLI.

## Command Palette
| Command     | Description                                |
| ----------- | ------------------------------------------ |
| `list`      | Show every discovered song with an index   |
| `play <n>`  | Start playback for the song at index `n`   |
| `pause`     | Pause the active track                     |
| `resume`    | Resume a paused track                      |
| `next`      | Skip to the next song in the queue        |
| `prev`      | Jump to the previous song                  |
| `stop`      | Stop playback and clear the queue          |
| `current`   | Show the current track card                |
| `help`      | Reprint the command palette                |
| `exit`      | Quit the player cleanly                    |

## Development Notes
- The code lives in `src/index.ts`; run `npm run build` to emit `dist/index.js`.
- `play-sound` shells out to a system binary. Install one that fits your platform if you do not already have one (macOS provides `afplay`, Linux users often install `mpg123` or `mplayer`).
- The CLI automatically rescans `~/Music` when it starts. If you add songs while it is running, use `list` to refresh the queue.

Enjoy the vibes ✨
