// The few Node APIs the tests use. @types/node would clash with the Cloudflare Workers types.
declare module "node:http" {
  export interface IncomingMessage {
    url?: string;
    method?: string;
    headers: Record<string, string | string[] | undefined>;
    on(event: string, listener: (chunk: unknown) => void): this;
  }
  export interface ServerResponse {
    statusCode: number;
    writeHead(status: number, headers?: Record<string, string>): this;
    end(body?: string): this;
  }
  export type RequestListener = (req: IncomingMessage, res: ServerResponse) => void;
  export interface Server {
    listen(port: number, host: string, ready: () => void): this;
    address(): unknown;
    close(): void;
    closeAllConnections(): void;
  }
  export function createServer(handler: RequestListener): Server;
}
declare module "node:net" {
  export interface AddressInfo {
    port: number;
  }
}
declare module "node:child_process" {
  export function execFileSync(file: string, args: string[]): unknown;
}
declare module "node:fs" {
  export function mkdtempSync(prefix: string): string;
  export function readFileSync(file: string, encoding: string): string;
  export function rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
}
declare module "node:os" {
  export function tmpdir(): string;
}
declare module "node:path" {
  const path: { join(...parts: string[]): string; resolve(...parts: string[]): string };
  export default path;
}
declare const process: { execPath: string };
declare const Buffer: { from(bytes: Uint8Array): { toString(encoding: string): string } };
