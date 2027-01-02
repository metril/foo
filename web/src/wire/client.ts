// A client of `foo server`: requests and their replies, what arrives unasked,
// input, and the acknowledgements of docs/protocol.md.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  type Attached, ClientMessageSchema, type ClientMessage, type Event, type ListReply, type PolicyRequest,
  ServerMessageSchema, type ServerMessage,
} from "../gen/foo_pb.ts";
import { CONTROL, encodeFrame, FrameReader, INPUT, OUTPUT, SNAPSHOT } from "./frames.ts";

/** Acknowledge once this much has been consumed, else after `ACK_MS`. */
const ACK_BYTES = 256 << 10;
const ACK_MS = 500;
const INPUT_CHUNK = 64 << 10;

export class FooError extends Error {
  constructor(readonly code: string, message = code) {
    super(message);
  }
}

/**
 * What the server says, each called in the order of the stream, before any
 * promise that it settles runs. Payloads are not copied.
 */
export interface ClientEvents {
  list?(reply: ListReply): void;
  event?(event: Event): void;
  /** A reply to `attach` with its id, or a pane restarted by the server with 0. */
  attached?(attached: Attached, id: number): void;
  output?(pane: number, bytes: Uint8Array): void;
  /** An empty one ends the snapshot. */
  snapshot?(pane: number, bytes: Uint8Array): void;
  policy?(id: number, request: PolicyRequest): void;
  /** An error that no request is waiting for. */
  error?(error: FooError): void;
}

interface Waiting {
  resolve(body: ServerMessage["body"]): void;
  reject(error: FooError): void;
}

interface Owed {
  seq: bigint;
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class FooClient {
  /** 0 until greeted. */
  version = 0;
  /** The same while the host does not reuse numbers; "" below version 3. */
  instance = "";
  /** The home folder of the user the host runs shells for; "" if it says none. */
  home = "";
  private readonly reader = new FrameReader((type, channel, payload) => this.frame(type, channel, payload));
  private readonly waiting = new Map<number, Waiting>();
  private readonly owed = new Map<number, Owed>();
  private lastId = 0;
  private closed = false;

  /** The id of the request last made. */
  get requested(): number {
    return this.lastId;
  }

  constructor(
    private readonly send: (bytes: Uint8Array) => void,
    private readonly on: ClientEvents,
  ) {}

  request(body: ClientMessage["body"]): Promise<ServerMessage["body"]> {
    if (this.closed) return Promise.reject(new FooError("closed"));
    if (body.case === "detach") this.forget(body.value.pane);
    const id = (this.lastId = (this.lastId % 0xffffffff) + 1);
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.control(id, body);
    });
  }

  /** Answers a policy request. */
  reply(id: number, allow: boolean): void {
    this.control(id, { case: "policyReply", value: { $typeName: "foo.v1.PolicyReply", allow } });
  }

  input(pane: number, bytes: Uint8Array): void {
    for (let at = 0; at < bytes.length; at += INPUT_CHUNK) {
      this.transmit(encodeFrame(INPUT, pane, bytes.subarray(at, at + INPUT_CHUNK)));
    }
  }

  /**
   * The terminal has processed all output of `pane` before `seq`, `bytes` more
   * than it had. No bytes is the end of a snapshot, and is acknowledged at once.
   */
  consumed(pane: number, seq: bigint, bytes: number): void {
    if (this.closed) return;
    let owed = this.owed.get(pane);
    if (!owed) this.owed.set(pane, (owed = { seq, bytes: 0 }));
    owed.seq = seq;
    owed.bytes += bytes;
    if (bytes === 0 || owed.bytes >= ACK_BYTES) this.ack(pane);
    else owed.timer ??= setTimeout(() => this.ack(pane), ACK_MS);
  }

  /** Takes bytes of the server's stream. Throws when they are not one. */
  receive(chunk: Uint8Array): void {
    this.reader.push(chunk);
  }

  close(): void {
    this.closed = true;
    for (const pane of this.owed.keys()) this.forget(pane);
    for (const { reject } of this.waiting.values()) reject(new FooError("closed"));
    this.waiting.clear();
  }

  private control(id: number, body: ClientMessage["body"]): void {
    const message = create(ClientMessageSchema, { id, body });
    this.transmit(encodeFrame(CONTROL, 0, toBinary(ClientMessageSchema, message)));
  }

  /** Nothing is sent once closed. */
  private transmit(bytes: Uint8Array): void {
    if (!this.closed) this.send(bytes);
  }

  private ack(pane: number): void {
    const seq = this.owed.get(pane)!.seq;
    this.forget(pane);
    this.control(0, { case: "ack", value: { $typeName: "foo.v1.Ack", pane, seq } });
  }

  private forget(pane: number): void {
    clearTimeout(this.owed.get(pane)?.timer);
    this.owed.delete(pane);
  }

  private frame(type: number, pane: number, payload: Uint8Array): void {
    if (type === OUTPUT) this.on.output?.(pane, payload);
    else if (type === SNAPSHOT) this.on.snapshot?.(pane, payload);
    else if (type === CONTROL) this.message(fromBinary(ServerMessageSchema, payload));
  }

  private message({ id, body }: ServerMessage): void {
    // Its id is the server's own, not one of ours.
    if (body.case === "policyRequest") return this.on.policy?.(id, body.value);
    if (body.case === "event") return this.on.event?.(body.value);
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    if (body.case === "error") {
      const error = new FooError(body.value.code, body.value.message);
      return waiting ? waiting.reject(error) : this.on.error?.(error);
    }
    if (body.case === "helloReply") ({ version: this.version, instance: this.instance, home: this.home } = body.value);
    else if (body.case === "listReply") this.on.list?.(body.value);
    else if (body.case === "attached") {
      // What was owed belongs to the stream before.
      this.forget(body.value.pane);
      this.on.attached?.(body.value, id);
    }
    waiting?.resolve(body);
  }
}
