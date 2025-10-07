import path from 'path';
import os from 'os';
import express, { Request, Response } from 'express';
import { createServer } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { monitorEventLoopDelay } from 'perf_hooks';
import dayjs from 'dayjs';
import { randomUUID } from 'crypto';
import {
  AnswerMessage,
  ClientDebugEntry,
  ClientLogMessage,
  ClientRole,
  ClientStatsEntry,
  ClientStatsMessage,
  IceCandidateMessage,
  KnownClientRole,
  OfferMessage,
  RegisterMessage,
  SignalMessage,
} from './types';
import { serverLogger } from './logger';

interface SignalClient {
  id: string;
  ws: WebSocket;
  role: ClientRole | null;
  room: string;
  connectedAt: number;
  handshakeStart?: number;
  handshakeCompleted?: number;
  deviceLabel?: string;
  messageCount: number;
  messageWindowStartedAt: number;
}

interface RoomState {
  publisher?: SignalClient;
  viewer?: SignalClient;
  pendingOffer?: {
    sdp: string;
    timestamp: number;
    publisherId: string;
  };
}

const CAPTURE_PORT = Number(process.env.CAPTURE_PORT ?? 4000);
const PLAYBACK_PORT = Number(process.env.PLAYBACK_PORT ?? 4001);
const SIGNALING_PORT = Number(process.env.SIGNALING_PORT ?? 7000);
const DEFAULT_ROOM = 'test-room';
const MESSAGE_RATE_THRESHOLD = 120; // messages per 10 second window
const MEMORY_WARN_THRESHOLD_MB = Number(process.env.MEMORY_WARN_THRESHOLD_MB ?? 500);
const EVENT_LOOP_WARN_THRESHOLD_MS = Number(process.env.EVENT_LOOP_WARN_THRESHOLD_MS ?? 150);

const captureApp = express();
const playbackApp = express();
const signalingApp = express();

const captureStaticPath = path.resolve(__dirname, '../public/capture');
const playbackStaticPath = path.resolve(__dirname, '../public/playback');

captureApp.use(express.static(captureStaticPath));
playbackApp.use(express.static(playbackStaticPath));

captureApp.get('/', (_req: Request, res: Response) => {
  res.sendFile(path.join(captureStaticPath, 'index.html'));
});

playbackApp.get('/', (_req: Request, res: Response) => {
  res.sendFile(path.join(playbackStaticPath, 'index.html'));
});

signalingApp.use(express.json({ limit: '1mb' }));

const serverStartTime = Date.now();

const httpServer = createServer(signalingApp);
const wsServer = new WebSocketServer({ server: httpServer });

const clients = new Map<string, SignalClient>();
const rooms = new Map<string, RoomState>();
const clientDebugLog: ClientDebugEntry[] = [];
const clientStatsLog: ClientStatsEntry[] = [];

function ensureRoom(room: string): RoomState {
  let state = rooms.get(room);
  if (!state) {
    state = {};
    rooms.set(room, state);
  }
  return state;
}

type OutgoingMessage = Record<string, unknown>;

function send(ws: WebSocket, payload: OutgoingMessage): void {
  if (ws.readyState !== WebSocket.OPEN) {
    return;
  }
  ws.send(JSON.stringify(payload));
}

function registerClient(client: SignalClient, message: RegisterMessage): void {
  client.role = message.role;
  client.room = message.room ?? DEFAULT_ROOM;
  if (typeof message.deviceLabel === 'string' && message.deviceLabel.trim().length > 0) {
    client.deviceLabel = message.deviceLabel;
  } else {
    delete client.deviceLabel;
  }
  client.handshakeStart = Date.now();

  const roomState = ensureRoom(client.room);

  if (client.role === 'publisher') {
    if (roomState.publisher && roomState.publisher.id !== client.id) {
      send(roomState.publisher.ws, {
        type: 'server-event',
        event: 'publisher-replaced',
        reason: 'New publisher registered',
      });
      roomState.publisher.ws.close(1011, 'Publisher replaced');
    }
    roomState.publisher = client;
    delete roomState.pendingOffer;
    serverLogger.info('Publisher registered', {
      clientId: client.id,
      room: client.room,
      deviceLabel: client.deviceLabel,
    });
  } else {
    if (roomState.viewer && roomState.viewer.id !== client.id) {
      send(roomState.viewer.ws, {
        type: 'server-event',
        event: 'viewer-replaced',
        reason: 'New viewer registered',
      });
      roomState.viewer.ws.close(1011, 'Viewer replaced');
    }
    roomState.viewer = client;
    serverLogger.info('Viewer registered', {
      clientId: client.id,
      room: client.room,
      deviceLabel: client.deviceLabel,
    });

    if (roomState.pendingOffer) {
      const elapsed = Date.now() - roomState.pendingOffer.timestamp;
      serverLogger.info('Delivering cached offer to viewer', {
        viewerId: client.id,
        publisherId: roomState.pendingOffer.publisherId,
        ageMs: elapsed,
      });
      send(client.ws, {
        type: 'publisher-offer',
        sdp: roomState.pendingOffer.sdp,
      });
      client.handshakeStart = Date.now();
    } else {
      send(client.ws, {
        type: 'awaiting-offer',
        message: 'Waiting for publisher offer',
      });
      if (roomState.publisher) {
        serverLogger.info('Requesting fresh offer for viewer', {
          viewerId: client.id,
          publisherId: roomState.publisher.id,
          room: client.room,
        });
        send(roomState.publisher.ws, {
          type: 'server-event',
          event: 'request-offer',
          reason: 'Viewer awaiting publisher offer',
          viewerId: client.id,
        });
      }
    }
  }

  send(client.ws, {
    type: 'registered',
    clientId: client.id,
    role: client.role,
    room: client.room,
    serverStartTime,
  });
}

function handleOffer(client: SignalClient, message: OfferMessage): void {
  if (client.role !== 'publisher') {
    serverLogger.warn('Received offer from non-publisher client', {
      clientId: client.id,
      role: client.role,
    });
    return;
  }

  const roomState = ensureRoom(client.room);
  roomState.pendingOffer = {
    sdp: message.sdp,
    timestamp: Date.now(),
    publisherId: client.id,
  };
  client.handshakeStart = Date.now();

  if (roomState.viewer) {
    serverLogger.info('Forwarding publisher offer to viewer', {
      publisherId: client.id,
      viewerId: roomState.viewer.id,
    });
    roomState.viewer.handshakeStart = Date.now();
    send(roomState.viewer.ws, {
      type: 'publisher-offer',
      sdp: message.sdp,
    });
  } else {
    serverLogger.info('Stored publisher offer awaiting viewer', {
      publisherId: client.id,
      room: client.room,
    });
  }
}

function handleAnswer(client: SignalClient, message: AnswerMessage): void {
  if (client.role !== 'viewer') {
    serverLogger.warn('Received answer from non-viewer client', {
      clientId: client.id,
      role: client.role,
    });
    return;
  }

  const roomState = rooms.get(client.room);
  if (!roomState?.publisher) {
    serverLogger.warn('Viewer attempted to send answer without active publisher', {
      viewerId: client.id,
      room: client.room,
    });
    return;
  }

  forwardAnswerToPublisher(roomState.publisher, client, message.sdp);
}

function forwardAnswerToPublisher(publisher: SignalClient, viewer: SignalClient, sdp: string): void {
  send(publisher.ws, {
    type: 'viewer-answer',
    sdp,
    viewerId: viewer.id,
  });

  const now = Date.now();
  publisher.handshakeCompleted = now;
  viewer.handshakeCompleted = now;
  const publisherDuration = publisher.handshakeStart ? now - publisher.handshakeStart : undefined;
  const viewerDuration = viewer.handshakeStart ? now - viewer.handshakeStart : undefined;

  const roomState = rooms.get(publisher.room);
  if (roomState?.pendingOffer?.publisherId === publisher.id) {
    delete roomState.pendingOffer;
    serverLogger.debug('Cleared pending offer after viewer answer', {
      publisherId: publisher.id,
      viewerId: viewer.id,
      room: publisher.room,
    });
  }

  serverLogger.info('Viewer answer forwarded to publisher', {
    publisherId: publisher.id,
    viewerId: viewer.id,
    publisherHandshakeMs: publisherDuration,
    viewerHandshakeMs: viewerDuration,
  });
}

function handleIceCandidate(client: SignalClient, message: IceCandidateMessage): void {
  const roomState = rooms.get(client.room);
  if (!roomState) {
    return;
  }

  if (client.role === 'publisher' && roomState.viewer) {
    send(roomState.viewer.ws, {
      type: 'publisher-ice-candidate',
      candidate: message.candidate,
    });
  } else if (client.role === 'viewer' && roomState.publisher) {
    send(roomState.publisher.ws, {
      type: 'viewer-ice-candidate',
      candidate: message.candidate,
    });
  }
}

function storeClientLog(client: SignalClient, message: ClientLogMessage): void {
  const entry: ClientDebugEntry = {
    clientId: client.id,
    role: (client.role ?? 'unregistered') as KnownClientRole,
    timestamp: dayjs().toISOString(),
    level: message.level,
    message: message.message,
  };
  if (message.context) {
    entry.context = message.context;
  }
  clientDebugLog.push(entry);
  if (clientDebugLog.length > 1000) {
    clientDebugLog.shift();
  }
  serverLogger.debug('Client log forwarded', {
    clientId: client.id,
    level: message.level,
    message: message.message,
  });
}

function storeClientStats(client: SignalClient, message: ClientStatsMessage): void {
  const entry: ClientStatsEntry = {
    clientId: client.id,
    role: (client.role ?? 'unregistered') as KnownClientRole,
    timestamp: dayjs().toISOString(),
    stats: message.stats,
  };
  clientStatsLog.push(entry);
  if (clientStatsLog.length > 500) {
    clientStatsLog.shift();
  }
  serverLogger.debug('Client stats snapshot stored', {
    clientId: client.id,
    keys: Object.keys(message.stats),
  });
}

function cleanupClient(client: SignalClient): void {
  const roomState = rooms.get(client.room);
  if (!roomState) {
    return;
  }

  if (roomState.publisher?.id === client.id) {
    delete roomState.publisher;
    delete roomState.pendingOffer;
    if (roomState.viewer) {
      send(roomState.viewer.ws, {
        type: 'publisher-disconnected',
        message: 'Publisher left the room',
      });
    }
    serverLogger.info('Publisher disconnected', { clientId: client.id, room: client.room });
  }

  if (roomState.viewer?.id === client.id) {
    delete roomState.viewer;
    serverLogger.info('Viewer disconnected', { clientId: client.id, room: client.room });
  }

  if (!roomState.publisher && !roomState.viewer) {
    rooms.delete(client.room);
  }
}

wsServer.on('connection', (ws: WebSocket) => {
  const client: SignalClient = {
    id: randomUUID(),
    ws,
    role: null,
    room: DEFAULT_ROOM,
    connectedAt: Date.now(),
    messageCount: 0,
    messageWindowStartedAt: Date.now(),
  };

  clients.set(client.id, client);
  serverLogger.info('WebSocket client connected', { clientId: client.id });

  ws.on('message', (raw) => {
    let message: SignalMessage;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      serverLogger.warn('Failed to parse client message', { clientId: client.id, error: String(error) });
      return;
    }

    const now = Date.now();
    if (now - client.messageWindowStartedAt > 10_000) {
      client.messageCount = 0;
      client.messageWindowStartedAt = now;
    }
    client.messageCount += 1;
    if (client.messageCount > MESSAGE_RATE_THRESHOLD) {
      serverLogger.warn('Client message rate exceeded threshold', {
        clientId: client.id,
        role: client.role,
        messageCount: client.messageCount,
        windowMs: now - client.messageWindowStartedAt,
      });
    }

    switch (message.type) {
      case 'register':
        registerClient(client, message as RegisterMessage);
        break;
      case 'offer':
        handleOffer(client, message as OfferMessage);
        break;
      case 'answer':
        handleAnswer(client, message as AnswerMessage);
        break;
      case 'ice-candidate':
        handleIceCandidate(client, message as IceCandidateMessage);
        break;
      case 'client-log':
        storeClientLog(client, message as ClientLogMessage);
        break;
      case 'client-stats':
        storeClientStats(client, message as ClientStatsMessage);
        break;
      case 'pong':
        break;
      default:
        serverLogger.warn('Unsupported message type received', {
          clientId: client.id,
          type: (message as Record<string, unknown>).type,
        });
    }
  });

  ws.on('close', (code, reason) => {
    cleanupClient(client);
    clients.delete(client.id);
    serverLogger.info('WebSocket client closed', {
      clientId: client.id,
      code,
      reason: reason.toString(),
    });
  });

  ws.on('error', (error) => {
    serverLogger.error('WebSocket error', { clientId: client.id, error: String(error) });
  });
});

let previousCpuUsage = process.cpuUsage();
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

setInterval(() => {
  const currentCpuUsage = process.cpuUsage();
  const userDiff = currentCpuUsage.user - previousCpuUsage.user;
  const systemDiff = currentCpuUsage.system - previousCpuUsage.system;
  previousCpuUsage = currentCpuUsage;

  const userMs = userDiff / 1000;
  const systemMs = systemDiff / 1000;
  const rssMb = process.memoryUsage().rss / (1024 * 1024);
  const eventLoopLagMs = loopDelay.mean / 1_000_000;

  if (rssMb > MEMORY_WARN_THRESHOLD_MB) {
    serverLogger.warn('High memory usage detected', {
      rssMb: rssMb.toFixed(2),
      thresholdMb: MEMORY_WARN_THRESHOLD_MB,
    });
  }

  if (eventLoopLagMs > EVENT_LOOP_WARN_THRESHOLD_MS) {
    serverLogger.warn('Event loop delay exceeds threshold', {
      meanLagMs: eventLoopLagMs.toFixed(2),
      thresholdMs: EVENT_LOOP_WARN_THRESHOLD_MS,
      connectedClients: clients.size,
    });
  }

  serverLogger.debug('Resource usage snapshot', {
    userCpuMs: userMs.toFixed(2),
    systemCpuMs: systemMs.toFixed(2),
    rssMb: rssMb.toFixed(2),
    eventLoopLagMs: eventLoopLagMs.toFixed(2),
  });

  loopDelay.reset();
}, 10_000);

setInterval(() => {
  for (const client of clients.values()) {
    if (client.ws.readyState === WebSocket.OPEN) {
      send(client.ws, { type: 'ping', timestamp: Date.now() });
    }
  }
}, 30_000);

signalingApp.get('/status', (_req: Request, res: Response) => {
  res.json({
    uptimeSeconds: Math.round((Date.now() - serverStartTime) / 1000),
    connectedClients: Array.from(clients.values()).map((client) => ({
      clientId: client.id,
      role: client.role,
      room: client.room,
      connectedAt: client.connectedAt,
      handshakeStart: client.handshakeStart,
      handshakeCompleted: client.handshakeCompleted,
      deviceLabel: client.deviceLabel,
    })),
    rooms: Array.from(rooms.entries()).map(([room, state]) => ({
      room,
      hasPublisher: Boolean(state.publisher),
      hasViewer: Boolean(state.viewer),
      pendingOffer: Boolean(state.pendingOffer),
    })),
  });
});

signalingApp.get('/debug/logs', (req: Request, res: Response) => {
  const rawClientId = req.query.clientId;
  const rawRole = req.query.role;
  const clientIdFilter = typeof rawClientId === 'string' ? rawClientId : undefined;
  const roleFilter = typeof rawRole === 'string' ? rawRole : undefined;

  const filtered = clientDebugLog.filter((entry) => {
    if (clientIdFilter && entry.clientId !== clientIdFilter) {
      return false;
    }
    if (roleFilter && entry.role !== roleFilter) {
      return false;
    }
    return true;
  });
  res.json({ logs: filtered });
});

signalingApp.get('/debug/stats', (req: Request, res: Response) => {
  const rawClientId = req.query.clientId;
  const rawRole = req.query.role;
  const clientIdFilter = typeof rawClientId === 'string' ? rawClientId : undefined;
  const roleFilter = typeof rawRole === 'string' ? rawRole : undefined;

  const filtered = clientStatsLog.filter((entry) => {
    if (clientIdFilter && entry.clientId !== clientIdFilter) {
      return false;
    }
    if (roleFilter && entry.role !== roleFilter) {
      return false;
    }
    return true;
  });
  res.json({ stats: filtered });
});

signalingApp.get('/logs/server', (_req: Request, res: Response) => {
  res.json({ logs: serverLogger.getEntries() });
});

captureApp.listen(CAPTURE_PORT, () => {
  serverLogger.info('Capture endpoint ready', {
    port: CAPTURE_PORT,
    url: `http://localhost:${CAPTURE_PORT}`,
  });
});

playbackApp.listen(PLAYBACK_PORT, () => {
  serverLogger.info('Playback endpoint ready', {
    port: PLAYBACK_PORT,
    url: `http://localhost:${PLAYBACK_PORT}`,
  });
});

httpServer.listen(SIGNALING_PORT, () => {
  const interfaces = os.networkInterfaces();
  const addresses: string[] = [];
  Object.values(interfaces).forEach((iface) => {
    if (!iface) {
      return;
    }
    iface.forEach((addressInfo) => {
      if (addressInfo.family === 'IPv4') {
        addresses.push(addressInfo.address);
      }
    });
  });

  serverLogger.info('Signaling server listening', {
    port: SIGNALING_PORT,
    addresses,
  });
});
