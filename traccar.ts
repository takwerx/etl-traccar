/**
 * Pure helpers for the Traccar ETL: URL and login handling, the HTTP reads and the
 * Traccar device/position to CoT feature mapping. No CloudTAK imports, so the unit tests
 * run without a CloudTAK server.
 *
 * Traccar API: https://www.traccar.org/api-reference/
 *   GET /api/devices    all devices the user may see
 *   GET /api/positions  without parameters: the last known position of each of those devices
 */

export type TraccarDevice = {
    id: number;
    name?: string;
    uniqueId?: string;
    status?: string;
    disabled?: boolean;
    category?: string;
};

export type TraccarPosition = {
    id?: number;
    deviceId: number;
    valid?: boolean;
    fixTime?: string;
    deviceTime?: string;
    serverTime?: string;
    latitude: number;
    longitude: number;
    altitude?: number;
    // knots
    speed?: number;
    course?: number;
    accuracy?: number;
    attributes?: Record<string, unknown>;
};

export type Options = {
    // 0 = never drop a device for age
    maxAgeMinutes: number;
    cotType: string;
    staleSeconds: number;
};

export type Marker = {
    id: string;
    type: 'Feature';
    properties: {
        callsign: string;
        type: string;
        how: string;
        time: string;
        start: string;
        stale: string;
        course?: number;
        // m/s
        speed?: number;
        remarks: string;
        metadata: Record<string, unknown>;
    };
    geometry: {
        type: 'Point';
        coordinates: [number, number] | [number, number, number];
    };
};

export type Skipped = { deviceId: number; reason: string };

export class TraccarError extends Error {}

const KNOTS_TO_MS = 0.514444;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const COT_TYPE_RE = /^[a-z](-[A-Za-z0-9]+)*$/;

/** Turn what the operator typed into a clean base URL, or throw a plain-words error. */
export function normalizeBaseUrl(raw: string): string {
    const text = (raw ?? '').trim();
    if (!text) throw new TraccarError('Traccar URL is empty. Type the address of Traccar, for example https://traccar.example.com');

    let url: URL;
    try {
        url = new URL(text);
    } catch {
        throw new TraccarError('Traccar URL is not a valid address. Use the form https://traccar.example.com');
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new TraccarError('Traccar URL must start with https:// (or http://).');
    }
    if (url.username || url.password) {
        throw new TraccarError('Do not put a login in the Traccar URL. Use the Token or Email and Password fields.');
    }

    let path = url.pathname.replace(/\/+$/, '');
    if (path.endsWith('/api')) path = path.slice(0, -4);
    return `${url.protocol}//${url.host}${path}`;
}

/** Build the Authorization header. A token wins over email and password. */
export function authHeader(token: string | undefined, email: string | undefined, password: string | undefined): string {
    const t = (token ?? '').trim();
    if (t) return `Bearer ${t}`;

    const e = (email ?? '').trim();
    if (e && password) return `Basic ${Buffer.from(`${e}:${password}`, 'utf8').toString('base64')}`;

    throw new TraccarError('No login for Traccar. Fill in Token, or Email and Password.');
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** Read the body but stop at MAX_BODY_BYTES (counted in bytes, also when there is no content-length). */
async function readCapped(res: Response, path: string): Promise<string> {
    if (!res.body) return '';

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new TraccarError(`Traccar answer for ${path} is too large.`);
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/** GET one Traccar API path. The error text never holds the login. */
export async function getJson(
    base: string,
    path: string,
    authorization: string,
    fetchFn: FetchFn = fetch
): Promise<unknown> {
    let res: Response;
    try {
        res = await fetchFn(`${base}${path}`, {
            method: 'GET',
            headers: { 'Authorization': authorization, 'Accept': 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
    } catch (err) {
        const name = err instanceof Error ? err.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') {
            throw new TraccarError(`Traccar did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds (${base}).`);
        }
        const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : (err instanceof Error ? err.message : 'unknown error');
        throw new TraccarError(`Could not reach Traccar at ${base}: ${cause}. If Traccar runs on a private address, the CloudTAK ETL network must be allowed to reach it.`);
    }

    if (res.status === 401 || res.status === 403) {
        throw new TraccarError(`Traccar refused the login (HTTP ${res.status}). Check the Token, or the Email and Password.`);
    }
    if (!res.ok) {
        throw new TraccarError(`Traccar answered HTTP ${res.status} for ${path}.`);
    }

    const length = Number(res.headers.get('content-length') ?? '0');
    if (length > MAX_BODY_BYTES) throw new TraccarError(`Traccar answer for ${path} is too large.`);

    const text = await readCapped(res, path);

    try {
        return JSON.parse(text);
    } catch {
        throw new TraccarError(`Traccar answer for ${path} is not JSON. Is the URL the Traccar address?`);
    }
}

function isRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
    return typeof v === 'number' && Number.isInteger(v);
}

function finite(v: unknown): v is number {
    return typeof v === 'number' && Number.isFinite(v);
}

/** Keep only the list entries that have the fields we need. */
export function parseDevices(raw: unknown): TraccarDevice[] {
    if (!Array.isArray(raw)) throw new TraccarError('Traccar /api/devices did not return a list.');
    const out: TraccarDevice[] = [];
    for (const d of raw) {
        if (!isRecord(d) || !isInt(d.id)) continue;
        out.push({
            id: d.id,
            name: typeof d.name === 'string' ? d.name : undefined,
            uniqueId: typeof d.uniqueId === 'string' ? d.uniqueId : undefined,
            status: typeof d.status === 'string' ? d.status : undefined,
            disabled: d.disabled === true,
            category: typeof d.category === 'string' ? d.category : undefined
        });
    }
    return out;
}

export function parsePositions(raw: unknown): TraccarPosition[] {
    if (!Array.isArray(raw)) throw new TraccarError('Traccar /api/positions did not return a list.');
    const out: TraccarPosition[] = [];
    for (const p of raw) {
        if (!isRecord(p) || !isInt(p.deviceId)) continue;
        out.push({
            id: finite(p.id) ? p.id : undefined,
            deviceId: p.deviceId,
            valid: p.valid !== false,
            fixTime: typeof p.fixTime === 'string' ? p.fixTime : undefined,
            deviceTime: typeof p.deviceTime === 'string' ? p.deviceTime : undefined,
            serverTime: typeof p.serverTime === 'string' ? p.serverTime : undefined,
            latitude: finite(p.latitude) ? p.latitude : Number.NaN,
            longitude: finite(p.longitude) ? p.longitude : Number.NaN,
            altitude: finite(p.altitude) ? p.altitude : undefined,
            speed: finite(p.speed) ? p.speed : undefined,
            course: finite(p.course) ? p.course : undefined,
            accuracy: finite(p.accuracy) ? p.accuracy : undefined,
            attributes: isRecord(p.attributes) ? p.attributes : {}
        });
    }
    return out;
}

/** Device names come from the operator or the tracker: drop control characters, cap the length. */
export function cleanText(value: string | undefined, max: number): string {
    let text = '';
    for (const ch of value ?? '') {
        const code = ch.codePointAt(0) ?? 0;
        const bad = code < 32 || code === 127 || ch === '<' || ch === '>' || ch === '&' || ch === '"';
        text += bad ? ' ' : ch;
    }
    text = text.replaceAll(/\s+/g, ' ').trim();
    return text.slice(0, max);
}

export function isValidCotType(type: string): boolean {
    return COT_TYPE_RE.test(type) && type.startsWith('a-');
}

function parseTime(value: string | undefined): number | null {
    if (!value) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
}

/** Map Traccar devices and their last positions to CoT markers. Bad rows are skipped and reported. */
export function buildMarkers(
    devices: TraccarDevice[],
    positions: TraccarPosition[],
    opts: Options,
    now: Date = new Date()
): { markers: Marker[]; skipped: Skipped[] } {
    const newest = new Map<number, TraccarPosition>();
    for (const p of positions) {
        const prev = newest.get(p.deviceId);
        if (!prev || (parseTime(p.fixTime) ?? 0) >= (parseTime(prev.fixTime) ?? 0)) newest.set(p.deviceId, p);
    }

    const markers: Marker[] = [];
    const skipped: Skipped[] = [];

    for (const device of devices) {
        const skip = (reason: string): void => { skipped.push({ deviceId: device.id, reason }); };

        if (device.disabled) { skip('device is disabled in Traccar'); continue; }

        const pos = newest.get(device.id);
        if (!pos) { skip('no position yet'); continue; }
        if (pos.valid === false) { skip('last position has no GPS fix'); continue; }

        if (!finite(pos.latitude) || !finite(pos.longitude)
            || pos.latitude < -90 || pos.latitude > 90
            || pos.longitude < -180 || pos.longitude > 180) {
            skip('position is outside the map'); continue;
        }

        const fixMs = parseTime(pos.fixTime) ?? parseTime(pos.deviceTime) ?? parseTime(pos.serverTime);
        if (fixMs === null) { skip('position has no time'); continue; }

        const ageMin = (now.getTime() - fixMs) / 60_000;
        if (opts.maxAgeMinutes > 0 && ageMin > opts.maxAgeMinutes) {
            skip(`last position is ${Math.round(ageMin)} minutes old`); continue;
        }

        const callsign = cleanText(device.name, 64) || `Traccar ${device.id}`;
        const time = now.toISOString();
        const fix = new Date(fixMs).toISOString();
        const speedMs = finite(pos.speed) ? pos.speed * KNOTS_TO_MS : undefined;

        const lines = [`Traccar device ${callsign}`, `Status: ${cleanText(device.status, 16) || 'unknown'}`, `Last fix: ${fix}`];
        if (speedMs !== undefined) lines.push(`Speed: ${Math.round(speedMs * 3.6)} km/h`);
        const battery = pos.attributes?.batteryLevel;
        if (finite(battery)) lines.push(`Battery: ${Math.round(battery)}%`);

        const coordinates: Marker['geometry']['coordinates'] = finite(pos.altitude)
            ? [pos.longitude, pos.latitude, pos.altitude]
            : [pos.longitude, pos.latitude];

        markers.push({
            id: `traccar-${device.id}`,
            type: 'Feature',
            properties: {
                callsign,
                type: opts.cotType,
                how: 'm-g',
                time,
                start: fix,
                stale: new Date(now.getTime() + opts.staleSeconds * 1000).toISOString(),
                course: finite(pos.course) ? pos.course : undefined,
                speed: speedMs,
                remarks: lines.join('\n'),
                // Device id (IMEI or phone id) stays out of the CoT on purpose.
                metadata: { source: 'traccar', traccarId: device.id, category: cleanText(device.category, 32) || undefined }
            },
            geometry: { type: 'Point', coordinates }
        });
    }

    return { markers, skipped };
}
