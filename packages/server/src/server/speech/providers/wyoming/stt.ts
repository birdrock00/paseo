import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import type pino from "pino";
import { v4 } from "uuid";

import type { SpeechToTextProvider, StreamingTranscriptionSession } from "../../speech-provider.js";
import {
  CONNECT_TIMEOUT_MS,
  FrameDecoder,
  connectSocket,
  encodeEvent,
  parseUri,
  type WyEvent,
} from "./wire.js";
/**
 * Speech-to-text against a Wyoming speech server (the protocol Home Assistant's Assist
 * pipeline speaks), using the wire format's newline-delimited JSON framing so no protobuf
 * dependency is needed.
 */
const SAMPLE_RATE = 16000;
const SAMPLE_WIDTH = 2; // bytes per sample: PCM16LE
const CHANNELS = 1;
const TRANSCRIBE_TYPE = "transcribe";
const AUDIO_START_TYPE = "audio-start";
const AUDIO_CHUNK_TYPE = "audio-chunk";
const AUDIO_STOP_TYPE = "audio-stop";
const TRANSCRIPT_TYPE = "transcript";
const ERROR_TYPE = "error";

export interface WyomingSttConfig {
  /** `tcp://host:port` of the Wyoming speech server. Required; no default address. */
  uri: string;
  /** Language hint. Omit to let the server detect it. */
  language?: string;
}

export class WyomingSTT implements SpeechToTextProvider {
  public readonly id = "wyoming" as const;

  private readonly config: WyomingSttConfig;
  private readonly logger: pino.Logger;

  constructor(sttConfig: WyomingSttConfig, parentLogger: pino.Logger) {
    this.config = sttConfig;
    this.logger = parentLogger.child({ module: "agent", provider: "wyoming", component: "stt" });
    this.logger.info({ uri: sttConfig.uri }, "STT (Wyoming) initialized");
  }

  public createSession(params: {
    logger: pino.Logger;
    language?: string;
  }): StreamingTranscriptionSession {
    const emitter = new EventEmitter();
    const logger = params.logger.child({ provider: "wyoming", component: "stt-session" });
    const target = parseUri(this.config.uri);
    const language = params.language ?? this.config.language;

    let socket: Socket | null = null;
    let decoder: FrameDecoder | null = null;
    let connected = false;
    let closed = false;
    let segmentId = v4();
    let previousSegmentId: string | null = null;
    let bytesSent = 0;
    // Resolves with the transcript text of the utterance whose audio-stop is in flight.
    let awaitingFinal: ((text: string, detected?: string) => void) | null = null;
    let pendingError: ((error: Error) => void) | null = null;

    const write = (event: {
      type: string;
      data?: Record<string, unknown>;
      payload?: Buffer;
    }): boolean => {
      if (!socket || !connected) return false;
      try {
        socket.write(encodeEvent(event));
        return true;
      } catch (error) {
        emitter.emit("error", error);
        return false;
      }
    };

    const handleEvent = (event: WyEvent): void => {
      if (event.type === TRANSCRIPT_TYPE) {
        const text = typeof event.data.text === "string" ? event.data.text : "";
        const detected = typeof event.data.language === "string" ? event.data.language : undefined;
        logger.debug({ text, language: detected }, "Wyoming transcript received");
        const resolve = awaitingFinal;
        awaitingFinal = null;
        if (resolve) resolve(text, detected);
        else
          emitter.emit("transcript", {
            segmentId,
            transcript: text,
            isFinal: true,
            language: detected,
          });
        return;
      }
      if (event.type === ERROR_TYPE) {
        const detail =
          (typeof event.data.text === "string" && event.data.text) ||
          (event.payload ? event.payload.toString("utf8") : "") ||
          "speech-to-text server reported an error";
        const error = new Error(detail);
        const reject = pendingError;
        pendingError = null;
        if (reject) reject(error);
        else emitter.emit("error", error);
      }
    };

    return {
      requiredSampleRate: SAMPLE_RATE,

      async connect() {
        if (connected || closed) return;
        if (!target) {
          throw new Error(
            "Speech-to-text address is not configured. Set it in Settings > Voice before using dictation.",
          );
        }
        const pending = await connectSocket(target, CONNECT_TIMEOUT_MS).catch((error) => {
          throw new Error(
            error instanceof Error && error.message.startsWith("Timed out")
              ? `Timed out connecting to the speech-to-text server`
              : `Failed to connect to the speech-to-text server: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
        socket = pending;
        decoder = new FrameDecoder(handleEvent);
        pending.on("close", () => {
          connected = false;
          const error = new Error("Speech-to-text connection closed unexpectedly");
          const rejectPending = pendingError;
          pendingError = null;
          awaitingFinal = null;
          if (rejectPending) rejectPending(error);
          else if (!closed) emitter.emit("error", error);
        });
        pending.on("data", (chunk: Buffer) => decoder?.append(chunk));
        connected = true;
        write({ type: TRANSCRIBE_TYPE, ...(language ? { data: { language } } : {}) });
        write({
          type: AUDIO_START_TYPE,
          data: { rate: SAMPLE_RATE, width: SAMPLE_WIDTH, channels: CHANNELS },
        });
      },

      appendPcm16(pcm16le: Buffer) {
        if (!connected) {
          emitter.emit("error", new Error("STT session not connected"));
          return;
        }
        const timestamp = Math.round((bytesSent / (SAMPLE_WIDTH * CHANNELS) / SAMPLE_RATE) * 1000);
        bytesSent += pcm16le.length;
        write({
          type: AUDIO_CHUNK_TYPE,
          data: { rate: SAMPLE_RATE, width: SAMPLE_WIDTH, channels: CHANNELS, timestamp },
          payload: pcm16le,
        });
      },

      commit() {
        if (!connected) {
          emitter.emit("error", new Error("STT session not connected"));
          return;
        }
        const committedId = segmentId;
        const prev = previousSegmentId;
        emitter.emit("committed", { segmentId: committedId, previousSegmentId: prev });

        if (bytesSent === 0) {
          emitter.emit("transcript", {
            segmentId: committedId,
            transcript: "",
            isFinal: true,
            language,
            isLowConfidence: true,
          });
          previousSegmentId = committedId;
          segmentId = v4();
          return;
        }

        write({ type: AUDIO_STOP_TYPE });

        void (async () => {
          try {
            const { text, detected } = await new Promise<{ text: string; detected?: string }>(
              (resolve, reject) => {
                const timer = setTimeout(() => {
                  awaitingFinal = null;
                  pendingError = null;
                  reject(new Error("Timed out waiting for the speech-to-text transcript"));
                }, CONNECT_TIMEOUT_MS);
                awaitingFinal = (resolvedText, detectedLanguage) => {
                  clearTimeout(timer);
                  resolve({ text: resolvedText, detected: detectedLanguage });
                };
                pendingError = (error) => {
                  clearTimeout(timer);
                  awaitingFinal = null;
                  reject(error);
                };
              },
            );
            emitter.emit("transcript", {
              segmentId: committedId,
              transcript: text,
              isFinal: true,
              language: detected ?? language,
            });
          } catch (error) {
            emitter.emit("error", error);
          } finally {
            awaitingFinal = null;
            pendingError = null;
            previousSegmentId = committedId;
            segmentId = v4();
            bytesSent = 0;
            // The server resets its buffer on the next audio-start, so reopen the utterance.
            write({
              type: AUDIO_START_TYPE,
              data: { rate: SAMPLE_RATE, width: SAMPLE_WIDTH, channels: CHANNELS },
            });
          }
        })();
      },

      clear() {
        bytesSent = 0;
        segmentId = v4();
      },

      close() {
        closed = true;
        connected = false;
        awaitingFinal = null;
        pendingError = null;
        bytesSent = 0;
        socket?.destroy();
        socket = null;
        decoder = null;
      },

      on(event: string, handler: (...args: never[]) => void) {
        emitter.on(event, handler as (...args: unknown[]) => void);
        return undefined;
      },
    };
  }
}
