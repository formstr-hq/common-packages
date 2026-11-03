import { afterEach, describe, expect, it, vi } from "vitest";
import { createFetchBlossomTransport } from "../src/index.js";

class FakeXhr {
  static instances: FakeXhr[] = [];
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 200;
  statusText = "OK";
  private headers: Record<string, string> = {};

  constructor() {
    FakeXhr.instances.push(this);
  }

  open() {}
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getResponseHeader() {
    return null;
  }
  abort() {
    this.onabort?.();
  }
  send(bytes: Uint8Array) {
    this.upload.onprogress?.({
      lengthComputable: true,
      loaded: bytes.byteLength / 2,
      total: bytes.byteLength,
    } as ProgressEvent);
    this.onload?.();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeXhr.instances = [];
});

describe("browser upload progress", () => {
  it("reports incremental progress from XHR upload events", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const progress: Array<[number, number]> = [];
    const transport = createFetchBlossomTransport();

    await transport.upload({
      server: "https://a.example",
      bytes: new Uint8Array(100),
      onBytes: (completed, total) => progress.push([completed, total]),
    });

    expect(progress).toEqual([
      [50, 100],
      [100, 100],
    ]);
  });

  it("uses an injected fetch implementation instead of XHR", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const fetchMock = vi.fn(async () => new Response(null, { status: 201 }));
    const transport = createFetchBlossomTransport(fetchMock as never);

    await transport.upload({ server: "https://a.example", bytes: new Uint8Array(4) });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(FakeXhr.instances).toHaveLength(0);
  });
});
