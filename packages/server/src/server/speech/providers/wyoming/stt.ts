import { EventEmitter } from "node:events";
import { connect as netConnect, type Socket } from "node:net";
import type pino from "pino";
import { v4 } from "uuid";

import type { SpeechToTextProvider, StreamingTranscriptionSession } from "../../speech-provider.js";
/**
 * Speech-to-text against a Wyoming speech server (the protocol Home Assistant's Assist
 * pipeline speaks), using the wire format's newline-delimited JSON framing so no protobuf
 * dependency is needed.
 *
 * Wire shape, per event: one JSON line describing the event, followed immediately (no newline)
 * by `data_length` bytes of JSON data and then `payload_length` bytes of raw payload. Audio
 * travels as the raw payload, not base64.
 */
const PROTOCOL_VERSION = "1.0.0";
const SAMPLE_RATE = 16000;
const SAMPLE_WIDTH = 2; // bytes per sample: PCM16LE
const CHANNELS = 1;
const CONNECT_TIMEOUT_MS = 10_000;
const TRANSCRIBE_TYPE = "transcribe";
const AUDIO_START_TYPE = "audio-start";
const AUDIO_CHUNK_TYPE = "audio-chunk";
const AUDIO_STOP_TYPE = "audio-stop";
const TRANSCRIPT_TYPE = "transcript";
const ERROR_TYPE = "error";

interface WyEvent {
  type: string;
  data: Record<string, unknown>;
  payload: Buffer | null;
}

/**
 * Incremental frame decoder. A frame is a JSON line, then optional data bytes, then optional
 * payload bytes, so decoding is a small state machine rather than a line split.
 */
type FrameStage = "line" | "data" | "payload";

class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private stage: FrameStage = "line";
  private dataNeed = 0;
  private payloadNeed = 0;
  private type = "";
  private data: Record<string, unknown> = {};

  constructor(private readonly onEvent: (event: WyEvent) => void) {}

  public append(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  private drain(): void {
    for (;;) {
      if (this.stage === "line") {
        const newline = this.buffer.indexOf(0x0a);
        if (newline === -1) return;
        const line = this.buffer.subarray(0, newline);
        this.buffer = this.buffer.subarray(newline + 1);
        let header: { type?: unknown; data_length?: unknown; payload_length?: unknown };
        try {
          header = JSON.parse(line.toString("utf8"));
        } catch {
          // Not a JSON header: drop the line and keep decoding what follows.
          continue;
        }
        if (typeof header.type !== "string") continue;
        this.type = header.type;
        this.data = {};
        this.dataNeed = typeof header.data_length === "number" ? header.data_length : 0;
        this.payloadNeed = typeof header.payload_length === "number" ? header.payload_length : 0;
        if (this.dataNeed > 0) this.stage = "data";
        else if (this.payloadNeed > 0) this.stage = "payload";
        else this.stage = "line";
        if (this.stage === "line") this.emit(null);
        continue;
      }

      if (this.stage === "data") {
        if (this.buffer.length < this.dataNeed) return;
        const raw = this.buffer.subarray(0, this.dataNeed);
        this.buffer = this.buffer.subarray(this.dataNeed);
        try {
          const parsed: unknown = JSON.parse(raw.toString("utf8"));
          if (typeof parsed === "object" && parsed !== null) {
            this.data = parsed as Record<string, unknown>;
          }
        } catch {
          this.data = {};
        }
        this.dataNeed = 0;
        this.stage = this.payloadNeed > 0 ? "payload" : "line";
        if (this.stage === "line") this.emit(null);
        continue;
      }

      // payload
      if (this.buffer.length < this.payloadNeed) return;
      const raw = Buffer.from(this.buffer.subarray(0, this.payloadNeed));
      this.buffer = this.buffer.subarray(this.payloadNeed);
      this.payloadNeed = 0;
      this.stage = "line";
      this.emit(raw);
    }
  }

  private emit(payload: Buffer | null): void {
    const type = this.type;
    const data = this.data;
    this.type = "";
    this.data = {};
    this.onEvent({ type, data, payload });
  }
}

function parseUri(uri: string): { host: string; port: number } | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `tcp://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "tcp:" && url.protocol !== "wyoming:") return null;
  const port = Number(url.port || (url.protocol === "wyoming:" ? "10300" : ""));
  if (!url.hostname || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host: url.hostname, port };
}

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
      const dataBytes = event.data ? Buffer.from(JSON.stringify(event.data), "utf8") : null;
      const payload = event.payload ?? null;
      const header: Record<string, unknown> = { type: event.type, version: PROTOCOL_VERSION };
      if (dataBytes) header.data_length = dataBytes.length;
      if (payload) header.payload_length = payload.length;
      try {
        socket.write(Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`, "utf8")]));
        if (dataBytes) socket.write(dataBytes);
        if (payload) socket.write(payload);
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
        await new Promise<void>((resolve, rejectConnect) => {
          const pending = netConnect({ host: target.host, port: target.port }, () => {
            socket = pending;
            socket!.setNoDelay(true);
            decoder = new FrameDecoder(handleEvent);
            connected = true;
            write({ type: TRANSCRIBE_TYPE, ...(language ? { data: { language } } : {}) });
            write({
              type: AUDIO_START_TYPE,
              data: { rate: SAMPLE_RATE, width: SAMPLE_WIDTH, channels: CHANNELS },
            });
            resolve();
          });
          pending.setTimeout(CONNECT_TIMEOUT_MS, () => {
            pending.destroy(new Error(`Timed out connecting to the speech-to-text server`));
          });
          pending.on("error", rejectConnect);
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
