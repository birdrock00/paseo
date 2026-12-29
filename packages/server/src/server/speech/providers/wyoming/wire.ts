import { connect as netConnect, type Socket } from "node:net";

/**
 * Shared Wyoming wire framing for the speech providers.
 *
 * Wire shape, per event: one JSON line describing the event, followed immediately (no newline)
 * by `data_length` bytes of JSON data and then `payload_length` bytes of raw payload. Audio
 * travels as the raw payload, not base64.
 */
export const PROTOCOL_VERSION = "1.0.0";
export const CONNECT_TIMEOUT_MS = 10_000;

export interface WyEvent {
  type: string;
  data: Record<string, unknown>;
  payload: Buffer | null;
}

/**
 * Incremental frame decoder. A frame is a JSON line, then optional data bytes, then optional
 * payload bytes, so decoding is a small state machine rather than a line split.
 */
type FrameStage = "line" | "data" | "payload";

export class FrameDecoder {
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

/** Serialize one Wyoming event to the bytes a server expects. */
export function encodeEvent(event: {
  type: string;
  data?: Record<string, unknown>;
  payload?: Buffer;
}): Buffer {
  const dataBytes = event.data ? Buffer.from(JSON.stringify(event.data), "utf8") : null;
  const payload = event.payload ?? null;
  const header: Record<string, unknown> = { type: event.type, version: PROTOCOL_VERSION };
  if (dataBytes) header.data_length = dataBytes.length;
  if (payload) header.payload_length = payload.length;
  const parts: Buffer[] = [Buffer.from(`${JSON.stringify(header)}\n`, "utf8")];
  if (dataBytes) parts.push(dataBytes);
  if (payload) parts.push(payload);
  return Buffer.concat(parts);
}

export function parseUri(uri: string): { host: string; port: number } | null {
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

export function connectSocket(
  target: { host: string; port: number },
  timeoutMs: number,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = netConnect({ host: target.host, port: target.port }, () => {
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy(new Error(`Timed out connecting to the speech server`));
    });
    socket.once("error", reject);
  });
}
