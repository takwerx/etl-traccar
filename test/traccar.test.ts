import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    TraccarError, authHeader, buildMarkers, cleanText, getJson, isValidCotType,
    normalizeBaseUrl, parseDevices, parsePositions
} from '../traccar.js';
import type { Options } from '../traccar.js';

const NOW = new Date('2026-12-14T20:00:00Z');
const OPTS: Options = { maxAgeMinutes: 30, cotType: 'a-f-G-U-C', staleSeconds: 180 };

function pos(over: Record<string, unknown> = {}): Record<string, unknown> {
    return { id: 1, deviceId: 1, valid: true, fixTime: '2026-12-14T19:59:00Z', latitude: 39.5, longitude: -105.1, altitude: 1600, speed: 10, course: 90, attributes: { batteryLevel: 81 }, ...over };
}

function run(devices: unknown[], positions: unknown[], opts: Options = OPTS): ReturnType<typeof buildMarkers> {
    return buildMarkers(parseDevices(devices), parsePositions(positions), opts, NOW);
}

test('normalizeBaseUrl: clean forms', () => {
    assert.equal(normalizeBaseUrl('https://traccar.example.com'), 'https://traccar.example.com');
    assert.equal(normalizeBaseUrl(' https://traccar.example.com/ '), 'https://traccar.example.com');
    assert.equal(normalizeBaseUrl('https://traccar.example.com/api'), 'https://traccar.example.com');
    assert.equal(normalizeBaseUrl('http://10.0.0.5:8082/api/'), 'http://10.0.0.5:8082');
    assert.equal(normalizeBaseUrl('https://example.com/traccar/'), 'https://example.com/traccar');
});

test('normalizeBaseUrl: bad forms', () => {
    for (const bad of ['', '   ', 'traccar.example.com', 'ftp://x.example.com', 'file:///etc/passwd', 'https://user:pw@traccar.example.com', 'javascript:alert(1)']) {
        assert.throws(() => normalizeBaseUrl(bad), TraccarError, bad);
    }
});

test('authHeader: token wins, then email and password, else error', () => {
    assert.equal(authHeader('abc', 'a@b.c', 'pw'), 'Bearer abc');
    assert.equal(authHeader(' abc ', undefined, undefined), 'Bearer abc');
    assert.equal(authHeader('', 'a@b.c', 'pw'), `Basic ${Buffer.from('a@b.c:pw').toString('base64')}`);
    assert.throws(() => authHeader('', '', ''), TraccarError);
    assert.throws(() => authHeader(undefined, 'a@b.c', undefined), TraccarError);
});

test('buildMarkers: one good device', () => {
    const { markers, skipped } = run([{ id: 1, name: 'AJ-PHONE', uniqueId: '356938035643809', status: 'online' }], [pos()]);
    assert.equal(skipped.length, 0);
    assert.equal(markers.length, 1);
    const m = markers[0];
    assert.equal(m.id, 'traccar-1');
    assert.equal(m.properties.callsign, 'AJ-PHONE');
    assert.equal(m.properties.type, 'a-f-G-U-C');
    assert.deepEqual(m.geometry.coordinates, [-105.1, 39.5, 1600]);
    assert.equal(m.properties.course, 90);
    assert.ok(Math.abs((m.properties.speed ?? 0) - 5.14444) < 1e-6);
    assert.equal(m.properties.start, '2026-12-14T19:59:00.000Z');
    assert.equal(m.properties.stale, '2026-12-14T20:03:00.000Z');
    assert.match(m.properties.remarks, /Battery: 81%/);
    assert.match(m.properties.remarks, /Speed: 19 km\/h/);
});

test('buildMarkers: the tracker id never reaches the CoT', () => {
    const { markers } = run([{ id: 1, name: 'T', uniqueId: '356938035643809' }], [pos()]);
    assert.ok(!JSON.stringify(markers).includes('356938035643809'));
});

test('buildMarkers: skips with a reason', () => {
    const devices = [
        { id: 1, name: 'no position' },
        { id: 2, name: 'disabled', disabled: true },
        { id: 3, name: 'no fix' },
        { id: 4, name: 'stale' },
        { id: 5, name: 'bad lat' },
        { id: 6, name: 'bad lon' },
        { id: 7, name: 'no time' },
        { id: 8, name: 'nan' }
    ];
    const positions = [
        pos({ deviceId: 2 }),
        pos({ deviceId: 3, valid: false }),
        pos({ deviceId: 4, fixTime: '2026-12-14T17:00:00Z' }),
        pos({ deviceId: 5, latitude: 91 }),
        pos({ deviceId: 6, longitude: -181 }),
        pos({ deviceId: 7, fixTime: 'not a date' }),
        pos({ deviceId: 8, latitude: 'x' })
    ];
    const { markers, skipped } = run(devices, positions);
    assert.equal(markers.length, 0);
    assert.deepEqual(skipped.map(s => s.deviceId), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.match(skipped[3].reason, /180 minutes old/);
});

test('buildMarkers: 30 minute limit. A stored point from a tracker that was offline is not posted as live', () => {
    const devices = [{ id: 1, name: 'fresh' }, { id: 2, name: 'stored' }];
    const { markers, skipped } = run(devices, [
        pos({ deviceId: 1, fixTime: '2026-12-14T19:31:00Z' }),
        pos({ deviceId: 2, fixTime: '2026-12-14T19:29:00Z' })
    ]);
    assert.deepEqual(markers.map(m => m.id), ['traccar-1']);
    assert.match(skipped[0].reason, /31 minutes old/);
});

test('buildMarkers: MAX_AGE_MINUTES 0 keeps an old position', () => {
    const { markers } = run([{ id: 1, name: 'old' }], [pos({ fixTime: '2026-01-01T00:00:00Z' })], { ...OPTS, maxAgeMinutes: 0 });
    assert.equal(markers.length, 1);
});

test('buildMarkers: offline device with a recent fix still posts', () => {
    const { markers } = run([{ id: 1, name: 'x', status: 'offline' }], [pos()]);
    assert.equal(markers.length, 1);
    assert.match(markers[0].properties.remarks, /Status: offline/);
});

test('buildMarkers: no altitude gives a 2D point; the newest of two positions wins', () => {
    const { markers } = run([{ id: 1, name: 'x' }], [
        pos({ id: 1, fixTime: '2026-12-14T19:50:00Z', latitude: 10, altitude: undefined }),
        pos({ id: 2, fixTime: '2026-12-14T19:55:00Z', latitude: 20, altitude: undefined })
    ]);
    assert.deepEqual(markers[0].geometry.coordinates, [-105.1, 20]);
});

test('buildMarkers: hostile names are cleaned; empty name gets a fallback', () => {
    const { markers } = run([
        { id: 1, name: '<script>alert("x")</script>\u0000\n  AJ & co ' + 'z'.repeat(200) },
        { id: 2, name: '' },
        { id: 3 }
    ], [pos({ deviceId: 1 }), pos({ deviceId: 2 }), pos({ deviceId: 3 })]);
    assert.equal(markers.length, 3);
    assert.ok(markers[0].properties.callsign.length <= 64);
    assert.equal(markers[0].properties.callsign.replaceAll(/[<>&"\p{Cc}]/gu, ''), markers[0].properties.callsign);
    assert.equal(markers[1].properties.callsign, 'Traccar 2');
    assert.equal(markers[2].properties.callsign, 'Traccar 3');
});

test('buildMarkers: a big fleet', () => {
    const devices = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, name: `d${i + 1}` }));
    const positions = devices.map(d => pos({ deviceId: d.id }));
    assert.equal(run(devices, positions).markers.length, 5000);
});

test('parse: junk is refused or dropped', () => {
    assert.throws(() => parseDevices({}), TraccarError);
    assert.throws(() => parsePositions('x'), TraccarError);
    assert.deepEqual(parseDevices([null, 5, { id: 'a' }, { id: 1.5 }, { id: 2 }]).map(d => d.id), [2]);
    assert.deepEqual(parsePositions([null, { deviceId: 'a' }, { deviceId: 2, latitude: 1, longitude: 2 }]).map(p => p.deviceId), [2]);
});

test('cleanText and isValidCotType', () => {
    assert.equal(cleanText(undefined, 10), '');
    assert.equal(cleanText('a\tb', 10), 'a b');
    assert.ok(isValidCotType('a-f-G-U-C'));
    assert.ok(isValidCotType('a-u-G'));
    for (const bad of ['', 'b-m-p-s-p-loc', 'a-', 'a-f-G U', '<a-f-G>', 'a-f-G"x']) assert.ok(!isValidCotType(bad), bad);
});

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

const down: FetchFn = async () => { throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.5:443') }); };
const slow: FetchFn = async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); };

function reply(status: number, body: string, headers: Record<string, string> = {}): FetchFn {
    return async () => new Response(body, { status, headers });
}

test('getJson: good answer, and the login goes in the header only', async () => {
    let seen: { url: string; auth: string | null } = { url: '', auth: null };
    const f: FetchFn = async (url, init) => {
        seen = { url, auth: new Headers(init.headers).get('authorization') };
        return new Response('[{"id":1}]', { status: 200 });
    };
    assert.deepEqual(await getJson('https://t.example.com', '/api/devices', 'Bearer s3cret', f), [{ id: 1 }]);
    assert.equal(seen.url, 'https://t.example.com/api/devices');
    assert.equal(seen.auth, 'Bearer s3cret');
});

test('getJson: 401, 403, 500, not JSON, too large', async () => {
    await assert.rejects(getJson('https://t', '/api/devices', 'Bearer s3cret', reply(401, '')), /refused the login \(HTTP 401\)/);
    await assert.rejects(getJson('https://t', '/api/devices', 'Bearer s3cret', reply(403, '')), /HTTP 403/);
    await assert.rejects(getJson('https://t', '/api/devices', 'Bearer s3cret', reply(500, '')), /HTTP 500/);
    await assert.rejects(getJson('https://t', '/api/devices', 'Bearer s3cret', reply(200, '<html>')), /not JSON/);
    await assert.rejects(getJson('https://t', '/api/devices', 'Bearer s3cret', reply(200, '[]', { 'content-length': String(50 * 1024 * 1024) })), /too large/);
});

test('getJson: body cap counts bytes and works without content-length (chunked)', async () => {
    // 4 million characters of 3 bytes each = 12 MB. A check on characters (4 million) would let it pass.
    const bytes = new TextEncoder().encode('€'.repeat(4_000_000));
    const chunked: FetchFn = async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
            for (let i = 0; i < bytes.length; i += 64 * 1024) controller.enqueue(bytes.subarray(i, i + 64 * 1024));
            controller.close();
        }
    }), { status: 200 });
    await assert.rejects(getJson('https://t', '/api/devices', 'Bearer s3cret', chunked), /too large/);
});

test('getJson: an answer with multi-byte text under the cap still parses', async () => {
    const f: FetchFn = async () => new Response('[{"id":1,"name":"Fjällräven €"}]', { status: 200 });
    assert.deepEqual(await getJson('https://t', '/api/devices', 'Bearer s3cret', f), [{ id: 1, name: 'Fjällräven €' }]);
});

test('getJson: network errors give plain words and never the login', async () => {
    await assert.rejects(getJson('https://t.example.com', '/api/devices', 'Bearer s3cret', down), (err: Error) => {
        assert.match(err.message, /Could not reach Traccar at https:\/\/t.example.com: connect ECONNREFUSED/);
        assert.match(err.message, /private address/);
        assert.ok(!err.message.includes('s3cret'));
        return true;
    });
    await assert.rejects(getJson('https://t', '/api/devices', 'Bearer s3cret', slow), /did not answer/);
});

test('getJson: no error text holds the login', async () => {
    const cases = [reply(401, ''), reply(403, ''), reply(500, ''), reply(200, '<html>'), reply(200, '[]', { 'content-length': String(50 * 1024 * 1024) })];
    for (const f of cases) {
        await assert.rejects(getJson('https://t', '/api/devices', 'Bearer s3cret', f), (err: Error) => {
            assert.ok(err instanceof TraccarError);
            assert.ok(!err.message.includes('s3cret'));
            assert.ok(!err.message.includes('Bearer'));
            return true;
        });
    }
});
