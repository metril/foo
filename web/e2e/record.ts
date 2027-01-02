// A proxy in front of `foo web` that notes what it saw of each connection, so
// that a page that never loads can be told from a request never answered. Bytes
// pass on as they come; of each request only its method and path are read, and
// of each answer its status line.
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

const REQUEST = /^(GET|HEAD|POST|PUT|DELETE|OPTIONS) ([^ ?#]*)\S* HTTP\/1\./;

const firstLine = (bytes: Buffer) => bytes.toString("latin1", 0, Math.max(0, bytes.indexOf("\r\n")));

interface Exchange {
  /** Milliseconds after the connection was made. */
  asked: number;
  request: string;
  answered?: number;
  answer?: string;
}

interface Connection {
  at: number;
  exchanges: Exchange[];
  ended?: string;
}

/**
 * What the recorder does to the next `GET /`, for the proofs of what is made of
 * it: `dropped` answers it and sends nothing of the page, but counts it as sent,
 * as a dropped navigation looks from here; `short` answers and stops within the
 * body; `unanswered` says nothing.
 */
export type Fault = "dropped" | "short" | "unanswered";

export class Recorder {
  /** By the host and port that a page is asked at. */
  static readonly at = new Map<string, Recorder>();
  /** How long an answered page may ask for nothing before it is taken to be dropped. */
  patience = 15_000;
  readonly faults: Fault[] = [];
  /** How often a dropped navigation was asked again. */
  again = 0;
  private readonly seen: Connection[] = [];
  private readonly watchers = new Set<(path: string, status?: string) => void>();
  private readonly held = new Set<Socket>();
  private readonly began = Date.now();
  /** Where `foo web` is now. */
  private to = 0;
  private port = 0;
  private readonly server = createServer((client) => this.serve(client));

  private serve(client: Socket): void {
    const note: Connection = { at: this.since(), exchanges: [] };
    this.seen.push(note);
    const here = () => this.since() - note.at;
    const upstream = connect(this.to, "127.0.0.1");
    for (const socket of [client, upstream]) {
      this.held.add(socket);
      socket.on("close", () => this.held.delete(socket));
    }
    /** A WebSocket: what follows the upgrade is not read. */
    let upgraded = false;
    let faulty = false;
    const closed = (side: string) => () => void (note.ended ??= `${side} closed first (+${here()} ms)`);
    // Before the pipe, which ends the other side.
    client.on("end", closed("browser")).on("error", closed("browser"));
    upstream.on("end", closed("foo web"));
    client.on("data", (bytes: Buffer) => {
      const [, method, path] = (!upgraded && REQUEST.exec(firstLine(bytes))) || [];
      if (method && path !== undefined) {
        const exchange: Exchange = { asked: here(), request: `${method} ${path}` };
        note.exchanges.push(exchange);
        this.tell(path);
        const fault = method === "GET" && path === "/" ? this.faults.shift() : undefined;
        if (fault) {
          faulty = true;
          if (fault !== "unanswered") {
            [exchange.answered, exchange.answer] = [here(), "HTTP/1.1 200 OK"];
            client.write(`${exchange.answer}\r\nContent-Type: text/html\r\nContent-Length: 1000\r\n\r\n`);
            // A part of the body, which the browser goes on waiting for.
            if (fault === "short") client.write("<!doctype html>");
            else this.tell(path, exchange.answer);
          }
        }
      }
      if (!faulty) upstream.write(bytes);
    });
    /** Bytes of the answer's body still to come, by its `Content-Length`. */
    let left = 0;
    upstream.on("data", (bytes: Buffer) => {
      const exchange = note.exchanges.at(-1);
      if (upgraded || !exchange) return;
      if (!exchange.answer) {
        if (!bytes.subarray(0, 7).equals(Buffer.from("HTTP/1."))) return;
        [exchange.answered, exchange.answer] = [here(), firstLine(bytes)];
        upgraded = exchange.answer.includes(" 101 ");
        const end = bytes.indexOf("\r\n\r\n");
        const length = /\r\ncontent-length: *(\d+)/i.exec(bytes.toString("latin1", 0, end))?.[1];
        // With no length told, its end is not known, and it is never counted as sent.
        left = end < 0 || length === undefined ? Infinity : Number(length) - (bytes.length - end - 4);
      } else if (left > 0) left -= bytes.length;
      else return;
      if (left <= 0) this.tell(exchange.request.split(" ")[1]!, exchange.answer);
    });
    client.on("end", () => upstream.end());
    client.on("error", () => upstream.destroy());
    // Nobody there, or gone at once: as the browser would have found it.
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      note.ended ??= error.code;
      client.resetAndDestroy();
    });
    client.on("close", () => upstream.destroy());
    upstream.pipe(client);
  }

  private tell(path: string, status?: string): void {
    for (const watch of this.watchers) watch(path, status);
  }

  /**
   * `dropped` resolves if a `GET /` from now on is answered 200, body and all,
   * and then no
   * asset nor the socket is asked for in `patience`. A cached page asks for no
   * asset, and opens its socket.
   */
  watch(): { dropped: Promise<void>; stop(): void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolve = () => {};
    const dropped = new Promise<void>((done) => (resolve = done));
    const watch = (path: string, status?: string) => {
      if (path === "/" && status?.includes(" 200 ")) {
        clearTimeout(timer);
        timer = setTimeout(resolve, this.patience);
      } else if (path.startsWith("/assets/") || path === "/ws") clearTimeout(timer);
    };
    this.watchers.add(watch);
    return {
      dropped,
      stop: () => {
        clearTimeout(timer);
        this.watchers.delete(watch);
      },
    };
  }

  private since(): number {
    return Date.now() - this.began;
  }

  static async listen(): Promise<Recorder> {
    const recorder = new Recorder();
    await new Promise<void>((done) => recorder.server.listen(0, "127.0.0.1", done));
    recorder.port = (recorder.server.address() as AddressInfo).port;
    Recorder.at.set(`127.0.0.1:${recorder.port}`, recorder);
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
      .map(({ at, exchanges, ended }) => {
        const said = exchanges.map(
          ({ asked, request, answered, answer }) =>
            `${request} (+${asked} ms) -> ${answer ? `${answer} (+${answered} ms)` : "no answer"}`,
        );
        return `${at} ms: ${said.join("; ") || "no request"}, ${ended ?? "open"}`;
      })
      .join("\n");
  }

  close(): void {
    Recorder.at.delete(`127.0.0.1:${this.port}`);
    this.server.close();
    for (const socket of this.held) socket.destroy();
  }
}
