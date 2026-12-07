#!/usr/bin/env node
/**
 * Serves the repository through Vite, as `yarn examples:start` does, and hands
 * the stream key to the page from memory, so the key never has to be written
 * to a file. Run from anywhere:
 *
 *   node examples/reprojection-poc/start.mjs --stream-key <key>
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createServer } from 'vite';

const ENVIRONMENTS = ['platdev', 'platstaging', 'platprod'];
const PAGE_PATH = '/examples/reprojection-poc/';
const CONFIG_PATH = `${PAGE_PATH}runtime-config.json`;

const usage = `Usage: node examples/reprojection-poc/start.mjs --stream-key <key> [options]

  --stream-key <key>      Stream key of the scene to open.
                          Falls back to the VERTEX_STREAM_KEY environment variable.
  --env <name>            ${ENVIRONMENTS.join(', ')}. Default: platdev.
  --api-host <url>        Override the API host of the environment.
  --rendering-host <url>  Override the rendering host of the environment.
  --port <number>         Port to serve on. Default: 8088.
  --host <address>        Address to bind. Default: 127.0.0.1.
  --help                  Show this text.`;

function fail(message) {
  console.error(`${message}\n\n${usage}`);
  process.exit(1);
}

let args;
try {
  args = parseArgs({
    options: {
      'stream-key': { type: 'string' },
      env: { type: 'string', default: 'platdev' },
      'api-host': { type: 'string' },
      'rendering-host': { type: 'string' },
      port: { type: 'string', default: '8088' },
      host: { type: 'string', default: '127.0.0.1' },
      help: { type: 'boolean', default: false },
    },
  }).values;
} catch (error) {
  fail(error.message);
}

if (args.help) {
  console.log(usage);
  process.exit(0);
}

const streamKey = args['stream-key'] ?? process.env.VERTEX_STREAM_KEY;
if (streamKey == null || streamKey === '') {
  fail('A stream key is required.');
}
if (!ENVIRONMENTS.includes(args.env)) {
  fail(`Unknown environment "${args.env}".`);
}
const port = Number(args.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  fail(`Invalid port "${args.port}".`);
}

const network = {
  ...(args['api-host'] != null && { apiHost: args['api-host'] }),
  ...(args['rendering-host'] != null && {
    renderingHost: args['rendering-host'],
  }),
};
const runtimeConfig = JSON.stringify({
  streamKey,
  env: args.env,
  ...(Object.keys(network).length > 0 && { network }),
});

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const server = await createServer({
  root: repositoryRoot,
  configFile: false,
  server: { host: args.host, port, strictPort: true },
  plugins: [
    {
      name: 'reprojection-poc-runtime-config',
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (request.url?.split('?')[0] !== CONFIG_PATH) {
            next();
            return;
          }
          response.setHeader('Content-Type', 'application/json');
          response.setHeader('Cache-Control', 'no-store');
          response.end(runtimeConfig);
        });
      },
    },
  ],
});

await server.listen();

const address = server.resolvedUrls?.local[0] ?? `http://${args.host}:${port}/`;
console.log(`Reprojection proof of concept (${args.env}):`);
console.log(`  ${new URL(PAGE_PATH, address).href}`);
