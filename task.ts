import type { Static, TSchema } from '@sinclair/typebox';
import { Type } from '@sinclair/typebox';
import type { Event } from '@tak-ps/etl';
import type { Feature } from '@tak-ps/node-cot'
import ETL, { SchemaType, handler as internal, local, DataFlowType, InvocationType } from '@tak-ps/etl';
import { TraccarError, authHeader, buildMarkers, getJson, isValidCotType, normalizeBaseUrl, parseDevices, parsePositions } from './traccar.js';

/**
 * The Input Schema is the settings form the user fills in CloudTAK.
 * The user picks the channel in CloudTAK like for every other ETL.
 */
const InputSchema = Type.Object({
    'TRACCAR_URL': Type.String({
        description: 'Address of Traccar, for example https://traccar.example.com'
    }),
    'TOKEN': Type.Optional(Type.String({
        description: 'Traccar access token of a read-only user (Traccar: Account > Token). Preferred over Email and Password.'
    })),
    'EMAIL': Type.Optional(Type.String({
        description: 'Traccar login email. Used only when Token is empty.'
    })),
    'PASSWORD': Type.Optional(Type.String({
        description: 'Traccar password. Used only when Token is empty.'
    })),
    'MAX_AGE_MINUTES': Type.Integer({
        default: 30,
        minimum: 0,
        maximum: 10080,
        description: 'Do not post a device whose last position is older than this. 0 posts every device.'
    }),
    'COT_TYPE': Type.String({
        default: 'a-f-G-U-C',
        description: 'CoT type of the markers. Default is a friendly ground unit.'
    }),
    'DEBUG': Type.Boolean({
        default: false,
        description: 'Print skipped devices in logs'
    })
});

const OutputSchema = Type.Object({
    traccarId: Type.Optional(Type.Integer({ description: 'Traccar device number' })),
    source: Type.Optional(Type.String()),
    category: Type.Optional(Type.String())
});

// A marker stays on the map about 3 poll rounds after the last update.
const STALE_SECONDS = 180;

export default class Task extends ETL {
    static name = 'etl-traccar'
    static flow = [ DataFlowType.Incoming ];
    static invocation = [ InvocationType.Schedule ];

    async schema(
        type: SchemaType = SchemaType.Input,
        flow: DataFlowType = DataFlowType.Incoming
    ): Promise<TSchema> {
        if (flow !== DataFlowType.Incoming) return Type.Object({});

        return type === SchemaType.Input ? InputSchema : OutputSchema;
    }

    async control(): Promise<void> {
        const env = await this.env(InputSchema);

        try {
            const base = normalizeBaseUrl(env.TRACCAR_URL);
            const cotType = env.COT_TYPE.trim();
            if (!isValidCotType(cotType)) {
                throw new TraccarError(`COT_TYPE "${cotType.slice(0, 32)}" is not a CoT atom type. Use a value like a-f-G-U-C.`);
            }
            const auth = authHeader(env.TOKEN, env.EMAIL, env.PASSWORD);

            if (base.startsWith('http:')) {
                console.warn('ok - Traccar URL uses http: the login is not encrypted on the way. Use https if you can.');
            }

            const devices = parseDevices(await getJson(base, '/api/devices', auth));
            const positions = parsePositions(await getJson(base, '/api/positions', auth));

            const { markers, skipped } = buildMarkers(devices, positions, {
                maxAgeMinutes: env.MAX_AGE_MINUTES,
                cotType,
                staleSeconds: STALE_SECONDS
            });

            console.log(`ok - Traccar: ${devices.length} devices, ${positions.length} positions, ${markers.length} posted, ${skipped.length} skipped`);
            if (env.DEBUG) {
                for (const s of skipped) console.log(`ok - skipped device ${s.deviceId}: ${s.reason}`);
            }

            const fc: Static<typeof Feature.InputFeatureCollection> = {
                type: 'FeatureCollection',
                features: markers
            }

            await this.submit(fc);
        } catch (err) {
            // Plain words for the layer log. TraccarError never holds the login.
            if (err instanceof TraccarError) {
                console.error(`not ok - ${err.message}`);
            }
            throw err;
        }
    }
}

await local(await Task.init(import.meta.url), import.meta.url);
export async function handler(event: Event = {}): ReturnType<typeof internal> {
    return internal(new Task(import.meta.url), event);
}
