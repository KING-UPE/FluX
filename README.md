# FLUX

Peer-to-peer file transfer in the browser. Files move directly between devices over
a WebRTC data channel — nothing is uploaded to a server, and there is no size limit
beyond what the receiving device can store.

- **Auto-discovery** — devices behind the same public IP land in the same room automatically.
- **Join code / QR** — a 5-digit code and QR link connect devices on different networks.
- **Private rooms** — a room that is not auto-discovered, for shared or public networks.
- **Files and folders** — pick them, or drag a whole folder onto a device card; the
  directory structure is preserved.
- **Send to all** — broadcast one selection to every device in the room at once.
- **Survives network drops** — a transfer pauses and carries on after a short Wi-Fi loss
  or a signaling server restart.
- **Uses the speed of the local network** — between computers with Chrome or Edge, files
  from 8 MB travel over up to six connections at once.
- **Shows the route** — each device card says whether files stay on the same network, go
  over the internet or pass through a relay.
- **Saves the best way each browser allows** — straight to disk via the File System
  Access API (Chrome/Edge desktop), otherwise as one ZIP or as separate downloads.
  Existing files are never overwritten.

## Running locally

The app needs two processes: the Next.js front end and the signaling server that
introduces peers to each other.

```bash
npm install && (cd signaling-server && npm install)
```

```bash
npm run dev:all
```

That serves the app on `http://localhost:3000` and signaling on port `3001`.
To run them separately:

```bash
npm run dev
```

```bash
cd signaling-server && node index.js --port 3001
```

### Testing across devices

Open `http://<your computer's IP>:3000` on a phone on the same Wi-Fi. Plain HTTP is
enough for transfers; only saving straight to disk, clipboard access and keeping the
screen awake need HTTPS or `localhost`.

### Tests

```bash
npm test
```

Checks how links are classified and how large files are split up, then starts real signaling server processes and tests
rooms, codes, reconnects, restarts and malformed input. Needs Node 22.18 or newer.

## Configuration

| Variable | Where | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_SIGNALING_URL` | web | Signaling server URL. Defaults to the current hostname on port 3001. |
| `NEXT_PUBLIC_METERED_API_KEY` | web | TURN credentials. Without it only STUN is used, so transfers fail across symmetric NATs and most mobile networks. |
| `NEXT_PUBLIC_SITE_URL` | web | Canonical URL for metadata, share tags and the sitemap. Defaults to `https://flux.upendradasanayaka.com`. |
| `SIGNALING_PORT` / `PORT` | signaling | Listening port. `--port` on the command line wins over both. |
| `FLUX_GRACE_MS` | signaling | How long a dropped device keeps its place. Default 15 seconds. |
| `FLUX_EMPTY_ROOM_MS` | signaling | How long an empty room keeps its code. Default 10 minutes. |

If you change the site's domain, also update the sitemap line in `public/robots.txt`.

The site also has to answer on `lane1.` to `lane6.` in front of its domain, for the extra
connections below. Without those addresses everything works, but large files are slower.

## How it works

1. Both devices connect to the signaling server, which groups them by public IP and
   assigns the room a 5-digit code. WebSocket is tried first, then long polling for
   networks that block it.
2. The devices exchange WebRTC offers, answers and ICE candidates through that server.
   If both offer at once, the one with the higher id wins.
3. Once the data channel opens, the signaling server is out of the loop. The sender
   announces the transfer, the receiver accepts and picks a destination, and the file
   is streamed in 16 KB chunks with backpressure applied via `bufferedAmountLow`.
4. The receiver writes to disk where possible and otherwise collects the data into a ZIP
   or a download. Every file's size is checked before it counts as received.
5. If the direct link drops, ICE is restarted underneath the data channel and the transfer
   continues. After 30 seconds without a link it is reported as failed on both sides.

### Several connections for large files

A browser spends about one processor core per page on WebRTC, and that core is full long
before a good network is. So Flux opens hidden parts of the page (`public/lane.html`) on
`lane1.` to `lane6.`. Each gets its own browser process, thanks to the
`Origin-Agent-Cluster` header, and carries one more connection. They connect through the
main data channel while the receiver decides, so the signaling server is not involved.

The file is cut into numbered 64 KB blocks that travel over whichever connection has room.
The receiver puts them in order and confirms them. A connection that delivers nothing for
two seconds is left out and its blocks are sent again, over the main one if need be.
Phones, other browsers, relayed links and older versions of Flux use one connection.

A device's id is derived from a secret kept in its tab, so it stays the same across
reconnects and server restarts and cannot be claimed by another device.

## Layout

```
src/app/             Next.js routes, metadata, global styles
src/components/      RoomViewer (room + discovery), DeviceCard (per-peer transfers)
src/lib/socket.ts    Signaling client: rooms, reconnects, device identity
src/lib/peerManager.ts   One link per device: who offers, retries, who left
src/lib/webrtc.ts    RTCPeerConnection + data channel wrapper, link recovery
src/lib/fileTransfer.ts  Transfer protocol: FileSender / FileReceiver
src/lib/blocks.ts    Numbered blocks: order, confirmation, sending again
src/lib/lanes.ts     Extra connections in hidden parts of the page (public/lane.*)
src/lib/iceServers.ts    STUN and TURN servers, also when the TURN list is slow
src/lib/connectionPath.ts Tells local, internet and relay links apart
src/lib/zip.ts       Streaming ZIP writer (stored entries, ZIP64)
src/lib/fileUtils.ts     File collection, folder traversal, path sanitizing
src/lib/site.ts      Site URL, name and social links
assets/              Original logo and share artwork
signaling-server/    Standalone socket.io service (deployed separately)
```

## Licence

MIT — see [LICENSE](LICENSE).
