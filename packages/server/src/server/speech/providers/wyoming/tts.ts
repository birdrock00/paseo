import { Readable } from "node:stream";
import type pino from "pino";

import type { SpeechStreamResult, TextToSpeechProvider } from "../../speech-provider.js";
import {
  CONNECT_TIMEOUT_MS,
  FrameDecoder,
  connectSocket,
  encodeEvent,
  parseUri,
  type WyEvent,
} from "./wire.js";

/**
 * Text-to-speech against a Wyoming speech server (the protocol Home Assistant's Assist
 * pipeline speaks) — e.g. the cluster's Piper backend. One connection per utterance: send
 * `synthesize`, collect `audio-start` / `audio-chunk` frames until `audio-stop`, and hand the
 * assembled PCM back as a stream in the `pcm;rate=<rate>` format the rest of the pipeline
 * already understands.
 */
const SYNTHESIZE_TYPE = "synthesize";
const AUDIO_START_TYPE = "audio-start";
const AUDIO_CHUNK_TYPE = "audio-chunk";
const AUDIO_STOP_TYPE = "audio-stop";
const ERROR_TYPE = "error";
const SYNTHESIZE_TIMEOUT_MS = 60_000;

export interface WyomingTtsConfig {
  /** `tcp://host:port` of the Wyoming TTS server. Required; no default address. */
  uri: string;
  /** Voice name to request (e.g. a Piper voice). Omit to let the server use its default. */
  voice?: string;
}

export class WyomingTTS implements TextToSpeechProvider {
  public readonly id = "wyoming" as const;

  private readonly config: WyomingTtsConfig;
  private readonly logger: pino.Logger;

  constructor(ttsConfig: WyomingTtsConfig, parentLogger: pino.Logger) {
    this.config = ttsConfig;
    this.logger = parentLogger.child({ module: "agent", provider: "wyoming", component: "tts" });
    this.logger.info({ uri: ttsConfig.uri, voice: ttsConfig.voice }, "TTS (Wyoming) initialized");
  }

  public async synthesizeSpeech(text: string): Promise<SpeechStreamResult> {
    if (!text || text.trim().length === 0) {
      throw new Error("Cannot synthesize empty text");
    }
    const target = parseUri(this.config.uri);
    if (!target) {
      throw new Error(
        "Text-to-speech address is not configured. Set it in Settings > Voice before using voice mode.",
      );
    }

    const startTime = Date.now();
    let socket;
    try {
      socket = await connectSocket(target, CONNECT_TIMEOUT_MS);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`TTS synthesis failed: ${message}`, { cause: error });
    }

    try {
      const { chunks, rate } = await new Promise<{ chunks: Buffer[]; rate: number }>(
        (resolve, reject) => {
          const collected: Buffer[] = [];
          let audioRate: number | null = null;
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error("Timed out waiting for the text-to-speech server"));
          }, SYNTHESIZE_TIMEOUT_MS);

          const fail = (error: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          };

          const decoder = new FrameDecoder((event: WyEvent) => {
            if (settled) return;
            if (event.type === AUDIO_START_TYPE) {
              const parsed = Number(event.data.rate);
              if (Number.isFinite(parsed) && parsed > 0) audioRate = parsed;
              return;
            }
            if (event.type === AUDIO_CHUNK_TYPE) {
              if (event.payload) collected.push(event.payload);
              return;
            }
            if (event.type === AUDIO_STOP_TYPE) {
              if (audioRate === null) {
                fail(new Error("Text-to-speech server sent audio without an audio-start event"));
                return;
              }
              settled = true;
              clearTimeout(timer);
              resolve({ chunks: collected, rate: audioRate });
              return;
            }
            if (event.type === ERROR_TYPE) {
              const detail =
                (typeof event.data.text === "string" && event.data.text) ||
                (event.payload ? event.payload.toString("utf8") : "") ||
                "text-to-speech server reported an error";
              fail(new Error(detail));
            }
          });
          socket.on("data", (chunk: Buffer) => decoder.append(chunk));
          socket.once("error", fail);
          socket.once("close", () => {
            if (!settled) fail(new Error("Text-to-speech connection closed unexpectedly"));
          });

          socket.write(
            encodeEvent({
              type: SYNTHESIZE_TYPE,
              data: { text, ...(this.config.voice ? { voice: this.config.voice } : {}) },
            }),
          );
        },
      );

      this.logger.debug(
        { duration: Date.now() - startTime, rate, bytes: chunks.reduce((n, c) => n + c.length, 0) },
        "Speech synthesis stream ready",
      );
      return { stream: Readable.from(chunks), format: `pcm;rate=${rate}` };
    } catch (error) {
      this.logger.error({ err: error }, "Speech synthesis error");
      if (error instanceof Error && error.message.startsWith("TTS synthesis failed")) throw error;
      throw new Error(
        `TTS synthesis failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      socket.destroy();
    }
  }
}
