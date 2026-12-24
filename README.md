<h1 align='center'>ETL-Traccar</h1>

<p align='center'>CloudTAK ETL that reads a <a href="https://www.traccar.org">Traccar</a> server and posts each device to the map as a CoT marker.</p>

The user picks the channel in CloudTAK, like for every other ETL. This ETL has no CoT sender of its own.

## How it works

Each run (default: every minute) the ETL makes two read-only calls to the Traccar API:

- `GET /api/devices`: the devices the Traccar user may see.
- `GET /api/positions`: the last known position of each of those devices.

Each device with a valid, recent position becomes one marker with the uid `traccar-<Traccar device number>`. The marker moves when the device moves. It holds the device name, speed, course, altitude, battery level (when Traccar has it) and the time of the last fix.

The device id that the tracker reports (for example an IMEI) is not put on the marker.

A device is skipped when it is disabled in Traccar, has no position, has no GPS fix, has a position outside the map, or has a last position older than `MAX_AGE_MINUTES`. Turn on `DEBUG` to see each skipped device in the layer log.

## Settings

| Setting | Meaning |
|---|---|
| `TRACCAR_URL` | Address of Traccar, for example `https://traccar.example.com` |
| `TOKEN` | Traccar access token (Traccar web UI: Account > Token). Use a read-only Traccar user. |
| `EMAIL`, `PASSWORD` | Used only when `TOKEN` is empty. |
| `MAX_AGE_MINUTES` | Default 30. `0` posts every device, however old. |
| `COT_TYPE` | Default `a-f-G-U-C`. |
| `DEBUG` | Print skipped devices in the log. |

Make a separate Traccar user for this ETL. Give it only the devices it must show. A normal (non-admin) user is enough.

## Use it on an infra-TAK box

1. In infra-TAK, open the CloudTAK ETL Runner and install **Traccar**.
2. In CloudTAK, make a connection and a layer with the task `etl-traccar`. Pick your channel.
3. Fill in the settings above. Save.

Notes:

- A layer under the server-wide "connection 0" cannot post CoT in some CloudTAK versions. Put the layer under a real connection.
- ETL containers cannot reach private addresses (10.x, 172.16-31.x, 192.168.x) unless an admin adds the host to the ETL egress allow-list. If `TRACCAR_URL` resolves to a private address, allow-list it.
- Traccar on the same box as CloudTAK does not work. The ETL container cannot reach a service on the console box itself, even when you add its address to the egress allow-list (the error is `EHOSTUNREACH`). Run Traccar on another host, for example a second VM or a cloud server.
- The login is read from the layer settings and sent only to `TRACCAR_URL`. It is never written to the log. Use `https://`: with `http://` the login travels unencrypted.
- Tested with Traccar 6.16. Older versions may work. They are not tested.

## Development

```sh
npm install
npm run lint
npm test      # builds, then runs the unit tests (no CloudTAK or Traccar needed)
```

The mapping and the HTTP code are in `traccar.ts`. The CloudTAK glue is in `task.ts`. To run the task against a local CloudTAK, see the [ETL template](https://github.com/dfpc-coe/etl-template).

## License

MIT. See `LICENSE`.
