// The MCP server as a program: speaks MCP on standard input and output, and
// reads the hub at TEMP_SENSE_URL (default http://127.0.0.1:8080).
//
// Standard output carries the protocol, so anything said to a person goes to
// standard error.

import fs from 'node:fs';
import path from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { httpHub } from './hub.js';
import { buildMcpServer } from './server.js';

const url = (process.env.TEMP_SENSE_URL ?? '').trim() || 'http://127.0.0.1:8080';
try {
  new URL(url);
} catch {
  console.error(`temp-sense MCP server: TEMP_SENSE_URL is not a URL: "${url}"`);
  process.exit(2);
}

/** The version in package.json, which sits two folders up both in the source and where it is deployed. */
function version(): string {
  try {
    const text = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'package.json'), 'utf8');
    return String((JSON.parse(text) as { version?: unknown }).version ?? '0.0.0');
  } catch {
    return '0.0.0';
  }
}

const hub = httpHub(url);
const release = version();
serveStdio(() => buildMcpServer(hub, release), {
  onerror: (error) => console.error(`temp-sense MCP server: ${error.message}`),
});
