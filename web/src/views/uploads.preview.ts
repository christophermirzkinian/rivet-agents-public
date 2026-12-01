import { UPLOAD_PIECE_BYTES, type UploadState } from "../../../src/shared/uploads.js";

// Dev only: uploads in the desktop preview (a-18). An upload goes by XMLHttpRequest, so this one hands it to the
// preview's fake fetch. &upload=slow sends at 3 MB a second from a resumed 104 MB, for a still of the panel mid-upload;
// &upload=waiting resumes at 112 MB and then loses its signal for good, for a still of the wait.

const MB = 1024 * 1024;
const mode = new URLSearchParams(location.search).get("upload");
const RATE = 3 * MB;
const open = new Map<string, UploadState & { name: string }>();
let made = 0;

class PreviewXhr {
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
  private answer = new Headers();
  private timer = 0;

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

  abort(): void {
    clearInterval(this.timer);
    this.onabort?.();
  }

  send(body: Blob | null): void {
    const size = body?.size ?? 0;
    if (!mode || !size) return void this.finish(body);
    let loaded = 0;
    this.timer = window.setInterval(() => {
      loaded = Math.min(size, loaded + RATE / 5);
      this.upload.onprogress?.({ loaded, total: size });
      if (mode === "waiting" && loaded >= size / 4) {
        clearInterval(this.timer);
        this.onerror?.();
      } else if (loaded >= size) {
        clearInterval(this.timer);
        void this.finish(body);
      }
    }, 200);
  }

  private async finish(body: Blob | null): Promise<void> {
    const response = await window.fetch(this.url, { method: this.method, headers: this.headers, body });
    this.status = response.status;
    this.answer = response.headers;
    this.responseText = await response.text();
    this.onload?.();
  }
}

globalThis.XMLHttpRequest = PreviewXhr as unknown as typeof XMLHttpRequest;

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const state = (upload: UploadState) => ({ id: upload.id, offset: upload.offset, size: upload.size });

/** The preview's answer to /api/uploads and its pieces, or null for any other route. */
export async function uploadsPreview(url: string, method: string, init?: RequestInit): Promise<Response | null> {
  if (url === "/api/uploads" && method === "POST") {
    const { name, size } = JSON.parse(String(init?.body)) as { name: string; size: number };
    const resumed = mode === "slow" ? 13 * UPLOAD_PIECE_BYTES : mode === "waiting" ? 14 * UPLOAD_PIECE_BYTES : 0;
    const upload = { id: `up-${++made}`, offset: Math.min(resumed, size), size, name };
    open.set(upload.id, upload);
    return json(state(upload), 201);
  }
  const match = /^\/api\/uploads\/([^/]+)(\/finish)?$/.exec(url);
  const upload = match ? open.get(decodeURIComponent(match[1]!)) : undefined;
  if (!match) return null;
  if (!upload) return json({ error: "That upload is no longer open. Attach the file again." }, 404);
  if (match[2]) return json({ sha256: (++made % 16).toString(16).repeat(64), name: upload.name, type: "video/mp4", size: upload.size }, 201);
  if (method === "DELETE") {
    open.delete(upload.id);
    return new Response(null, { status: 204 });
  }
  if (method === "GET") {
    if (mode === "waiting") throw new TypeError("No signal");
    return json(state(upload));
  }
  if (method === "PATCH") {
    const offset = Number((init?.headers as Record<string, string>)["upload-offset"]);
    if (offset !== upload.offset) return json(state(upload), 409);
    upload.offset += (init?.body as Blob).size;
    return json(state(upload));
  }
  return null;
}
