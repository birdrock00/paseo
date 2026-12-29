import { createServer, type Server } from "node:net";
import { once } from "node:events";
import type { Socket } from "node:net";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";

import { WyomingTTS, type WyomingTtsConfig } from "./tts.js";

/**
 * Fake Wyoming TTS server: records incoming events and, on `synthesize`, replies with the
 * audio-start / audio-chunk / audio-stop sequence a Piper backend sends.
 */
interface FakeTtsServer {
  port: number;
  events: Array<{ type: string; data: Record<string, unknown>; payload: Buffer | null }>;
  close: () => Promise<void>;
}

async function startFakeTtsServer(): Promise<FakeTtsServer> {
  const events: FakeTtsServer["events"] = [];
  const sockets: Socket[] = [];

  const server: Server = createServer((socket) => {
    sockets.push(socket);
    const encoder = new FrameEncoder((event) => {
      events.push(event);
      if (event.type === "synthesize") {
        socket.write(
          encoder.encode({ type: "audio-start", data: { rate: 22050, width: 2, channels: 1 } }),
        );
        socket.write(
          encoder.encode({
            type: "audio-chunk",
            data: { rate: 22050, width: 2, channels: 1 },
            payload: Buffer.alloc(4410, 9),
          }),
        );
        socket.write(encoder.encode({ type: "audio-stop", data: {} }));
      }
    });
    socket.on("data", (chunk: Buffer) => encoder.append(chunk));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");

  return {
    port: address.port,
    events,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.length = 0;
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

function createProvider(uri: string, extra: Partial<WyomingTtsConfig> = {}) {
  const config: WyomingTtsConfig = { uri, ...extra };
  return new WyomingTTS(config, pino({ level: "silent" }));
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

const servers: FakeTtsServer[] = [];

afterEach(async () => {
  for (const server of servers) await server.close();
  servers.length = 0;
});

describe("WyomingTTS", () => {
  test("announces itself with the wyoming provider id", () => {
    expect(createProvider("tcp://127.0.0.1:1").id).toBe("wyoming");
  });

  test("sends synthesize and returns the assembled PCM at the server rate", async () => {
    const server = await startFakeTtsServer();
    servers.push(server);
    const provider = createProvider(`tcp://127.0.0.1:${server.port}`);

    const result = await provider.synthesizeSpeech("turn the porch light on");
    const audio = await collect(result.stream);

    expect(result.format).toBe("pcm;rate=22050");
    expect(audio.length).toBe(4410);
    expect(server.events).toHaveLength(1);
    expect(server.events[0]?.type).toBe("synthesize");
    expect(server.events[0]?.data).toMatchObject({ text: "turn the porch light on" });
  });

  test("forwards a configured voice name", async () => {
    const server = await startFakeTtsServer();
    servers.push(server);
    const provider = createProvider(`tcp://127.0.0.1:${server.port}`, {
      voice: "zh_CN-huayan-medium",
    });

    await provider.synthesizeSpeech("hello");
    expect(server.events[0]?.data).toMatchObject({ voice: "zh_CN-huayan-medium" });
  });

  test("fails loudly when no server address is configured", async () => {
    await expect(createProvider("").synthesizeSpeech("hello")).rejects.toThrow(/not configured/i);
  });

  test("fails instead of hanging when the server is unreachable", async () => {
    await expect(
      createProvider("tcp://127.0.0.1:1").synthesizeSpeech("hello"),
    ).rejects.toThrow(/TTS synthesis failed/i);
  });

  test("rejects empty text", async () => {
    await expect(
      createProvider("tcp://127.0.0.1:1").synthesizeSpeech("   "),
    ).rejects.toThrow(/empty/i);
  });
});
