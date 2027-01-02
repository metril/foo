// A proxy in front of `foo web` that notes what it saw of each connection, so
// that a page that never loads can be told from a request never answered. Bytes
// pass as they come; only the two first lines are read, and of the request only
// its method and path.
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

const firstLine = (bytes: Buffer) => bytes.toString("latin1", 0, Math.max(0, bytes.indexOf("\r\n")));

export class Recorder {
  private readonly seen: { at: number; request?: string; answer?: string; ended?: string }[] = [];
  private readonly held = new Set<Socket>();
  private readonly began = Date.now();
  /** Where `foo web` is now. */
  private to = 0;
  private port = 0;
  private readonly server = createServer((client) => {
    const note: (typeof this.seen)[number] = { at: this.since() };
    this.seen.push(note);
    const upstream = connect(this.to, "127.0.0.1");
    for (const socket of [client, upstream]) {
      this.held.add(socket);
      socket.on("close", () => this.held.delete(socket));
    }
    client.once("data", (bytes: Buffer) => {
      const [method, path] = firstLine(bytes).split(" ");
      // Neither a query nor a fragment: a code may be in one.
      note.request = `${method} ${path?.split(/[?#]/)[0]} (+${this.since() - note.at} ms)`;
    });
    upstream.once("data", (bytes: Buffer) => (note.answer = `${firstLine(bytes)} (+${this.since() - note.at} ms)`));
    client.on("error", () => upstream.destroy());
    // Nobody there, or gone at once: as the browser would have found it.
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      note.ended = error.code;
      client.resetAndDestroy();
    });
    client.on("close", () => (note.ended ??= `closed (+${this.since() - note.at} ms)`));
    client.pipe(upstream);
    upstream.pipe(client);
  });

  private since(): number {
    return Date.now() - this.began;
  }

  static async listen(): Promise<Recorder> {
    const recorder = new Recorder();
    await new Promise<void>((done) => recorder.server.listen(0, "127.0.0.1", done));
    recorder.port = (recorder.server.address() as AddressInfo).port;
    return recorder;
  }

  /** `url` by way of this proxy, if it is one of plain http on loopback. */
  front(url: string): string {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") return url;
    this.to = Number(parsed.port);
    parsed.port = String(this.port);
    return parsed.href;
  }

  report(): string {
    return this.seen
      .map(({ at, request, answer, ended }) => `${at} ms: ${request ?? "no request"} -> ${answer ?? "no answer"}${ended ? `, ${ended}` : ", open"}`)
      .join("\n");
  }

  close(): void {
    this.server.close();
    for (const socket of this.held) socket.destroy();
  }
}
