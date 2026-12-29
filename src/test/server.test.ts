import * as assert from 'assert';
import * as http from 'http';
import { AddressInfo } from 'net';
import { AWClient } from '../../aw-client-js/src/aw-client';
import { DEFAULT_SERVER_URL, applyAuthorization, connectErrorMessage, resolveServer } from '../server';

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

describe('server target', () => {
    it('uses the default when unset', () => {
        assert.deepStrictEqual(resolveServer('', '', ''), { baseURL: DEFAULT_SERVER_URL });
        assert.deepStrictEqual(resolveServer(undefined, undefined, undefined), { baseURL: DEFAULT_SERVER_URL });
    });

    it('trims and strips trailing slashes', () => {
        assert.strictEqual(resolveServer('  http://example.com:5601/// ', '', '').baseURL, 'http://example.com:5601');
    });

    it('sends Basic Auth as a header and keeps credentials out of the URL', () => {
        assert.deepStrictEqual(resolveServer('http://example.com:5601', 'user', 'pass'), {
            baseURL: 'http://example.com:5601',
            authorization: basic('user', 'pass'),
        });
    });

    it('encodes special characters in the header without percent-escaping', () => {
        assert.strictEqual(
            resolveServer('http://example.com', 'user@x', 'p:ss/word').authorization,
            basic('user@x', 'p:ss/word')
        );
    });

    it('ignores incomplete credentials', () => {
        assert.deepStrictEqual(resolveServer('http://example.com', 'user', ''), { baseURL: 'http://example.com' });
        assert.deepStrictEqual(resolveServer('http://example.com', '', 'pass'), { baseURL: 'http://example.com' });
    });

    it('moves credentials typed into serverUrl into the header', () => {
        assert.deepStrictEqual(resolveServer('http://u%40x:p%3Ass@example.com:5601/', '', ''), {
            baseURL: 'http://example.com:5601',
            authorization: basic('u@x', 'p:ss'),
        });
    });

    it('keeps malformed percent escapes out of the request URL', () => {
        assert.deepStrictEqual(resolveServer('http://u%zz:p%zz@example.com', '', ''), {
            baseURL: 'http://example.com',
            authorization: basic('u%zz', 'p%zz'),
        });
    });

    it('prefers the dedicated settings over serverUrl userinfo', () => {
        const target = resolveServer('http://old:old@example.com', 'user', 'pass');
        assert.strictEqual(target.baseURL, 'http://example.com');
        assert.strictEqual(target.authorization, basic('user', 'pass'));
    });

    it('sends the API key as a Bearer token, instead of Basic Auth', () => {
        const bearer = { baseURL: DEFAULT_SERVER_URL, authorization: 'Bearer k3y' };
        assert.deepStrictEqual(resolveServer('', '', '', ' k3y\n'), bearer);
        assert.deepStrictEqual(resolveServer('', 'user', 'pass', 'k3y'), bearer);
        assert.deepStrictEqual(resolveServer('', '', '', '  '), { baseURL: DEFAULT_SERVER_URL });
        assert.strictEqual(resolveServer('', '', '', 'k\n€3y').authorization, 'Bearer k3y');
        // Nothing left of the key: as if none was set.
        assert.strictEqual(resolveServer('', 'user', 'pass', '\u00a0€').authorization, basic('user', 'pass'));
        assert.strictEqual(resolveServer('', '', '', '€€').authorization, undefined);
    });

    it('falls back to the base string for invalid URLs', () => {
        assert.deepStrictEqual(resolveServer('not a url', 'user', 'pass'), { baseURL: 'not a url' });
    });
});

describe('Basic Auth on the wire', () => {
    let server: http.Server;
    let seen: Array<string | undefined>;
    let status: number;
    let challenge: string | undefined;

    beforeEach(async () => {
        seen = [];
        status = 200;
        challenge = undefined;
        server = http.createServer((req, res) => {
            seen.push(req.headers.authorization);
            res.statusCode = status;
            if (challenge) {
                res.setHeader('WWW-Authenticate', challenge);
            }
            res.setHeader('Content-Type', 'application/json');
            res.end('{"hostname":"h","version":"v","testing":false,"device_id":"d"}');
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('real AWClient requests carry the Authorization header', async () => {
        const port = (server.address() as AddressInfo).port;
        const target = resolveServer(`http://127.0.0.1:${port}`, 'user', 'pass');
        const client = new AWClient('test', { baseURL: target.baseURL });
        applyAuthorization(client, target.authorization);
        await client.getInfo();
        assert.deepStrictEqual(seen, [basic('user', 'pass')]);
    });

    it('says that an API key is missing or wrong when the server answers 401', async () => {
        status = 401;
        const client = new AWClient('test', {
            baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        });
        const refused = () =>
            client.ensureBucket('b', 't', 'h').then(
                () => assert.fail('expected a 401'),
                (e: unknown) => e
            );
        const err = await refused();
        assert.match(connectErrorMessage(err, undefined), /asks for an API key.*aw-watcher-vscode\.apiKey/);
        assert.match(connectErrorMessage(err, 'Bearer old'), /does not accept.*aw-watcher-vscode\.apiKey/);
        assert.match(connectErrorMessage(new TypeError('fetch failed'), undefined), /Couldn't connect/);
        challenge = 'Basic realm="nginx"';
        assert.match(connectErrorMessage(await refused(), undefined), /user name and password.*authUser/);
        assert.match(connectErrorMessage(await refused(), 'Bearer k3y'), /Clear.*apiKey.*authUser/);
        assert.doesNotMatch(connectErrorMessage(await refused(), basic('user', 'old')), /apiKey/);
    });

    it('malformed percent escapes still authenticate without leaking into fetch URLs', async () => {
        const port = (server.address() as AddressInfo).port;
        const target = resolveServer(`http://user:p%zz@127.0.0.1:${port}`, '', '');
        const client = new AWClient('test', { baseURL: target.baseURL });
        applyAuthorization(client, target.authorization);
        await client.getInfo();
        assert.deepStrictEqual(seen, [basic('user', 'p%zz')]);
    });

    it('credentials in serverUrl no longer make fetch throw', async () => {
        const port = (server.address() as AddressInfo).port;
        const target = resolveServer(`http://user:pass@127.0.0.1:${port}`, '', '');
        const client = new AWClient('test', { baseURL: target.baseURL });
        applyAuthorization(client, target.authorization);
        await client.getInfo();
        assert.deepStrictEqual(seen, [basic('user', 'pass')]);
    });
});
