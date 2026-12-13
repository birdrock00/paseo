import { createServer, type Server } from "node:net";
import { once } from "node:events";
import type { Socket } from "node:net";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";

import { WyomingSTT, type WyomingSttConfig } from "./stt.js";

/**
 * A minimal server that speaks the same framing a Wyoming speech server uses: one JSON header
 * line, then `data_length` bytes of JSON data, then `payload_length` bytes of raw payload.
 */
interface FakeServer {
  port: number;
  events: Array<{ type: string; data: Record<string, unknown>; payload: Buffer | null }>;
  respondTranscript: (text: string) => void;
  close: () => Promise<void>;
}

async function startFakeServer(): Promise<FakeServer> {
  const events: FakeServer["events"] = [];
  let sockets: Socket[] = [];
  let decoder: FrameEncoder | null = null;

  const server: Server = createServer((socket) => {
    sockets.push(socket);
    const encoder = new FrameEncoder((event) => events.push(event));
    decoder = encoder;
    socket.on("data", (chunk: Buffer) => encoder.append(chunk));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");

  return {
    port: address.port,
    events,
    respondTranscript(text: string) {
      const socket = sockets[sockets.length - 1];
      if (!socket || !decoder) return;
      socket.write(decoder.encode({ type: "transcript", data: { text, language: "en" } }));
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets = [];
      server.close();
      await once(server, "close");
    },
  };
}

class FrameEncoder {
  private buffer: Buffer = Buffer.alloc(0);
  private stage: "line" | "data" | "payload" = "line";
  private dataNeed = 0;
  private payloadNeed = 0;
  private type = "";
  private data: Record<string, unknown> = {};

  constructor(
    private readonly onEvent: (event: {
      type: string;
      data: Record<string, unknown>;
      payload: Buffer | null;
    }) => void,
  ) {}

  public encode(event: { type: string; data?: Record<string, unknown>; payload?: Buffer }): Buffer {
    const dataBytes = event.data ? Buffer.from(JSON.stringify(event.data), "utf8") : null;
    const header: Record<string, unknown> = { type: event.type };
    if (dataBytes) header.data_length = dataBytes.length;
    if (event.payload) header.payload_length = event.payload.length;
    return Buffer.concat([
      Buffer.from(`${JSON.stringify(header)}\n`, "utf8"),
      dataBytes ?? Buffer.alloc(0),
      event.payload ?? Buffer.alloc(0),
    ]);
  }

  public append(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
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
          if (typeof parsed === "object" && parsed !== null)
            this.data = parsed as Record<string, unknown>;
        } catch {
          this.data = {};
        }
        this.dataNeed = 0;
        this.stage = this.payloadNeed > 0 ? "payload" : "line";
        if (this.stage === "line") this.emit(null);
        continue;
      }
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

const openSessions: Array<{ close: () => void }> = [];

function createProvider(uri: string) {
  const config: WyomingSttConfig = { uri };
  const provider = new WyomingSTT(config, pino({ level: "silent" }));
  return provider;
}

afterEach(() => {
  for (const session of openSessions) session.close();
  openSessions.length = 0;
});

describe("WyomingSTT", () => {
  test("announces itself with the wyoming provider id and 16 kHz PCM", () => {
    const provider = createProvider("tcp://127.0.0.1:1");
    expect(provider.id).toBe("wyoming");
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    expect(session.requiredSampleRate).toBe(16000);
  });

  test("streams audio-start, audio-chunk and audio-stop, then returns the transcript", async () => {
    const server = await startFakeServer();
    const provider = createProvider(`tcp://127.0.0.1:${server.port}`);
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    openSessions.push(session);

    const transcript = new Promise<string>((resolve) => {
      session.on("transcript", (event) => resolve((event as { transcript: string }).transcript));
    });

    await session.connect();
    // The server answers audio-stop with the final transcript.
    setTimeout(() => server.respondTranscript("turn the porch light on"), 20);

    session.appendPcm16(Buffer.alloc(3200, 7));
    session.commit();

    await expect(transcript).resolves.toBe("turn the porch light on");

    const types = server.events.map((event) => event.type);
    expect(types).toEqual(["transcribe", "audio-start", "audio-chunk", "audio-stop"]);

    const chunk = server.events.find((event) => event.type === "audio-chunk");
    expect(chunk?.data).toMatchObject({ rate: 16000, width: 2, channels: 1 });
    expect(chunk?.payload?.length).toBe(3200);

    await server.close();
  });

  test("fails loudly when no server address is configured", async () => {
    const provider = createProvider("");
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    openSessions.push(session);
    await expect(session.connect()).rejects.toThrow(/not configured/i);
  });

  test("reports a connection failure instead of hanging", async () => {
    const provider = createProvider("tcp://127.0.0.1:1");
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    openSessions.push(session);
    await expect(session.connect()).rejects.toThrow();
  });
});
