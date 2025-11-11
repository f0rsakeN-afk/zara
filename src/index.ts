import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Dirent } from "node:fs";
import chalk from "chalk";
import playerFactory from "play-sound";

interface Song {
  title: string;
  filepath: string;
}

type StopReason = "manual" | "skip";

const SUPPORTED_EXTENSIONS = new Set([".mp3", ".wav"]);
const MUSIC_DIRECTORY = path.join(os.homedir(), "Music");
const audioPlayer = playerFactory({});
const promptLabel = `${chalk.magentaBright("zara")} ${chalk.gray("❯ ")}`;
const tag = chalk.bgMagenta.black(" zara ");
const TITLE_COLUMN_WIDTH = 46;
const CARD_WIDTH = 40;
const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const logSymbols = {
  info: chalk.cyan("♪"),
  warn: chalk.yellow("⚠"),
  error: chalk.red("✖"),
};

const log = {
  info: (message: string) =>
    console.log(`${tag} ${logSymbols.info} ${message}`),
  warn: (message: string) =>
    console.log(`${tag} ${logSymbols.warn} ${message}`),
  error: (message: string) =>
    console.error(`${tag} ${logSymbols.error} ${message}`),
};

class TerminalMusicPlayer {
  private currentIndex: number | null = null;
  private activeProcess: ChildProcessWithoutNullStreams | null = null;
  private paused = false;
  private playbackToken = 0;
  private pendingStop:
    | {
        token: number;
        reason: StopReason;
      }
    | null = null;

  constructor(private songs: Song[]) {}

  hasSongs(): boolean {
    return this.songs.length > 0;
  }

  listSongs(): void {
    if (!this.hasSongs()) {
      printEmptyLibraryHint();
      return;
    }

    console.log(
      chalk.bold(
        `\nQueue • ${this.songs.length} track${
          this.songs.length === 1 ? "" : "s"
        }`
      )
    );
    console.log(chalk.gray("────────────────────────────────────────────"));
    this.songs.forEach((song, index) => {
      const isCurrent = index === this.currentIndex;
      const idxLabel = (index + 1).toString().padStart(2, "0");
      const statusIcon = isCurrent
        ? this.paused
          ? chalk.yellow("❚❚")
          : chalk.green("▶")
        : chalk.gray("♪");
      const title = truncateText(song.title, TITLE_COLUMN_WIDTH);
      const line = `${statusIcon} ${chalk.cyan(idxLabel)}  ${title}`;
      console.log(isCurrent ? chalk.bold(line) : line);
    });
    console.log(chalk.gray("────────────────────────────────────────────\n"));
  }

  playByDisplayIndex(displayIndex: number): void {
    if (!this.hasSongs()) {
      log.warn("There are no songs to play yet.");
      return;
    }

    const zeroBasedIndex = displayIndex - 1;
    if (
      Number.isNaN(zeroBasedIndex) ||
      zeroBasedIndex < 0 ||
      zeroBasedIndex >= this.songs.length
    ) {
      log.warn(
        `Song ${displayIndex} is out of range. Use the 'list' command to see valid numbers.`
      );
      return;
    }

    this.currentIndex = zeroBasedIndex;
    this.startPlayback();
  }

  pause(): void {
    if (!this.activeProcess) {
      log.warn("Nothing is playing.");
      return;
    }

    if (this.paused) {
      log.warn("Playback is already paused.");
      return;
    }

    const success = this.activeProcess.kill("SIGSTOP");
    if (!success) {
      log.error("Unable to pause the current track.");
      return;
    }

    this.paused = true;
    log.info(chalk.yellow("Paused.")); // highlight state
    const song = this.getCurrentSong();
    if (song) {
      renderNowPlayingCard(song.title, true);
    }
  }

  resume(): void {
    if (!this.activeProcess) {
      log.warn("Nothing is playing.");
      return;
    }

    if (!this.paused) {
      log.warn("Playback is already running.");
      return;
    }

    const success = this.activeProcess.kill("SIGCONT");
    if (!success) {
      log.error("Unable to resume the current track.");
      return;
    }

    this.paused = false;
    log.info(chalk.green("Resumed."));
    const song = this.getCurrentSong();
    if (song) {
      renderNowPlayingCard(song.title, false);
    }
  }

  stop(): void {
    if (!this.activeProcess) {
      log.warn("Nothing is playing.");
      return;
    }

    this.stopProcess("manual");
    this.currentIndex = null;
    log.info("Playback stopped.");
  }

  next(): void {
    if (!this.ensureQueue()) {
      return;
    }

    this.currentIndex =
      this.currentIndex === null
        ? 0
        : (this.currentIndex + 1) % this.songs.length;

    this.startPlayback();
  }

  previous(): void {
    if (!this.ensureQueue()) {
      return;
    }

    if (this.currentIndex === null) {
      this.currentIndex = 0;
    } else {
      this.currentIndex =
        (this.currentIndex - 1 + this.songs.length) % this.songs.length;
    }

    this.startPlayback();
  }

  showCurrentSong(): void {
    const song = this.getCurrentSong();
    if (!song) {
      log.info("Nothing is playing right now.");
      return;
    }

    log.info(`Now playing: ${chalk.green(song.title)}`);
    renderNowPlayingCard(song.title, this.paused);
  }

  private ensureQueue(): boolean {
    if (!this.hasSongs()) {
      log.warn("There are no songs to play yet.");
      return false;
    }

    if (this.currentIndex === null) {
      this.currentIndex = 0;
    }

    return true;
  }

  private getCurrentSong(): Song | null {
    if (this.currentIndex === null) {
      return null;
    }

    return this.songs[this.currentIndex] ?? null;
  }

  private startPlayback(): void {
    if (!this.ensureQueue()) {
      return;
    }

    const song = this.getCurrentSong();
    if (!song) {
      return;
    }

    if (this.activeProcess) {
      this.stopProcess("skip");
    }

    log.info(`${chalk.green("Now playing")} ${chalk.bold(song.title)}`);
    renderNowPlayingCard(song.title, false);

    const token = ++this.playbackToken;
    this.pendingStop = null;

    try {
      const child = audioPlayer.play(song.filepath, (err?: Error) => {
        if (token !== this.playbackToken) {
          return;
        }

        const stopReason =
          this.pendingStop && this.pendingStop.token === token
            ? this.pendingStop.reason
            : null;

        this.pendingStop = null;
        this.activeProcess = null;
        this.paused = false;

        if (stopReason) {
          return;
        }

        if (err) {
          log.error(`Playback error: ${err.message}`);
        }

        this.advanceToNextSong();
      }) as ChildProcessWithoutNullStreams;

      this.activeProcess = child;
    } catch (error) {
      this.activeProcess = null;
      log.error(`Failed to start playback: ${(error as Error).message}`);
    }
  }

  private stopProcess(reason: StopReason): void {
    if (!this.activeProcess) {
      return;
    }

    this.pendingStop = {
      token: this.playbackToken,
      reason,
    };
    this.activeProcess.kill("SIGKILL");
    this.activeProcess = null;
    this.paused = false;
  }

  private advanceToNextSong(): void {
    if (!this.hasSongs()) {
      return;
    }

    if (this.currentIndex === null) {
      this.currentIndex = 0;
    } else {
      this.currentIndex = (this.currentIndex + 1) % this.songs.length;
    }

    this.startPlayback();
  }
}

async function scanMusicDirectory(baseDir: string): Promise<Song[]> {
  const discovered: Song[] = [];

  async function walk(directory: string): Promise<void> {
    let entries: Dirent[];

    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        return;
      }
      throw err;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }

      const fullPath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }

      const extension = path.extname(entry.name).toLowerCase();
      if (!SUPPORTED_EXTENSIONS.has(extension)) {
        continue;
      }

      discovered.push({
        title: prettifyTitle(entry.name, extension),
        filepath: fullPath,
      });
    }
  }

  await walk(baseDir);
  return discovered.sort((a, b) => a.title.localeCompare(b.title));
}

function prettifyTitle(filename: string, extension: string): string {
  const withoutExtension = filename.slice(0, -extension.length);
  return withoutExtension
    .replace(/[\-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function printBanner(librarySize: number): void {
  console.log(chalk.magentaBright("\n♫  Zara Terminal Jukebox  ♫"));
  console.log(chalk.gray("──────────────────────────────────────────────"));
  console.log(`${chalk.gray("folder")}  ${chalk.cyan(MUSIC_DIRECTORY)}`);
  console.log(
    `${chalk.gray("tracks")}  ${chalk.cyan(
      librarySize.toString().padStart(2, "0")
    )}`
  );
  console.log(
    `${chalk.gray("vibe")}    ${chalk.gray(
      "Curated for zero-lag listening sesh"
    )}`
  );
  console.log(chalk.gray("──────────────────────────────────────────────\n"));
}

function printHelp(): void {
  const commands = [
    { cmd: "list", desc: "Show all songs and their index numbers" },
    { cmd: "play <n>", desc: "Start playing the song at index n" },
    { cmd: "pause", desc: "Pause the current song" },
    { cmd: "resume", desc: "Resume a paused song" },
    { cmd: "next", desc: "Skip to the next song" },
    { cmd: "prev", desc: "Go back to the previous song" },
    { cmd: "stop", desc: "Stop playback and clear the queue" },
    { cmd: "current", desc: "Show the currently playing song" },
    { cmd: "help", desc: "Show this help" },
    { cmd: "exit", desc: "Quit the player" },
  ];

  const longest = commands.reduce(
    (max, entry) => Math.max(max, entry.cmd.length),
    0
  );

  console.log(chalk.bold("Command palette"));
  console.log(chalk.gray("────────────────────────────────────────────"));
  commands.forEach(({ cmd, desc }) => {
    const padded = cmd.padEnd(longest + 2, " ");
    console.log(` ${chalk.cyan(padded)}${desc}`);
  });
  console.log(chalk.gray("────────────────────────────────────────────\n"));
}

function printEmptyLibraryHint(): void {
  const lines = [
    "No .mp3 or .wav files found in ~/Music.",
    "Drop tracks there to build your queue.",
    "Pro tip: run 'list' after adding files.",
  ];
  const width = Math.max(...lines.map((line) => line.length));
  const horizontal = "─".repeat(width + 2);

  console.log(chalk.gray(`\n┌${horizontal}┐`));
  lines.forEach((line) => {
    const padded = padPlain(line, width);
    console.log(`${chalk.gray("│ ")}${padded}${chalk.gray(" │")}`);
  });
  console.log(chalk.gray(`└${horizontal}┘\n`));
}

function renderNowPlayingCard(title: string, paused: boolean): void {
  const statusPlain = paused ? "Paused" : "Now Playing";
  const statusColored = paused
    ? chalk.yellow(statusPlain)
    : chalk.green(statusPlain);
  const displayTitle = truncateText(title, CARD_WIDTH);
  const horizontal = "─".repeat(CARD_WIDTH + 2);
  const statusPadding = Math.max(0, CARD_WIDTH - statusPlain.length);
  const titlePadding = Math.max(0, CARD_WIDTH - displayTitle.length);

  console.log(chalk.gray(`\n╭${horizontal}╮`));
  console.log(
    `${chalk.gray("│ ")}${statusColored}${" ".repeat(
      statusPadding
    )}${chalk.gray(" │")}`
  );
  console.log(
    `${chalk.gray("│ ")}${chalk.white(displayTitle)}${" ".repeat(
      titlePadding
    )}${chalk.gray(" │")}`
  );
  console.log(chalk.gray(`╰${horizontal}╯`));
}

function truncateText(text: string, max = TITLE_COLUMN_WIDTH): string {
  if (text.length <= max) {
    return text;
  }
  if (max <= 3) {
    return text.slice(0, max);
  }
  return `${text.slice(0, max - 1)}…`;
}

function padPlain(text: string, width: number): string {
  if (text.length >= width) {
    return text;
  }
  return `${text}${" ".repeat(width - text.length)}`;
}

async function withSpinner<T>(
  message: string,
  action: () => Promise<T>
): Promise<T> {
  if (!process.stdout.isTTY) {
    log.info(message);
    return action();
  }

  let frameIndex = 0;
  const renderLine = (symbol: string) => {
    process.stdout.write(`\r ${chalk.magenta(symbol)} ${message}`);
  };

  const defaultFrame = spinnerFrames[0] ?? "⠋";
  const getFrame = () => spinnerFrames[frameIndex] ?? defaultFrame;

  renderLine(getFrame());
  const interval = setInterval(() => {
    frameIndex = (frameIndex + 1) % spinnerFrames.length;
    renderLine(getFrame());
  }, 80);

  try {
    const result = await action();
    clearInterval(interval);
    process.stdout.write(`\r ${chalk.green("✔")} ${message}\n`);
    return result;
  } catch (error) {
    clearInterval(interval);
    process.stdout.write(`\r ${chalk.red("✖")} ${message}\n`);
    throw error;
  }
}

async function main(): Promise<void> {
  const songs = await withSpinner("Scanning your Music folder", () =>
    scanMusicDirectory(MUSIC_DIRECTORY)
  );
  const player = new TerminalMusicPlayer(songs);

  printBanner(songs.length);
  if (!songs.length) {
    printEmptyLibraryHint();
  } else {
    player.listSongs();
  }
  printHelp();

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: promptLabel,
  });

  const cleanup = () => {
    rl.close();
    player.stop();
    process.exit(0);
  };

  rl.on("line", (input) => {
    const trimmed = input.trim();
    if (!trimmed) {
      rl.prompt();
      return;
    }

    const [commandRaw, ...rest] = trimmed.split(/\s+/);
    const command = (commandRaw ?? "").toLowerCase();
    switch (command) {
      case "list":
        player.listSongs();
        break;
      case "play": {
        const indexArg = rest[0];
        if (!indexArg) {
          log.warn("Usage: play <number> — use 'list' to see song numbers.");
          break;
        }
        const parsed = Number.parseInt(indexArg, 10);
        player.playByDisplayIndex(parsed);
        break;
      }
      case "pause":
        player.pause();
        break;
      case "resume":
        player.resume();
        break;
      case "next":
        player.next();
        break;
      case "prev":
      case "previous":
        player.previous();
        break;
      case "stop":
        player.stop();
        break;
      case "current":
        player.showCurrentSong();
        break;
      case "help":
        printHelp();
        break;
      case "exit":
      case "quit":
        cleanup();
        return;
      default:
        log.warn(`Unknown command: ${command}`);
        printHelp();
        break;
    }

    rl.prompt();
  });

  rl.on("SIGINT", () => {
    cleanup();
  });

  rl.prompt();
}

main().catch((error) => {
  log.error(`Unexpected error: ${(error as Error).message}`);
  process.exit(1);
});
