# WebRTC Test Harness

A minimal WebRTC signaling server plus capture and playback clients for device validation. The setup exposes dedicated endpoints for publishing a camera feed and viewing the resulting stream while capturing detailed diagnostics for post-test analysis.

## Prerequisites

- Node.js 16 or later (Node 18+ recommended for latest WebRTC APIs)
- npm

## Installation

```bash
npm install
```

## Running the stack

Open two terminals (or run the commands with a process manager):

1. **Capture endpoint** – serves the publisher page:

   ```bash
   npm run dev # in one terminal, then open http://localhost:4000
   ```

   The `dev` script automatically compiles TypeScript on the fly. For production use build the project and run `npm start`.

2. **Playback endpoint** – served on http://localhost:4001 – no extra command required; the same server process hosts both capture and playback pages.

3. **Signaling & diagnostics** – exposed on port 7000 for WebSocket signaling and REST log access.

Environment variables allow overriding the defaults:

- `CAPTURE_PORT` (default `4000`)
- `PLAYBACK_PORT` (default `4001`)
- `SIGNALING_PORT` (default `7000`)
- `MEMORY_WARN_THRESHOLD_MB` and `EVENT_LOOP_WARN_THRESHOLD_MS` tune health alerts

Example:

```bash
CAPTURE_PORT=8080 PLAYBACK_PORT=8081 SIGNALING_PORT=9000 npm run dev
```

## Endpoint map

| Purpose              | URL (default)           | Description |
| -------------------- | ------------------------ | ----------- |
| Capture UI (publisher) | `http://<host>:4000/`  | Runs on the device under test; obtains the camera stream and initiates the WebRTC session. |
| Playback UI (viewer) | `http://<host>:4001/`   | Plays the incoming stream and displays local diagnostics. |
| Signaling WebSocket  | `ws://<host>:7000/`     | Bidirectional WebSocket used for signaling, logging, and stats submission. |
| REST: server logs    | `http://<host>:7000/logs/server` | Returns recent structured server logs including handshake durations, health warnings, and connection events. |
| REST: client logs    | `http://<host>:7000/debug/logs?clientId=<id>&role=<role>` | Pulls remote console/diagnostic messages sent from devices. |
| REST: client stats   | `http://<host>:7000/debug/stats?clientId=<id>&role=<role>` | Provides captured `getStats()` snapshots for quality analysis. |
| REST: status         | `http://<host>:7000/status` | Lists active clients, their handshake timestamps, and room occupancy. |

## Usage workflow

1. Start the server with `npm run dev` (or `npm run build && npm start`). The console will print URLs for all endpoints.
2. On the device being tested, open the capture URL (`http://<host>:4000`). Adjust the signaling host/port if the server runs on a different machine. Click **Start Capture** to acquire the camera and begin publishing.
3. On a monitoring device/laptop, open the playback URL (`http://<host>:4001`). Enter the same room (default `test-room`) and click **Connect** to view the stream.
4. Inspect live event logs shown on each page for immediate feedback. Both clients stream the same logs and periodic WebRTC statistics back to the server for post-run inspection.
5. After testing, retrieve diagnostics via the REST endpoints. For example:

   ```bash
   curl http://localhost:7000/status | jq
   curl "http://localhost:7000/debug/logs?role=publisher" | jq
   curl "http://localhost:7000/debug/stats?clientId=<client-id>" | jq
   ```

## Screenshots

![Publisher interface](assets/Publisher.jpeg)

![Viewer interface](assets/Viewer.jpeg)

## Logging & diagnostics

- **Handshake timing** – the server records handshake start/completion per client, emitting structured log entries that include the elapsed milliseconds. Clients also report their own measured durations.
- **Resource monitoring** – every 10 seconds the server records CPU, memory, and event-loop latency. Exceeding thresholds triggers `warn` log entries.
- **Remote console capture** – both clients forward notable events (errors, warnings, state changes) via the signaling WebSocket. Logs are persisted in memory (last 1000 entries) and available through `/debug/logs`.
- **Stream quality snapshots** – clients call `RTCPeerConnection.getStats()` every 5 seconds and push summaries (frame rate, packet counters, jitter, bandwidth) to `/debug/stats`.
- **Ping/pong health checks** – the server periodically pings clients and marks message-rate anomalies to help diagnose misbehaving devices.

## Remote debugging tips

- Narrow results using `clientId` (returned during registration) or `role` (`publisher`, `viewer`, `unregistered`).
- The capture UI exposes the current room, signaling host, and connection state to help confirm configuration.
- To dump the entire server log history (up to 1000 entries) use `/logs/server`.

## Validation checklist

- [x] Capture endpoint obtains camera access and sends an SDP offer to the signaling server.
- [x] Playback endpoint receives the offer, responds with an SDP answer, and renders the remote video stream.
- [x] Signaling server relays ICE candidates and handshake messages, logging handshake durations and state changes.
- [x] Resource monitoring detects heavy CPU/memory or event-loop lag and reports warnings.
- [x] Client-side logs and `getStats()` snapshots are retrievable via the REST diagnostics endpoints.

If any checkbox fails during your tests, restart the server with `DEBUG` level logs (`NODE_DEBUG=webrtc npm run dev`) and use `/logs/server` to capture the sequence of events. Adjust STUN/TURN configuration inside the client scripts if your network requires relay traversal.
