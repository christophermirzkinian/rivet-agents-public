import { vi } from "vitest";

/**
 * An XMLHttpRequest that sends through globalThis.fetch, so a test's fake server answers the uploads that go by XHR
 * (a-18) as it answers everything else. The body's progress is told in two steps, half and whole, before the answer.
 */
export class FetchXhr {
  readonly upload: { onprogress: ((event: { loaded: number; total: number }) => void) | null } = { onprogress: null };
  status = 0;
  responseText = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  private method = "GET";
  private url = "";
  private readonly headers: Record<string, string> = {};
  private readonly controller = new AbortController();
  private answer = new Headers();

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  getAllResponseHeaders(): string {
    return [...this.answer].map(([name, value]) => `${name}: ${value}`).join("\r\n");
  }

  /** As a browser's: told at once, whatever the fake server does with the request after. */
  abort(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.onabort?.();
  }

  send(body: Blob | null): void {
    const size = body?.size ?? 0;
    const signal = this.controller.signal;
    void Promise.resolve()
      .then(() => {
        if (size) this.upload.onprogress?.({ loaded: Math.floor(size / 2), total: size });
        return fetch(this.url, { method: this.method, headers: this.headers, body, signal });
      })
      .then(async (response) => {
        if (signal.aborted) return;
        if (size) this.upload.onprogress?.({ loaded: size, total: size });
        this.status = response.status;
        this.answer = response.headers;
        this.responseText = await response.text();
        this.onload?.();
      })
      .catch(() => signal.aborted || this.onerror?.());
  }
}

export function useFetchXhr(): void {
  vi.stubGlobal("XMLHttpRequest", FetchXhr);
}
