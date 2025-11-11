declare module 'play-sound' {
  import type { ChildProcessWithoutNullStreams } from 'node:child_process';

  type PlayerOptions = Record<string, unknown>;
  type PlayOptions = Record<string, unknown>;
  type PlayCallback = (error?: Error) => void;

  interface PlayerInstance {
    play(file: string, callback?: PlayCallback): ChildProcessWithoutNullStreams;
    play(file: string, options: PlayOptions, callback?: PlayCallback): ChildProcessWithoutNullStreams;
  }

  export default function playerFactory(options?: PlayerOptions): PlayerInstance;
}
