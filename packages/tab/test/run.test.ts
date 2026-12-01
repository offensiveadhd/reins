// The reins-tab command and the texts it prints. No build is needed: the page bundle is a
// stand-in text here, and what the real one does in a real page is scripts/tab-check.mjs.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PassBook, announceHub, mintPass } from '@reins/hub';
import { asciiOnly, bookmarklet, integrity, loaderCode, loaderTag, pasteCode, pastePass, serveTab } from '../src/index.js';
import type { TabServer } from '../src/index.js';
import { USAGE, parseArgs, runTab } from '../src/run.js';

const BUNDLE = '"use strict";var ReinsTab=(()=>{return{start(){},stop(){}}})();\n';
/** sha384 of BUNDLE, computed apart from this package: `openssl dgst -sha384 -binary | base64`. */
const BUNDLE_SRI = integrity(BUNDLE);

let server: TabServer | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await server?.close();
  server = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runTab(argv, {
    out: (t) => void (out += t),
    err: (t) => void (err += t),
    bundle: (name) => `/* ${name} */${BUNDLE}`,
    extension: () => extension,
    stopSignal: Promise.resolve(),
    // Never this machine's own hub: what a test gets for a pass is what the test says.
    pass: (hub, keyFile) => {
      asked.push({ hub, keyFile });
      return passAnswer;
    },
  });
  return { code, out, err };
}

let extension: string | undefined;
/** What the command gets when it asks for a pass, and what it asked with. */
let passAnswer: { pass: string } | { why: string } = { why: 'no hub has announced itself for the test' };
const asked: { hub: string; keyFile: string | undefined }[] = [];
const PASTE_KEY = 'p'.repeat(43);

function get(url: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: opts.method ?? 'GET', headers: opts.headers ?? {} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('the texts', () => {
  it('the pasted code is the bundle and the call that starts it, with the hub only when it is not the default one', () => {
    expect(pasteCode(BUNDLE)).toBe(`${BUNDLE.trimEnd()}\n;ReinsTab.start();\n`);
    expect(pasteCode(BUNDLE, { hub: 'ws://127.0.0.1:7346' })).toBe(`${BUNDLE.trimEnd()}\n;ReinsTab.start();\n`);
    expect(pasteCode(BUNDLE, { hub: 'ws://localhost:9000' }).endsWith(';ReinsTab.start({"hub":"ws://localhost:9000/"});\n')).toBe(true);
  });

  it('the pasted code is plain ASCII whatever the bundle holds, and means the same', () => {
    // What a bundle can hold outside ASCII: in a regular expression (a bundler leaves those
    // as written), in a string, in a template, in a comment, and beyond the first plane.
    const source = [
      '// \u2500\u2500 a comment with a rule \u2500\u2500',
      'var quotes = /[\u201C\u201D]/g, marks = /[\\p{Cc}\u200E\u202A-\u202E]/gu, face = /\u{1F600}/u;',
      'var text = "caf\u00E9 \u201Cquoted\u201D \u200E mark \u{1F600}";',
      'var ReinsTab = { start() { return [text.replace(quotes, "?").replace(marks, "!"), face.test(text), `\u2026${text.length}`]; } };',
    ].join('\n');
    const pasted = pasteCode(source);
    expect(/^[\x00-\x7f]*$/.test(pasted)).toBe(true);
    const run = (code: string): unknown => new Function(`${code}\nreturn ReinsTab.start();`)();
    expect(run(pasted)).toEqual(run(source));
    expect(run(pasted)).toEqual(['caf\u00E9 ?quoted? ! mark \u{1F600}', true, '\u202623']);
    // ASCII stays as it is, byte for byte.
    expect(asciiOnly('var a = "\\u201C";\n')).toBe('var a = "\\u201C";\n');
    expect(asciiOnly('\u201C\u{1F600}')).toBe('\\u201C\\uD83D\\uDE00');
  });

  it('the integrity value is sha384 of the exact bytes', () => {
    expect(integrity('')).toBe('sha384-OLBgp1GsljhM2TJ+sbHjaiH9txEUvgdDTAzHv2P24donTt6/529l+9Ua0vFImLlb');
    expect(integrity(Buffer.from('abc'))).toBe('sha384-ywB1P0WjXou1oD1pmsZQBycsMqsO3tFjGotgWkP/W+2AhgcroefMI1i67KE0yCWn');
    expect(integrity(`${BUNDLE} `)).not.toBe(BUNDLE_SRI);
  });

  it('a loader names the script, pins it, starts it, and says so when it did not load', () => {
    const code = loaderCode({ src: 'https://cdn.example/reins-tab.js', integrity: BUNDLE_SRI });
    expect(code).toContain('s.src="https://cdn.example/reins-tab.js"');
    expect(code).toContain(`s.integrity=${JSON.stringify(BUNDLE_SRI)}`);
    expect(code).toContain('s.crossOrigin="anonymous"');
    expect(code).toContain('s.onload=function(){ReinsTab.start()}');
    expect(code).toContain('[Reins] the script did not load');
    // It is script, and one statement: what a console and a bookmark take.
    expect(() => new Function(code)).not.toThrow();
    expect(code.includes('\n')).toBe(false);
    // Without a hash there is no cross-origin request to make.
    const loose = loaderCode({ src: 'http://127.0.0.1:7347/reins-tab.js', hub: 'ws://127.0.0.1:9000' });
    expect(loose).not.toContain('integrity');
    expect(loose).not.toContain('crossOrigin');
    expect(loose).toContain('ReinsTab.start({"hub":"ws://127.0.0.1:9000/"})');
  });

  it('a loader takes an http or https address and nothing a page could be tricked with', () => {
    for (const src of ['javascript:alert(1)', 'data:text/javascript,alert(1)', 'file:///C:/x.js', '/reins-tab.js', 'reins-tab.js', '']) {
      expect(() => loaderCode({ src }), src).toThrow();
      expect(() => loaderTag({ src }), src).toThrow();
    }
    // Quotes in an address stay inside the string they are written in.
    const odd = loaderCode({ src: 'https://cdn.example/a"b.js?x=</script>' });
    expect(() => new Function(odd)).not.toThrow();
    expect(loaderTag({ src: 'https://cdn.example/a"b.js?x=<y>&z' })).toBe('<script src="https://cdn.example/a%22b.js?x=%3Cy%3E&amp;z" data-reins></script>');
  });

  it('as a tag it starts by itself, and as a bookmark it is one address', () => {
    expect(loaderTag({ src: 'http://127.0.0.1:7347/reins-tab.js', integrity: BUNDLE_SRI, hub: 'ws://localhost:9000' })).toBe(
      `<script src="http://127.0.0.1:7347/reins-tab.js" integrity="${BUNDLE_SRI}" crossorigin="anonymous" data-reins data-hub="ws://localhost:9000/"></script>`,
    );
    const mark = bookmarklet(loaderCode({ src: 'https://cdn.example/reins-tab.js' }));
    expect(mark.startsWith('javascript:')).toBe(true);
    expect(/[\s"<>]/.test(mark)).toBe(false);
    expect(decodeURIComponent(mark.slice('javascript:'.length))).toBe(loaderCode({ src: 'https://cdn.example/reins-tab.js' }));
  });
});

describe('pastePass', () => {
  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'reins-tab-home-'));
    dirs.push(dir);
    return dir;
  }
  const announce = (dir: string, over: Record<string, unknown> = {}): void => {
    announceHub({ url: 'ws://127.0.0.1:7346/', port: 7346, pid: process.pid, started: new Date().toISOString(), profile: 'guarded', origins: [], ...over } as Parameters<typeof announceHub>[0], dir);
  };

  it('makes a pass with the key the running hub announced, which that hub then takes', () => {
    const dir = home();
    const keyFile = join(dir, 'paste-key');
    writeFileSync(keyFile, `${PASTE_KEY}\n`);
    announce(dir, { pasteKeyFile: keyFile });
    const got = pastePass({ home: dir });
    if (!('pass' in got)) throw new Error(got.why);
    expect(got.keyFile).toBe(keyFile);
    expect(new PassBook(PASTE_KEY).take(got.pass, 'https://shop.example')).toEqual({ ok: true, first: true });
    // Another hub, another port: its own announcement, or none.
    expect(pastePass({ home: dir, hub: 'ws://127.0.0.1:9000' })).toEqual({ why: `no hub has announced itself for ws://127.0.0.1:9000/ in ${dir}` });
    // A key file that is named is used whatever was announced.
    const other = join(dir, 'other-key');
    writeFileSync(other, 'o'.repeat(43));
    const named = pastePass({ home: dir, hub: 'ws://127.0.0.1:9000', keyFile: other });
    if (!('pass' in named)) throw new Error(named.why);
    expect(new PassBook('o'.repeat(43)).take(named.pass, 'https://shop.example').ok).toBe(true);
    expect(new PassBook(PASTE_KEY).take(named.pass, 'https://shop.example')).toEqual({ ok: false, why: 'forged' });
  });

  it('says why there is no pass: no hub, a hub that is gone, one that takes none, a key that cannot be had', () => {
    const dir = home();
    expect(pastePass({ home: dir })).toEqual({ why: `no hub has announced itself for ws://127.0.0.1:7346/ in ${dir}` });
    announce(dir);
    expect(pastePass({ home: dir })).toEqual({ why: 'the hub at ws://127.0.0.1:7346/ was not started with --allow-paste' });
    const keyFile = join(dir, 'paste-key');
    announce(dir, { pasteKeyFile: keyFile });
    expect(pastePass({ home: dir })).toEqual({ why: `the paste key file ${keyFile} cannot be read` });
    writeFileSync(keyFile, 'short\n');
    expect(pastePass({ home: dir })).toEqual({ why: `the paste key file ${keyFile} holds no key` });
    // An announcement that outlived its hub: nothing would take the pass.
    writeFileSync(keyFile, PASTE_KEY);
    announce(dir, { pasteKeyFile: keyFile, pid: 2 ** 22 + 12_345 });
    expect(pastePass({ home: dir })).toEqual({ why: `no hub has announced itself for ws://127.0.0.1:7346/ in ${dir}` });
    // A hub that is not on this machine is asked for nothing.
    expect(() => pastePass({ home: dir, hub: 'ws://example.com:7346' })).toThrow(/on this machine/);
  });
});

describe('serveTab', () => {
  it('serves the one script to any page, on loopback, and nothing else', async () => {
    server = await serveTab({ source: BUNDLE, port: 0 });
    expect(server.url).toBe(`http://127.0.0.1:${server.port}/reins-tab.js`);
    const r = await get(server.url);
    expect(r.status).toBe(200);
    expect(r.body).toBe(BUNDLE);
    expect(r.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(r.headers['access-control-allow-origin']).toBe('*');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toBe('no-store');
    // What a loader pins is what is served.
    expect(integrity(r.body)).toBe(BUNDLE_SRI);
    expect((await get(`${server.url}?v=1`)).status).toBe(200);
    for (const path of ['/', '/reins-tab.js/', '/other.js', '/reins-tab.js.map', '/../package.json']) expect((await get(`http://127.0.0.1:${server.port}${path}`)).status, path).toBe(404);
    expect((await get(server.url, { method: 'POST' })).status).toBe(405);
    const pre = await get(server.url, { method: 'OPTIONS', headers: { Origin: 'https://shop.example', 'Access-Control-Request-Method': 'GET' } });
    expect([pre.status, pre.headers['access-control-allow-origin']]).toEqual([204, '*']);
    expect((await get(server.url, { method: 'HEAD' })).body).toBe('');
  });

  it('answers only under its own loopback names (DNS rebinding)', async () => {
    server = await serveTab({ source: BUNDLE, port: 0 });
    for (const host of ['evil.test', `evil.test:${server.port}`, `127.0.0.1:${server.port + 1}`, '127.0.0.1']) {
      expect((await get(server.url, { headers: { Host: host } })).status, host).toBe(403);
    }
    expect((await get(server.url, { headers: { Host: `localhost:${server.port}` } })).status).toBe(200);
  });
});

describe('reins-tab', () => {
  it('prints the usage for --help, and says what is wrong with a command line', async () => {
    const help = await run('--help');
    expect([help.code, help.out]).toEqual([0, `${USAGE}\n`]);
    for (const [argv, why] of [
      [[], 'name what to print'],
      [['dance'], 'unknown command dance'],
      [['paste', 'loader'], 'one command at a time'],
      [['paste', '--wat'], 'unknown option --wat'],
      [['paste', '--hub'], '--hub needs a value'],
      [['paste', '--hub', 'ws://example.com:7346'], '--hub: the hub must be on this machine'],
      [['paste', '--src', 'https://x.example/a.js'], '--src goes with loader'],
      [['loader', '--full'], '--full goes with paste'],
      [['extension', '--hub', 'ws://127.0.0.1:1'], '--hub goes with paste or loader or serve'],
      [['serve', '--port', '70000'], '--port: invalid port'],
      [['paste', '--tag'], '--tag and --bookmarklet goes with loader'],
    ] as const) {
      const r = await run(...argv);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.err, argv.join(' ')).toContain(why);
      expect(r.out, argv.join(' ')).toBe('');
    }
    expect(() => parseArgs(['loader', '--no-integrity', '--bookmarklet'])).not.toThrow();
  });

  it('paste: the code and nothing else on standard output, what it means on standard error', async () => {
    const r = await run('paste');
    expect(r.code).toBe(0);
    expect(r.out).toBe(pasteCode(`/* reins-tab.min.js */${BUNDLE}`));
    expect(r.err).toContain('paste it into the console of the tab');
    expect(r.err).toContain('--allow-origin');
    expect(r.err).toContain("It runs in the page's own world");
    const full = await run('paste', '--full', '--hub', 'ws://localhost:9000');
    expect(full.out.startsWith('/* reins-tab.iife.js */')).toBe(true);
    expect(full.out.endsWith(';ReinsTab.start({"hub":"ws://localhost:9000/"});\n')).toBe(true);
    expect(full.err).toContain('The driver dials ws://localhost:9000/.');
  });

  it('paste and loader put a pass into the call when the hub gives one, and say what it is good for', async () => {
    const pass = mintPass(PASTE_KEY);
    passAnswer = { pass };
    asked.length = 0;
    try {
      const r = await run('paste');
      expect(r.code).toBe(0);
      expect(r.out).toBe(pasteCode(`/* reins-tab.min.js */${BUNDLE}`, { pass }));
      expect(r.out.endsWith(`;ReinsTab.start({"pass":"${pass}"});\n`)).toBe(true);
      expect(r.err).toContain('It carries a pass for the hub at ws://127.0.0.1:7346/. Paste it within ten minutes');
      expect(r.err).not.toContain('--allow-origin');
      // The pass is in what is piped, and in nothing that is said about it.
      expect(r.err.includes(pass)).toBe(false);
      const loader = await run('loader', '--hub', 'ws://localhost:9000');
      expect(loader.out).toContain(`ReinsTab.start({"hub":"ws://localhost:9000/","pass":"${pass}"})`);
      expect(asked.map((x) => x.hub)).toEqual(['ws://127.0.0.1:7346/', 'ws://localhost:9000/']);
      // A key file that is named goes to whatever makes the pass.
      await run('paste', '--paste-key-file', 'C:/keys/paste-key');
      expect(asked.at(-1)).toEqual({ hub: 'ws://127.0.0.1:7346/', keyFile: 'C:/keys/paste-key' });
      // Left out when asked, and for what is kept longer than a pass lasts: nothing is even made.
      asked.length = 0;
      const none = await run('paste', '--no-pass');
      expect(none.out.endsWith(';ReinsTab.start();\n')).toBe(true);
      expect(none.err).toContain('It carries no pass: --no-pass was given.');
      const tag = await run('loader', '--tag');
      expect(tag.out).not.toContain('pass');
      expect(tag.err).toContain('a tag outlives a pass');
      const mark = await run('loader', '--bookmarklet');
      expect(decodeURIComponent(mark.out)).not.toContain('pass');
      expect(mark.err).toContain('a bookmark outlives a pass');
      expect(asked).toEqual([]);
      const both = await run('paste', '--no-pass', '--paste-key-file', 'x');
      expect([both.code, both.out]).toEqual([2, '']);
    } finally {
      passAnswer = { why: 'no hub has announced itself for the test' };
    }
  });

  it('without a pass it says why, and both ways to have the hub admit the page', async () => {
    const r = await run('paste');
    expect(r.out.endsWith(';ReinsTab.start();\n')).toBe(true);
    expect(r.err).toContain('It carries no pass: no hub has announced itself for the test.');
    expect(r.err).toContain('up --allow-paste');
    expect(r.err).toContain('up --allow-origin');
  });

  it('loader: pinned to the build by default, for the address serve gives it unless another is named', async () => {
    const sri = integrity(`/* reins-tab.min.js */${BUNDLE}`);
    const r = await run('loader');
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${loaderCode({ src: 'http://127.0.0.1:7347/reins-tab.js', integrity: sri })}\n`);
    expect(r.err).toContain('run "reins-tab serve" for it to be there');
    expect(r.err).toContain('pinned to this build');
    const hosted = await run('loader', '--src', 'https://cdn.example/reins-tab.js', '--tag');
    expect(hosted.out).toBe(`${loaderTag({ src: 'https://cdn.example/reins-tab.js', integrity: sri })}\n`);
    expect(hosted.err).not.toContain('reins-tab serve');
    const loose = await run('loader', '--no-integrity', '--bookmarklet');
    expect(loose.out).toBe(`${bookmarklet(loaderCode({ src: 'http://127.0.0.1:7347/reins-tab.js' }))}\n`);
    expect(loose.err).toContain('NOT pinned');
    const bad = await run('loader', '--src', 'javascript:alert(1)');
    expect([bad.code, bad.out]).toEqual([1, '']);
  });

  it('serve: prints a loader for the address it listens on, and stops when told', async () => {
    // Port 0 is not one a person names, but it is one that is free.
    const r = await run('serve', '--port', '0');
    expect(r.code).toBe(0);
    const m = /s\.src="(http:\/\/127\.0\.0\.1:\d+\/reins-tab\.js)"/.exec(r.out);
    expect(m, r.out).not.toBeNull();
    expect(r.out).toContain(integrity(`/* reins-tab.min.js */${BUNDLE}`));
    expect(r.err).toContain(`serving the page code at ${m![1]}`);
    // It has stopped: nothing answers there any more.
    await expect(get(m![1]!)).rejects.toThrow();
  });

  it('extension: prints the folder, copies it where asked, and does not write into a folder that holds something else', async () => {
    extension = undefined;
    const none = await run('extension');
    expect([none.code, none.out]).toEqual([1, '']);
    expect(none.err).toContain('build the package');

    const tmp = mkdtempSync(join(tmpdir(), 'reins-tab-test-'));
    dirs.push(tmp);
    extension = join(tmp, 'built');
    mkdirSync(join(extension, 'icons'), { recursive: true });
    writeFileSync(join(extension, 'manifest.json'), '{"manifest_version":3}');
    writeFileSync(join(extension, 'icons', '16.png'), 'png');
    const r = await run('extension');
    expect([r.code, r.out]).toEqual([0, `${extension}\n`]);
    expect(r.err).toContain('Load unpacked');
    expect(r.err).toContain('up --allow-extension');

    const to = join(tmp, 'copy');
    const copied = await run('extension', '--copy-to', to);
    expect([copied.code, copied.out]).toEqual([0, `${to}\n`]);
    expect(readFileSync(join(to, 'manifest.json'), 'utf8')).toBe('{"manifest_version":3}');
    expect(readFileSync(join(to, 'icons', '16.png'), 'utf8')).toBe('png');
    // Again into its own copy is fine; into a folder of something else is not.
    expect((await run('extension', '--copy-to', to)).code).toBe(0);
    const busy = join(tmp, 'documents');
    mkdirSync(busy);
    writeFileSync(join(busy, 'thesis.txt'), 'mine');
    const refused = await run('extension', '--copy-to', busy);
    expect([refused.code, refused.out]).toEqual([1, '']);
    expect(refused.err).toContain('is not empty and holds no extension');
    expect(readFileSync(join(busy, 'thesis.txt'), 'utf8')).toBe('mine');
  });
});
