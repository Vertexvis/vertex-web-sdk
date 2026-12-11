#!/usr/bin/env node
/**
 * Serves the repository through Vite, as `yarn examples:start` does, and hands
 * the stream key to the page from memory, so the key never has to be written
 * to a file. Without a key it opens the public example scene. Run from anywhere:
 *
 *   node examples/volumetric-poc/start.mjs [--stream-key <key>]
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createServer } from 'vite';

const ENVIRONMENTS = ['platdev', 'platstaging', 'platprod'];
const PAGE_PATH = '/examples/volumetric-poc/';
const CONFIG_PATH = `${PAGE_PATH}runtime-config.json`;

const usage = `Usage: node examples/volumetric-poc/start.mjs [--stream-key <key>] [options]

  --stream-key <key>      Stream key of the scene to open.
                          Falls back to the VERTEX_STREAM_KEY environment variable,
                          then to the public example scene used by the other examples.
  --env <name>            ${ENVIRONMENTS.join(', ')}. Default: platdev with a key,
                          the example scene's environment without one.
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
      env: { type: 'string' },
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

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

/**
 * The public example scene's key and environment, read from the shared
 * examples helper so the key stays in one place.
 */
function exampleScene() {
  const source = readFileSync(
    path.join(repositoryRoot, 'examples/helpers.js'),
    'utf8',
  );
  const constant = (name) =>
    source.match(new RegExp(`const ${name} = ['"]([^'"]+)['"]`))?.[1];
  const streamKey = constant('DEFAULT_STREAM_KEY');
  const env = constant('DEFAULT_ENV');
  if (streamKey == null || env == null) {
    fail('No stream key given, and examples/helpers.js has no example scene.');
  }
  return { streamKey, env };
}

const givenKey = args['stream-key'] ?? process.env.VERTEX_STREAM_KEY;
const example =
  givenKey == null || givenKey === '' ? exampleScene() : undefined;
const streamKey = example?.streamKey ?? givenKey;
const env = args.env ?? example?.env ?? 'platdev';
if (!ENVIRONMENTS.includes(env)) {
  fail(`Unknown environment "${env}".`);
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
  env,
  ...(Object.keys(network).length > 0 && { network }),
});

const server = await createServer({
  root: repositoryRoot,
  configFile: false,
  server: { host: args.host, port, strictPort: true },
  plugins: [
    {
      name: 'volumetric-poc-runtime-config',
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
console.log(
  `Volumetric surfel proof of concept (${env}${example != null ? ', example scene' : ''}):`,
);
console.log(`  ${new URL(PAGE_PATH, address).href}`);
