import { randomBytes } from "node:crypto";

/** The reader and shared gateway load the same application resources. */
export function readerContentSecurityPolicy(nonce?: string): string {
  const scripts = `'self'${nonce ? ` 'nonce-${nonce}'` : ""}`;
  return `default-src 'none'; script-src ${scripts}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
}

/** Use only for trusted application HTML, never document content or assets. */
export async function secureReaderHtml(response: Response): Promise<Response> {
  if (!response.headers.get("content-type")?.startsWith("text/html") || response.headers.has("content-security-policy")) return response;
  const nonce = randomBytes(24).toString("base64url");
  const body = (await response.text()).replace(/<script\b([^>]*)>/g, `<script nonce="${nonce}"$1>`);
  const headers = new Headers(response.headers);
  headers.set("content-security-policy", readerContentSecurityPolicy(nonce));
  headers.delete("content-length");
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
