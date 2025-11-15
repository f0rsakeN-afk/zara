import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Dirent } from "node:fs";
import chalk from "chalk";
import playerFactory from "play-sound";
import { parseFile } from "music-metadata";

interface Song {
  title: string;
  filepath: string;
  durationSeconds: number | null;
}

type StopReason = "manual" | "skip";
type RepeatMode = "off" | "all" | "one";
interface ProgressSnapshot {
  elapsedSeconds: number | null;
  durationSeconds: number | null;
}
interface SeekParseResult {
  seconds: number;
  relative: boolean;
}

const SUPPORTED_EXTENSIONS = new Set([".mp3", ".mp4", ".wav"]);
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

const DEFAULT_VOLUME_PERCENT = 100;
const MIN_VOLUME_PERCENT = 0;
const MAX_VOLUME_PERCENT = 250;
const VOLUME_STEP = 10;
const BOOST_STEP = 25;

interface PlaybackArgsOptions {
  volumePercent: number;
  startSeconds?: number;
}

interface PlayerBackendAdapter {
  readonly supportsBoost: boolean;
  readonly supportsSeek: boolean;
  readonly maxPercent?: number;
  readonly minPercent?: number;
  readonly description: string;
  buildArgs(options: PlaybackArgsOptions): string[];
}

const PLAYER_BACKEND_ADAPTERS: Record<string, PlayerBackendAdapter> = {
  afplay: {
    supportsBoost: false,
    supportsSeek: false,
    maxPercent: 100,
    minPercent: 0,
    description: "Apple's afplay only allows 0-100% gain.",
    buildArgs({ volumePercent }: PlaybackArgsOptions): string[] {
      const normalized = clamp(volumePercent, 0, 100) / 100;
      return ["-v", normalized.toFixed(2)];
    },
  },
  mplayer: {
    supportsBoost: true,
    supportsSeek: true,
    maxPercent: 250,
    minPercent: 0,
    description: "mplayer softvol supports boosting up to 250%.",
    buildArgs({ volumePercent, startSeconds }: PlaybackArgsOptions): string[] {
      const volume = Math.round(clamp(volumePercent, 0, 250));
      const args = [
        "-really-quiet",
        "-nolirc",
        "-noautosub",
        "-softvol",
        "-softvol-max",
        "250",
        "-volume",
        volume.toString(),
      ];
      if (startSeconds && startSeconds > 0) {
        args.push("-ss", startSeconds.toFixed(2));
      }
      return args;
    },
  },
  mpg123: {
    supportsBoost: true,
    supportsSeek: false,
    maxPercent: 250,
    minPercent: 0,
    description: "mpg123 exposes a gain factor so Zara can boost audio.",
    buildArgs({ volumePercent }: PlaybackArgsOptions): string[] {
      const normalized = clamp(volumePercent, 0, 250) / 100;
      const factor = Math.max(0, Math.round(32768 * normalized));
      return ["-f", factor.toString()];
    },
  },
  mpg321: {
    supportsBoost: false,
    supportsSeek: false,
    maxPercent: 100,
    minPercent: 0,
    description: "mpg321 caps gain at 100%.",
    buildArgs({ volumePercent }: PlaybackArgsOptions): string[] {
      const normalized = Math.round(clamp(volumePercent, 0, 100));
      return ["-g", normalized.toString()];
    },
  },
  play: {
    supportsBoost: true,
    supportsSeek: false,
    maxPercent: 250,
    minPercent: 0,
    description: "SoX 'play' accepts a scalar above 1.0 for boosts.",
    buildArgs({ volumePercent }: PlaybackArgsOptions): string[] {
      const normalized = clamp(volumePercent, 0, 250) / 100;
      return ["-q", "-v", normalized.toFixed(2)];
    },
  },
  cvlc: {
    supportsBoost: true,
    supportsSeek: true,
    maxPercent: 250,
    minPercent: 0,
    description: "VLC gain allows boosting beyond 100%.",
    buildArgs({ volumePercent, startSeconds }: PlaybackArgsOptions): string[] {
      const normalized = clamp(volumePercent, 1, 250) / 100;
      const args = ["--gain", normalized.toFixed(2), "--play-and-exit"];
      if (startSeconds && startSeconds > 0) {
        args.unshift(`--start-time=${startSeconds.toFixed(2)}`);
      }
      return args;
    },
  },
};

class VolumeController {
  private level = DEFAULT_VOLUME_PERCENT;

  constructor(
    private readonly playerName: string | null,
    private readonly adapter: PlayerBackendAdapter | null
  ) {}

  getLevel(): number {
    return this.level;
  }

  setLevel(requested: number): { level: number; clamped: boolean } {
    if (!Number.isFinite(requested)) {
      return { level: this.level, clamped: false };
    }

    const normalized = Math.round(requested);
    const nextLevel = clamp(normalized, MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT);
    const clamped = nextLevel !== normalized;
    this.level = nextLevel;
    return { level: this.level, clamped };
  }

  adjust(delta: number): number {
    return this.setLevel(this.level + delta).level;
  }

  boost(): number {
    return this.setLevel(this.level + BOOST_STEP).level;
  }

  reset(): number {
    return this.setLevel(DEFAULT_VOLUME_PERCENT).level;
  }

  hasBackendSupport(): boolean {
    return Boolean(this.playerName && this.adapter);
  }

  buildPlayOptions(startSeconds = 0): Record<string, string[]> | undefined {
    if (!this.playerName || !this.adapter) {
      return undefined;
    }

    const args = this.adapter.buildArgs({
      volumePercent: this.level,
      startSeconds,
    });
    return {
      [this.playerName]: args,
    };
  }

  supportsSeeking(): boolean {
    return Boolean(this.playerName && this.adapter?.supportsSeek);
  }

  describeCurrent(): string {
    return `Volume ${this.level}%`;
  }

  describeBackend(): string {
    if (!this.playerName) {
      return "No CLI audio backend detected yet. Install mplayer, mpg123, or SoX for per-track gain control.";
    }

    if (!this.adapter) {
      return `${this.playerName} does not expose command-line gain controls, so Zara cannot adjust audio independently of the system volume.`;
    }

    const rangeText = this.adapter.supportsBoost
      ? `supports boosts up to ${
          this.adapter.maxPercent ?? MAX_VOLUME_PERCENT
        }%`
      : `only supports ${this.adapter.maxPercent ?? 100}%`;
    const seekText = this.adapter.supportsSeek
      ? "Seeking is supported."
      : "Seeking is not supported on this backend.";
    return `${this.playerName}: ${this.adapter.description} (${rangeText}). ${seekText}`;
  }
}

class PromptVisualizer {
  private rl: readline.Interface | null = null;
  private timer: NodeJS.Timeout | null = null;
  private playing = false;
  private paused = false;
  private phase = 0;
  private rlClosed = false;
  private statusProvider: (() => string | null) | null = null;

  constructor(private readonly basePrompt: string) {}

  attachReadline(rl: readline.Interface): void {
    this.rl = rl;
    this.rlClosed = false;
    rl.once("close", () => {
      this.rlClosed = true;
      this.clearTimer();
    });
    this.resetPrompt(false);
  }

  setStatusProvider(provider: () => string | null): void {
    this.statusProvider = provider;
  }

  start(): void {
    if (!process.stdout.isTTY) {
      return;
    }
    this.playing = true;
    this.paused = false;
    this.ensureTimer();
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!this.playing || !process.stdout.isTTY) {
      return;
    }
    this.renderFrame();
  }

  stop(): void {
    this.playing = false;
    if (!process.stdout.isTTY) {
      return;
    }
    this.clearTimer();
    this.resetPrompt();
  }

  private ensureTimer(): void {
    if (!process.stdout.isTTY) {
      return;
    }
    if (this.timer) {
      return;
    }
    this.renderFrame();
    this.timer = setInterval(() => {
      if (!this.playing) {
        return;
      }
      this.renderFrame();
    }, 140);
  }

  private clearTimer(): void {
    if (!this.timer) {
      return;
    }

    clearInterval(this.timer);
    this.timer = null;
  }

  private renderFrame(): void {
    if (!this.rl || !process.stdout.isTTY || this.rlClosed) {
      return;
    }

    const bars = this.buildBars();
    const indicator = this.paused ? chalk.yellow("❚❚") : chalk.green("▶");
    const status = this.statusProvider?.() ?? null;
    const frame = `${this.basePrompt}${chalk.gray(" ")}${indicator} ${bars}${
      status ? ` ${status}` : ""
    } `;
    this.rl.setPrompt(frame);
    this.rl.prompt(true);
  }

  private resetPrompt(shouldEcho = true): void {
    if (!this.rl || this.rlClosed) {
      return;
    }

    this.rl.setPrompt(this.basePrompt);
    if (shouldEcho) {
      this.rl.prompt(true);
    }
  }

  private buildBars(): string {
    const palette = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
    const columns = 8;
    const frames: string[] = [];

    for (let i = 0; i < columns; i += 1) {
      const waveA = Math.sin(this.phase + i * 0.6);
      const waveB = Math.cos(this.phase * 0.7 + i * 1.3);
      const combined = waveA * 0.6 + waveB * 0.4;
      const normalized = (combined + 1) / 2; // ~[0, 1]
      const energy = this.paused ? normalized * 0.25 : normalized;
      const index = Math.min(
        palette.length - 1,
        Math.max(0, Math.floor(energy * palette.length))
      );
      frames.push(chalk.magenta(palette[index] ?? "▁"));
    }

    this.phase += this.paused ? 0.04 : 0.12;
    return frames.join(" ");
  }
}

class TerminalMusicPlayer {
  private currentIndex: number | null = null;
  private activeProcess: ChildProcessWithoutNullStreams | null = null;
  private paused = false;
  private playbackToken = 0;
  private pendingStop: {
    token: number;
    reason: StopReason;
  } | null = null;
  private shuffleEnabled = false;
  private shuffleHistory: number[] = [];
  private repeatMode: RepeatMode = "all";
  private playbackBaseSeconds = 0;
  private playbackStartedAt: number | null = null;
  private pausedTimestamp: number | null = null;
  private pausedDurationMs = 0;

  constructor(
    private songs: Song[],
    private readonly volumeController: VolumeController,
    private readonly visualizer: PromptVisualizer
  ) {}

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
    this.shuffleHistory = [];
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
    this.pausedTimestamp = Date.now();
    log.info(chalk.yellow("Paused.")); // highlight state
    const song = this.getCurrentSong();
    if (song) {
      renderNowPlayingCard(
        song.title,
        true,
        this.getProgressSnapshot(song.durationSeconds)
      );
    }
    this.visualizer.setPaused(true);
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
    if (this.pausedTimestamp) {
      this.pausedDurationMs += Date.now() - this.pausedTimestamp;
    }
    this.pausedTimestamp = null;
    log.info(chalk.green("Resumed."));
    const song = this.getCurrentSong();
    if (song) {
      renderNowPlayingCard(
        song.title,
        false,
        this.getProgressSnapshot(song.durationSeconds)
      );
    }
    this.visualizer.setPaused(false);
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

    this.goToNextTrack(false);
  }

  previous(): void {
    if (!this.ensureQueue()) {
      return;
    }

    this.goToPreviousTrack();
  }

  showCurrentSong(): void {
    const song = this.getCurrentSong();
    if (!song) {
      log.info("Nothing is playing right now.");
      return;
    }

    log.info(`Now playing: ${chalk.green(song.title)}`);
    renderNowPlayingCard(
      song.title,
      this.paused,
      this.getProgressSnapshot(song.durationSeconds)
    );
  }

  getPromptStatus(): string | null {
    if (!this.activeProcess && !this.paused) {
      return null;
    }
    const snapshot = this.getProgressSnapshot();
    if (!snapshot) {
      return null;
    }

    const badges = [
      formatProgressLabel(snapshot.elapsedSeconds, snapshot.durationSeconds),
    ];
    if (this.shuffleEnabled) {
      badges.push(chalk.cyan("🔀"));
    }
    if (this.repeatMode === "one") {
      badges.push(chalk.green("⟲1"));
    } else if (this.repeatMode === "all") {
      badges.push(chalk.green("⟲"));
    }
    return chalk.gray(`[${badges.join(" ")}]`);
  }

  handleVolumeCommand(args: string[]): void {
    if (!args.length) {
      log.info(`${this.volumeController.describeCurrent()}.`);
      log.info(this.volumeController.describeBackend());
      return;
    }

    const [first] = args;
    const normalized = first?.toLowerCase();

    if (normalized === "up" || normalized === "+") {
      const level = this.volumeController.adjust(VOLUME_STEP);
      this.onVolumeChanged(`Increased volume to ${level}%`);
      return;
    }

    if (normalized === "down" || normalized === "-") {
      const level = this.volumeController.adjust(-VOLUME_STEP);
      this.onVolumeChanged(`Decreased volume to ${level}%`);
      return;
    }

    if (normalized === "boost" || normalized === "max") {
      const level =
        normalized === "max"
          ? this.volumeController.setLevel(MAX_VOLUME_PERCENT).level
          : this.volumeController.boost();
      this.onVolumeChanged(`Boosted volume to ${level}%`);
      return;
    }

    if (
      normalized === "reset" ||
      normalized === "default" ||
      normalized === "normal"
    ) {
      const level = this.volumeController.reset();
      this.onVolumeChanged(`Reset volume to ${level}%`);
      return;
    }

    if (normalized === "mute" || normalized === "0") {
      const level = this.volumeController.setLevel(0).level;
      this.onVolumeChanged(`Muted playback (${level}%)`);
      return;
    }

    const parsed = Number.parseInt(first ?? "", 10);
    if (Number.isNaN(parsed)) {
      log.warn(
        "Usage: volume <0-250|up|down|boost|max|reset>. Example: 'volume 120' for a 20% boost."
      );
      return;
    }

    const { level, clamped } = this.volumeController.setLevel(parsed);
    const label = clamped
      ? `Volume set to ${level}% (clamped within supported range)`
      : `Volume set to ${level}%`;
    this.onVolumeChanged(label);
  }

  handleSeekCommand(args: string[]): void {
    if (!args.length) {
      log.warn("Usage: seek <seconds|+/-seconds|mm:ss>. Example: 'seek +15' or 'seek 1:10'.");
      return;
    }

    if (!this.volumeController.supportsSeeking()) {
      log.warn(
        "Your current audio backend does not support seeking. Try installing mplayer or VLC for advanced transport controls."
      );
      return;
    }

    const song = this.getCurrentSong();
    if (!song || (!this.activeProcess && !this.paused)) {
      log.warn("There is no active song to seek within.");
      return;
    }

    const parsed = parseSeekInput(args[0] ?? "");
    if (!parsed) {
      log.warn(
        "Usage: seek <seconds|+/-seconds|mm:ss>. Example: 'seek 90', 'seek +0:30', or 'seek -15'."
      );
      return;
    }

    const currentElapsed = this.getElapsedSeconds();
    const targetSeconds = parsed.relative
      ? currentElapsed + parsed.seconds
      : parsed.seconds;
    const duration = song.durationSeconds ?? null;
    const safeTarget =
      duration !== null ? clamp(targetSeconds, 0, duration) : Math.max(0, targetSeconds);
    this.seekTo(safeTarget, duration);
  }

  handleShuffleCommand(args: string[]): void {
    if (!this.hasSongs()) {
      log.warn("Add some tracks before toggling shuffle.");
      return;
    }

    if (!args.length || args[0]?.toLowerCase() === "toggle") {
      this.setShuffle(!this.shuffleEnabled);
      return;
    }

    const choice = args[0]?.toLowerCase();
    if (choice === "on" || choice === "enable") {
      this.setShuffle(true);
      return;
    }
    if (choice === "off" || choice === "disable") {
      this.setShuffle(false);
      return;
    }
    if (choice === "status") {
      log.info(
        `Shuffle is ${this.shuffleEnabled ? chalk.green("ON") : chalk.red("OFF")}.`
      );
      return;
    }

    log.warn("Usage: shuffle [on|off|toggle|status]");
  }

  handleRepeatCommand(args: string[]): void {
    if (!this.hasSongs()) {
      log.warn("Queue some music before changing repeat mode.");
      return;
    }

    let nextMode: RepeatMode | null = null;
    if (!args.length) {
      nextMode =
        this.repeatMode === "off"
          ? "all"
          : this.repeatMode === "all"
          ? "one"
          : "off";
    } else {
      const keyword = args[0]?.toLowerCase();
      switch (keyword) {
        case "off":
        case "none":
        case "stop":
          nextMode = "off";
          break;
        case "all":
        case "queue":
        case "playlist":
          nextMode = "all";
          break;
        case "one":
        case "track":
        case "song":
          nextMode = "one";
          break;
        default:
          nextMode = null;
      }
    }

    if (!nextMode) {
      log.warn("Usage: repeat [off|all|one].");
      return;
    }

    this.repeatMode = nextMode;
    if (nextMode === "off") {
      log.info("Repeat disabled. The queue will stop after the last track finishes.");
    } else if (nextMode === "all") {
      log.info("Repeat all enabled. The queue will loop endlessly.");
    } else {
      log.info("Repeat one enabled. The current track will loop on completion.");
    }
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

  private getElapsedSeconds(): number {
    if (this.playbackStartedAt === null) {
      return Math.max(0, this.playbackBaseSeconds);
    }

    const referenceTime =
      this.paused && this.pausedTimestamp ? this.pausedTimestamp : Date.now();
    const elapsedMs =
      referenceTime - this.playbackStartedAt - this.pausedDurationMs;
    const computed = this.playbackBaseSeconds + elapsedMs / 1000;
    return Math.max(0, computed);
  }

  private getProgressSnapshot(
    durationOverride?: number | null
  ): ProgressSnapshot | null {
    const song = this.getCurrentSong();
    if (!song) {
      return null;
    }

    const duration =
      durationOverride !== undefined
        ? durationOverride
        : song.durationSeconds ?? null;
    return {
      elapsedSeconds: this.getElapsedSeconds(),
      durationSeconds: duration ?? null,
    };
  }

  private startPlayback(startSeconds = 0): void {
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

    const startAt = Math.max(0, startSeconds);

    log.info(`${chalk.green("Now playing")} ${chalk.bold(song.title)}`);
    this.resetProgressTracking(startAt);
    renderNowPlayingCard(
      song.title,
      false,
      this.getProgressSnapshot(song.durationSeconds)
    );
    this.visualizer.start();

    const token = ++this.playbackToken;
    this.pendingStop = null;

    const playOptions = this.volumeController.buildPlayOptions(startAt);

    const startWithOptions = (
      options?: Record<string, string[]>
    ): ChildProcessWithoutNullStreams => {
      return options
        ? (audioPlayer.play(song.filepath, options, (err?: Error) => {
            this.handlePlaybackEnd(err, token);
          }) as ChildProcessWithoutNullStreams)
        : (audioPlayer.play(song.filepath, (err?: Error) => {
            this.handlePlaybackEnd(err, token);
          }) as ChildProcessWithoutNullStreams);
    };

    try {
      const child = startWithOptions(playOptions);
      this.activeProcess = child;
    } catch (error) {
      this.activeProcess = null;
      log.error(`Failed to start playback: ${(error as Error).message}`);
    }
  }

  private handlePlaybackEnd(err: Error | undefined, token: number): void {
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
    this.pausedTimestamp = null;
    this.pausedDurationMs = 0;
    this.playbackStartedAt = null;

    if (stopReason) {
      return;
    }

    if (err) {
      log.error(`Playback error: ${err.message}`);
    }

    this.goToNextTrack(true);
  }

  private onVolumeChanged(message: string): void {
    log.info(message);
    if (!this.volumeController.hasBackendSupport()) {
      log.warn(this.volumeController.describeBackend());
    }
    this.restartPlaybackForVolumeChange();
  }

  private restartPlaybackForVolumeChange(): void {
    if (!this.activeProcess) {
      return;
    }

    const resumePoint = this.getElapsedSeconds();
    const wasPaused = this.paused;
    log.info("Replaying this song with the new volume level...");
    this.startPlayback(resumePoint);
    this.reapplyPausedStateAfterRestart(wasPaused);
  }

  private resetProgressTracking(startSeconds: number): void {
    this.playbackBaseSeconds = startSeconds;
    this.playbackStartedAt = Date.now();
    this.pausedDurationMs = 0;
    this.pausedTimestamp = null;
    this.paused = false;
  }

  private clearProgressTracking(): void {
    this.playbackBaseSeconds = 0;
    this.playbackStartedAt = null;
    this.pausedTimestamp = null;
    this.pausedDurationMs = 0;
  }

  private reapplyPausedStateAfterRestart(wasPaused: boolean): void {
    if (!wasPaused || !this.activeProcess) {
      return;
    }

    const success = this.activeProcess.kill("SIGSTOP");
    if (!success) {
      log.warn("Unable to keep playback paused after restarting.");
      return;
    }

    this.paused = true;
    this.pausedTimestamp = Date.now();
    const song = this.getCurrentSong();
    if (song) {
      renderNowPlayingCard(
        song.title,
        true,
        this.getProgressSnapshot(song.durationSeconds)
      );
    }
    this.visualizer.setPaused(true);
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
    this.pausedTimestamp = null;
    this.pausedDurationMs = 0;
    this.clearProgressTracking();
    if (reason === "manual") {
      this.visualizer.stop();
    }
  }

  private goToNextTrack(autoAdvance: boolean): void {
    if (!this.hasSongs()) {
      return;
    }

    if (autoAdvance && this.repeatMode === "one") {
      this.startPlayback(0);
      return;
    }

    if (this.shuffleEnabled) {
      const previousIndex = this.currentIndex;
      const nextIndex = this.pickRandomIndex(previousIndex);
      if (previousIndex !== null) {
        this.pushShuffleHistory(previousIndex);
      }
      this.currentIndex = nextIndex;
      this.startPlayback(0);
      return;
    }

    if (this.currentIndex === null) {
      this.currentIndex = 0;
    } else if (
      autoAdvance &&
      this.repeatMode === "off" &&
      this.currentIndex >= this.songs.length - 1
    ) {
      this.currentIndex = null;
      this.clearProgressTracking();
      log.info("Reached the end of the queue.");
      this.visualizer.stop();
      return;
    } else {
      this.currentIndex =
        this.currentIndex >= this.songs.length - 1
          ? 0
          : this.currentIndex + 1;
    }

    this.startPlayback(0);
  }

  private goToPreviousTrack(): void {
    if (!this.hasSongs()) {
      return;
    }

    if (this.shuffleEnabled && this.shuffleHistory.length) {
      const previousIndex = this.shuffleHistory.pop();
      if (typeof previousIndex === "number") {
        this.currentIndex = previousIndex;
        this.startPlayback(0);
        return;
      }
    }

    if (this.currentIndex === null) {
      this.currentIndex = 0;
    } else {
      this.currentIndex =
        (this.currentIndex - 1 + this.songs.length) % this.songs.length;
    }

    this.startPlayback(0);
  }

  private pushShuffleHistory(index: number): void {
    this.shuffleHistory.push(index);
    const maxEntries = Math.max(10, this.songs.length * 2);
    if (this.shuffleHistory.length > maxEntries) {
      this.shuffleHistory.shift();
    }
  }

  private pickRandomIndex(exclude: number | null): number {
    if (!this.songs.length) {
      return 0;
    }
    if (this.songs.length === 1) {
      return 0;
    }

    const excludeIndex = typeof exclude === "number" ? exclude : -1;
    let next = Math.floor(Math.random() * this.songs.length);
    if (next === excludeIndex) {
      next = (next + 1) % this.songs.length;
    }
    return next;
  }

  private setShuffle(enabled: boolean): void {
    if (this.shuffleEnabled === enabled) {
      log.info(
        `Shuffle is already ${enabled ? chalk.green("enabled") : chalk.red("disabled")}.`
      );
      return;
    }

    this.shuffleEnabled = enabled;
    this.shuffleHistory = [];
    log.info(
      enabled
        ? "Shuffle enabled — upcoming tracks will be randomized."
        : "Shuffle disabled — back to queue order."
    );
  }

  private seekTo(targetSeconds: number, durationSeconds: number | null): void {
    const wasPaused = this.paused;
    this.startPlayback(targetSeconds);
    this.reapplyPausedStateAfterRestart(wasPaused);

    log.info(
      `Jumped to ${formatProgressLabel(targetSeconds, durationSeconds)}.`
    );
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
        durationSeconds: null,
      });
    }
  }

  await walk(baseDir);
  await Promise.all(
    discovered.map(async (song) => {
      song.durationSeconds = await extractDurationSeconds(song.filepath);
    })
  );
  return discovered.sort((a, b) => a.title.localeCompare(b.title));
}

async function extractDurationSeconds(filepath: string): Promise<number | null> {
  try {
    const metadata = await parseFile(filepath, { duration: true });
    const duration = metadata.format.duration;
    if (!duration || Number.isNaN(duration)) {
      return null;
    }
    return duration;
  } catch {
    return null;
  }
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
    {
      cmd: "volume [n|up|down|boost]",
      desc: "Adjust Zara's gain without touching system volume",
    },
    { cmd: "seek <mm:ss|±s>", desc: "Jump within the active track" },
    { cmd: "shuffle [on|off]", desc: "Toggle random playback order" },
    { cmd: "repeat [off|all|one]", desc: "Choose how the queue loops" },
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

function renderNowPlayingCard(
  title: string,
  paused: boolean,
  progress?: ProgressSnapshot | null
): void {
  const statusPlain = paused ? "Paused" : "Now Playing";
  const statusColored = paused
    ? chalk.yellow(statusPlain)
    : chalk.green(statusPlain);
  const displayTitle = truncateText(title, CARD_WIDTH);
  const horizontal = "─".repeat(CARD_WIDTH + 2);
  const statusPadding = Math.max(0, CARD_WIDTH - statusPlain.length);
  const titlePadding = Math.max(0, CARD_WIDTH - displayTitle.length);
  const progressLabel = progress
    ? formatProgressLabel(progress.elapsedSeconds, progress.durationSeconds)
    : null;
  const progressDisplay = progressLabel
    ? truncateText(progressLabel, CARD_WIDTH)
    : null;
  const progressPadding = progressDisplay
    ? Math.max(0, CARD_WIDTH - progressDisplay.length)
    : 0;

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
  if (progressDisplay) {
    console.log(
      `${chalk.gray("│ ")}${chalk.cyan(progressDisplay)}${" ".repeat(
        progressPadding
      )}${chalk.gray(" │")}`
    );
  }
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

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function formatTimecode(seconds: number | null): string {
  if (seconds === null || Number.isNaN(seconds)) {
    return "--:--";
  }

  const safeSeconds = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safeSeconds / 3600);
  const mins = Math.floor((safeSeconds % 3600) / 60);
  const secs = safeSeconds % 60;
  const base = `${mins.toString().padStart(2, "0")}:${secs
    .toString()
    .padStart(2, "0")}`;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, "0")}:${secs
      .toString()
      .padStart(2, "0")}`;
  }
  return base;
}

function formatProgressLabel(
  elapsed: number | null,
  duration: number | null
): string {
  const elapsedLabel = formatTimecode(elapsed);
  const durationLabel =
    duration === null || duration === undefined
      ? "--:--"
      : formatTimecode(duration);
  return `${elapsedLabel} / ${durationLabel}`;
}

function parseSeekInput(raw: string): SeekParseResult | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  let relative = false;
  let working = trimmed;
  if (trimmed.startsWith("+") || trimmed.startsWith("-")) {
    relative = true;
    working = trimmed.slice(1);
  }

  if (!working) {
    return null;
  }

  const parts = working.split(":");
  let seconds = 0;
  for (const [index, part] of parts.entries()) {
    if (!part.length) {
      return null;
    }

    const value =
      index === parts.length - 1
        ? Number.parseFloat(part)
        : Number.parseInt(part, 10);
    if (Number.isNaN(value)) {
      return null;
    }
    seconds = seconds * 60 + value;
  }

  if (trimmed.startsWith("-")) {
    seconds *= -1;
  }

  return { seconds, relative };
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
  const backendCandidate = (audioPlayer as { player?: unknown }).player;
  const backendName =
    typeof backendCandidate === "string" ? backendCandidate : null;
  const adapter: PlayerBackendAdapter | null = backendName
    ? PLAYER_BACKEND_ADAPTERS[
        backendName as keyof typeof PLAYER_BACKEND_ADAPTERS
      ] ?? null
    : null;
  const volumeController = new VolumeController(backendName, adapter);
  const visualizer = new PromptVisualizer(promptLabel);
  const player = new TerminalMusicPlayer(songs, volumeController, visualizer);
  visualizer.setStatusProvider(() => player.getPromptStatus());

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
  visualizer.attachReadline(rl);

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
      case "volume":
        player.handleVolumeCommand(rest);
        break;
      case "seek":
        player.handleSeekCommand(rest);
        break;
      case "shuffle":
        player.handleShuffleCommand(rest);
        break;
      case "repeat":
        player.handleRepeatCommand(rest);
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
