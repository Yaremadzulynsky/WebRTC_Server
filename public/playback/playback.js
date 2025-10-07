const connectBtn = document.getElementById('connect');
const disconnectBtn = document.getElementById('disconnect');
const roomInput = document.getElementById('room');
const signalingHostInput = document.getElementById('signaling-host');
const signalingPortInput = document.getElementById('signaling-port');
const connectionStateEl = document.getElementById('connection-state');
const eventLog = document.getElementById('eventLog');
const remoteVideosContainer = document.getElementById('remoteVideos');

let ws;
let peerConnection;
let statsInterval;
let handshakeStartedAt = null;
let viewerChoking = false;
let lastViewerStatsLogAt = 0;
let nextVariantIndex = 0;
const pendingLogQueue = [];
const videoElements = new Map();
const trackVariantMap = new Map();
const variantStatsState = new Map();

const defaultRoom = 'test-room';
roomInput.value = defaultRoom;

const STATS_INTERVAL_MS = 3000;
const STATS_LOG_INTERVAL_MS = 10_000;
const VARIANT_DEFINITIONS = [
  { id: 'variant-1', label: 'Variant 1' },
  { id: 'variant-2', label: 'Variant 2' },
  { id: 'variant-3', label: 'Variant 3' },
  { id: 'variant-4', label: 'Variant 4' },
  { id: 'variant-5', label: 'Variant 5' },
  { id: 'variant-6', label: 'Variant 6' },
];
const variantLookup = new Map(VARIANT_DEFINITIONS.map((variant) => [variant.id, variant]));

function logEvent(message, context = {}) {
  const contextText = Object.keys(context).length ? ' ' + JSON.stringify(context) : '';
  const payload = `${new Date().toLocaleTimeString()} | ${message}${contextText}`;
  eventLog.textContent = `${payload}\n${eventLog.textContent}`.slice(0, 4000);
  sendDebugLog('info', message, context);
}

function sendDebugLog(level, message, context = {}) {
  const entry = { type: 'client-log', level, message, context };
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(entry));
  } else {
    pendingLogQueue.push(entry);
  }
}

function formatBitrate(bps) {
  if (typeof bps !== 'number' || !Number.isFinite(bps) || bps <= 0) {
    return '0 bps';
  }
  if (bps >= 1_000_000) {
    return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  }
  if (bps >= 1_000) {
    return `${(bps / 1_000).toFixed(1)} Kbps`;
  }
  return `${Math.round(bps)} bps`;
}

function formatPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '0%';
  }
  return `${(value * 100).toFixed(1)}%`;
}

function flushPendingLogs() {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return;
  }
  while (pendingLogQueue.length) {
    ws.send(JSON.stringify(pendingLogQueue.shift()));
  }
}

function sendClientStats(data) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return;
  }
  ws.send(
    JSON.stringify({
      type: 'client-stats',
      role: 'viewer',
      stats: data,
    })
  );
}

function maybeLogViewerStats(metrics) {
  const now = Date.now();
  if (now - lastViewerStatsLogAt < STATS_LOG_INTERVAL_MS) {
    return;
  }
  lastViewerStatsLogAt = now;

  if (metrics?.variants?.length) {
    const summary = metrics.variants
      .map((variant) => {
        const inbound = formatBitrate(variant.inboundBitrate ?? 0);
        const loss = formatPercent(variant.packetLossRate ?? 0);
        const fps = variant.frameRate ?? 'n/a';
        return `${variant.label}: ${inbound} fps=${fps} loss=${loss}`;
      })
      .join(' | ');

    logEvent(`Viewer stats: ${summary}`, {
      variants: metrics.variants,
      overall: metrics.overall,
    });
    return;
  }

  const message =
    `Viewer stats: inbound=${formatBitrate(metrics.inboundBitrate)} ` +
    `fps=${metrics.frameRate ?? 'n/a'} ` +
    `loss=${formatPercent(metrics.packetLossRate ?? 0)} ` +
    `jitter=${Math.round((metrics.jitter ?? 0) * 1000)}ms ` +
    `decode=${metrics.decodeTimePerFrame ? `${Math.round(metrics.decodeTimePerFrame * 1000)}ms` : 'n/a'} ` +
    `choking=${metrics.choking ? 'yes' : 'no'}`;

  logEvent(message, {
    inboundBitrate: metrics.inboundBitrate,
    frameRate: metrics.frameRate,
    packetLossRate: metrics.packetLossRate,
    jitterSeconds: metrics.jitter,
    decodedFrames: metrics.decodedFrames,
    decodeTimePerFrame: metrics.decodeTimePerFrame,
    choking: metrics.choking,
  });
}

function getVariantState(variantId) {
  if (!variantStatsState.has(variantId)) {
    variantStatsState.set(variantId, {
      lastInbound: null,
      lastTrack: null,
      lastBitrateBps: null,
      lastJitterMs: 0,
      freezeSampleStreak: 0,
      warnings: {
        jitter: false,
        bitrate: false,
        freeze: false,
        decode: false,
        packetLoss: false,
      },
      choking: false,
    });
  }
  return variantStatsState.get(variantId);
}

function ensureRemoteVideoElement(variant) {
  if (videoElements.has(variant.id)) {
    return videoElements.get(variant.id);
  }
  const wrapper = document.createElement('div');
  wrapper.className = 'video-card';
  const label = document.createElement('div');
  label.className = 'video-label';
  label.textContent = variant.label;
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.controls = true;
  video.dataset.variantId = variant.id;
  wrapper.appendChild(label);
  wrapper.appendChild(video);
  remoteVideosContainer.appendChild(wrapper);
  const elementInfo = { video, wrapper, label };
  videoElements.set(variant.id, elementInfo);
  return elementInfo;
}

function assignVariantForTrack({ track, transceiver, streams }) {
  const midKey = transceiver?.mid ? `mid:${transceiver.mid}` : null;
  const streamKeys = (streams ?? []).map((stream) => `stream:${stream.id}`);
  const existingId =
    trackVariantMap.get(track.id) ||
    (midKey ? trackVariantMap.get(midKey) : undefined) ||
    streamKeys.map((key) => trackVariantMap.get(key)).find(Boolean);
  if (existingId) {
    return variantLookup.get(existingId) ?? { id: existingId, label: existingId };
  }
  const variant = VARIANT_DEFINITIONS[nextVariantIndex] ?? {
    id: `variant-${nextVariantIndex + 1}`,
    label: `Variant ${nextVariantIndex + 1}`,
  };
  trackVariantMap.set(track.id, variant.id);
  if (midKey) {
    trackVariantMap.set(midKey, variant.id);
  }
  streamKeys.forEach((key) => trackVariantMap.set(key, variant.id));
  nextVariantIndex += 1;
  if (!variantLookup.has(variant.id)) {
    variantLookup.set(variant.id, variant);
  }
  return variant;
}

function clearRemoteVideos() {
  videoElements.forEach(({ video, wrapper }) => {
    try {
      video.pause();
    } catch (error) {
      sendDebugLog('debug', 'Unable to pause remote video', { error: String(error) });
    }
    video.srcObject = null;
    wrapper.remove();
  });
  videoElements.clear();
  trackVariantMap.clear();
  nextVariantIndex = 0;
  variantStatsState.clear();
}

function getSignalingAddress() {
  const host = signalingHostInput.value.trim() || window.location.hostname;
  const port = Number(signalingPortInput.value) || 7000;
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${protocol}://${host}:${port}`;
}

function updateConnectionState(state) {
  connectionStateEl.textContent = state;
}

function stopStatsLoop() {
  if (statsInterval) {
    clearInterval(statsInterval);
    statsInterval = undefined;
  }
  resetStatsTracking();
}

function resetStatsTracking() {
  viewerChoking = false;
  lastViewerStatsLogAt = 0;
  variantStatsState.clear();
}

async function startStatsLoop() {
  stopStatsLoop();
  resetStatsTracking();

  if (!peerConnection) {
    return;
  }

  statsInterval = setInterval(async () => {
    if (!peerConnection) {
      return;
    }

    try {
      const statsReport = await peerConnection.getStats(null);
      const statsMap = new Map();
      statsReport.forEach((entry) => {
        statsMap.set(entry.id, entry);
      });

      const variants = [];
      let totalInboundBitrate = 0;
      let worstFrameRate = Number.POSITIVE_INFINITY;
      let worstPacketLoss = 0;
      let maxJitter = 0;
      let maxDecodeTime = 0;
      const previouslyChoking = viewerChoking;

      statsReport.forEach((entry) => {
        if (entry.type !== 'inbound-rtp' || entry.kind !== 'video' || entry.isRemote) {
          return;
        }

        const trackEntry = entry.trackId ? statsMap.get(entry.trackId) : undefined;
        const trackIdentifier = trackEntry?.trackIdentifier;
        const midVariant = entry.mid ? trackVariantMap.get(`mid:${entry.mid}`) : undefined;
        const trackVariant = trackIdentifier ? trackVariantMap.get(trackIdentifier) : undefined;
        const variantId = midVariant || trackVariant;

        if (!variantId) {
          return;
        }

        const variantInfo = variantLookup.get(variantId) ?? { id: variantId, label: variantId };
        const state = getVariantState(variantId);

        const previousInbound = state.lastInbound;
        let inboundBitrate = 0;
        if (previousInbound) {
          const bytesDelta = entry.bytesReceived - previousInbound.bytesReceived;
          const timeDelta = (entry.timestamp - previousInbound.timestamp) / 1000;
          inboundBitrate = timeDelta > 0 ? Math.round((bytesDelta * 8) / timeDelta) : 0;
        }
        state.lastInbound = entry;
        totalInboundBitrate += inboundBitrate;

        let packetLossRate = 0;
        if (previousInbound) {
          const packetsReceivedDelta =
            (entry.packetsReceived ?? 0) - (previousInbound.packetsReceived ?? 0);
          const packetsLostDelta =
            (entry.packetsLost ?? 0) - (previousInbound.packetsLost ?? 0);
          const totalPackets = packetsReceivedDelta + packetsLostDelta;
          packetLossRate = totalPackets > 0 ? packetsLostDelta / totalPackets : 0;
        }

        const jitterSeconds = entry.jitter ?? 0;
        const jitterMs = jitterSeconds * 1000;
        maxJitter = Math.max(maxJitter, jitterMs);

        let frameRate = null;
        let decodedFrames = trackEntry?.framesDecoded ?? null;
        const previousTrack = state.lastTrack;
        if (typeof trackEntry?.framesPerSecond === 'number') {
          frameRate = trackEntry.framesPerSecond;
        } else if (typeof entry.framesPerSecond === 'number') {
          frameRate = entry.framesPerSecond;
        } else if (previousTrack) {
          const framesDelta =
            (trackEntry?.framesDecoded ?? 0) - (previousTrack.framesDecoded ?? 0);
          const timeDelta = trackEntry && previousTrack ? (trackEntry.timestamp - previousTrack.timestamp) / 1000 : 0;
          frameRate = timeDelta > 0 ? framesDelta / timeDelta : null;
        }

        let decodeTimePerFrame = null;
        if (
          trackEntry?.totalDecodeTime !== undefined &&
          previousTrack?.totalDecodeTime !== undefined
        ) {
          const decodeTimeDelta = trackEntry.totalDecodeTime - previousTrack.totalDecodeTime;
          const framesDelta =
            (trackEntry.framesDecoded ?? 0) - (previousTrack.framesDecoded ?? 0);
          if (framesDelta > 0 && decodeTimeDelta >= 0) {
            decodeTimePerFrame = decodeTimeDelta / framesDelta;
          }
        }
        if (decodeTimePerFrame !== null) {
          maxDecodeTime = Math.max(maxDecodeTime, decodeTimePerFrame * 1000);
        }

        if (decodedFrames !== null && previousTrack?.framesDecoded !== undefined) {
          const framesDelta = decodedFrames - previousTrack.framesDecoded;
          if (framesDelta === 0) {
            state.freezeSampleStreak += 1;
          } else {
            state.freezeSampleStreak = 0;
          }
        }

        state.lastTrack = trackEntry;

        if (frameRate !== null && frameRate < worstFrameRate) {
          worstFrameRate = frameRate;
        }
        if (packetLossRate > worstPacketLoss) {
          worstPacketLoss = packetLossRate;
        }

        const chokingNow =
          (typeof frameRate === 'number' && frameRate > 0 && frameRate < 15) || packetLossRate > 0.05;
        if (chokingNow && !state.choking) {
          state.choking = true;
          logEvent('Client choking', {
            variant: variantInfo.label,
            frameRate,
            packetLossRate,
            inboundBitrate,
          });
        } else if (
          state.choking &&
          !chokingNow &&
          (typeof frameRate !== 'number' || frameRate >= 20) &&
          packetLossRate < 0.02
        ) {
          state.choking = false;
          logEvent('Variant recovered', {
            variant: variantInfo.label,
            frameRate,
            packetLossRate,
            inboundBitrate,
          });
        }

        if (
          jitterMs > 75 &&
          (!state.warnings.jitter || jitterMs - state.lastJitterMs > 15)
        ) {
          state.warnings.jitter = true;
          logEvent('High jitter detected', { variant: variantInfo.label, jitterMs });
        } else if (state.warnings.jitter && jitterMs < 40) {
          state.warnings.jitter = false;
        }

        const previousBitrate = state.lastBitrateBps;
        if (
          previousBitrate !== null &&
          inboundBitrate > 0 &&
          inboundBitrate < previousBitrate * 0.6 &&
          !state.warnings.bitrate
        ) {
          state.warnings.bitrate = true;
          logEvent('Inbound bitrate drop detected', {
            variant: variantInfo.label,
            previous: previousBitrate,
            current: inboundBitrate,
          });
        } else if (state.warnings.bitrate && previousBitrate && inboundBitrate > previousBitrate * 0.9) {
          state.warnings.bitrate = false;
        }

        if (state.freezeSampleStreak >= 2 && !state.warnings.freeze) {
          state.warnings.freeze = true;
          logEvent('Playback freeze detected', {
            variant: variantInfo.label,
            decodedFrames,
          });
        } else if (state.warnings.freeze && state.freezeSampleStreak === 0) {
          state.warnings.freeze = false;
        }

        if (decodeTimePerFrame !== null) {
          const decodeTimeMs = decodeTimePerFrame * 1000;
          if (decodeTimeMs > 80 && !state.warnings.decode) {
            state.warnings.decode = true;
            logEvent('Large decode time observed', {
              variant: variantInfo.label,
              decodeTimeMs: Math.round(decodeTimeMs),
            });
          } else if (state.warnings.decode && decodeTimeMs < 50) {
            state.warnings.decode = false;
          }
        }

        if (!chokingNow && packetLossRate > 0.02) {
          if (!state.warnings.packetLoss) {
            state.warnings.packetLoss = true;
            logEvent('Packet loss increasing', {
              variant: variantInfo.label,
              packetLossRate,
            });
          }
        } else if (state.warnings.packetLoss && packetLossRate < 0.015) {
          state.warnings.packetLoss = false;
        }

        state.lastBitrateBps = inboundBitrate;
        state.lastJitterMs = jitterMs;

        variants.push({
          id: variantInfo.id,
          label: variantInfo.label,
          inboundBitrate,
          packetLossRate,
          frameRate,
          jitter: jitterSeconds,
          decodedFrames,
          decodeTimePerFrame,
          choking: state.choking,
        });
      });

      if (!variants.length) {
        return;
      }

      viewerChoking = variants.some((variant) => variant.choking);

      if (!viewerChoking && previouslyChoking) {
        logEvent('Viewer recovered', {
          worstFrameRate: Number.isFinite(worstFrameRate) ? worstFrameRate : null,
          worstPacketLoss,
          totalInboundBitrate,
        });
      }

      const statsPayload = {
        timestamp: Date.now(),
        variants,
        overall: {
          totalInboundBitrate,
          worstFrameRate: Number.isFinite(worstFrameRate) ? worstFrameRate : null,
          worstPacketLoss,
          maxJitterMs: maxJitter,
          maxDecodeTimeMs: maxDecodeTime,
          choking: viewerChoking,
        },
      };

      sendClientStats(statsPayload);
      maybeLogViewerStats(statsPayload);
    } catch (error) {
      sendDebugLog('warn', 'Failed to gather viewer stats', { error: String(error) });
    }
  }, STATS_INTERVAL_MS);
}

function stopViewer() {
  stopStatsLoop();
  clearRemoteVideos();
  if (peerConnection) {
    peerConnection.close();
    peerConnection = undefined;
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.close();
  }
  ws = undefined;
  updateConnectionState('stopped');
  connectBtn.disabled = false;
  disconnectBtn.disabled = true;
  logEvent('Viewer disconnected');
}

async function createPeerConnection() {
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  });

  clearRemoteVideos();

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      ws?.send(JSON.stringify({ type: 'ice-candidate', candidate: event.candidate }));
    }
  };

  pc.ontrack = (event) => {
    const variant = assignVariantForTrack({
      track: event.track,
      transceiver: event.transceiver,
      streams: event.streams,
    });
    const elementInfo = ensureRemoteVideoElement(variant);
    const existingStream = elementInfo.video.srcObject;
    const incomingStream = event.streams[0] ?? new MediaStream([event.track]);
    if (existingStream !== incomingStream) {
      elementInfo.video.srcObject = incomingStream;
    }
    if (!event.streams.length) {
      // Ensure the track remains visible if no stream was provided.
      elementInfo.video.srcObject = new MediaStream([event.track]);
    }
  };

  pc.onconnectionstatechange = () => {
    updateConnectionState(pc.connectionState);
    sendDebugLog('info', 'Viewer connection state changed', { state: pc.connectionState });
  };

  peerConnection = pc;
  await startStatsLoop();
  return pc;
}

async function handlePublisherOffer(message) {
  handshakeStartedAt = performance.now();
  try {
    if (peerConnection) {
      stopStatsLoop();
      peerConnection.close();
      peerConnection = undefined;
    }
    const pc = await createPeerConnection();
    const offer = new RTCSessionDescription({ type: 'offer', sdp: message.sdp });
    await pc.setRemoteDescription(offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    ws?.send(
      JSON.stringify({
        type: 'answer',
        sdp: pc.localDescription?.sdp,
      })
    );
    const elapsed = handshakeStartedAt ? Math.round(performance.now() - handshakeStartedAt) : null;
    logEvent('Sent answer to publisher', { handshakeMs: elapsed });
  } catch (error) {
    sendDebugLog('error', 'Failed to handle publisher offer', { error: String(error) });
  }
}

function handlePublisherCandidate(candidate) {
  if (!peerConnection) {
    return;
  }
  peerConnection
    .addIceCandidate(new RTCIceCandidate(candidate))
    .catch((error) => sendDebugLog('warn', 'Failed to add publisher candidate', { error: String(error) }));
}

function registerWithServer() {
  const room = roomInput.value.trim() || defaultRoom;
  const deviceLabel = navigator.userAgent;
  const registerMessage = {
    type: 'register',
    role: 'viewer',
    room,
    deviceLabel,
  };
  ws.send(JSON.stringify(registerMessage));
  flushPendingLogs();
  logEvent('Viewer registered with signaling server', { room });
}

function setupWebSocket() {
  const wsUrl = getSignalingAddress();
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    updateConnectionState('connected');
    registerWithServer();
  };

  ws.onmessage = async (event) => {
    const message = JSON.parse(event.data);
    switch (message.type) {
      case 'registered':
        logEvent('Server acknowledged viewer registration', { clientId: message.clientId });
        if (message.pendingOffer) {
          logEvent('Publisher offer already queued, waiting for delivery');
        }
        break;
      case 'publisher-offer':
        logEvent('Received publisher offer');
        handlePublisherOffer(message);
        break;
      case 'publisher-ice-candidate':
        handlePublisherCandidate(message.candidate);
        break;
      case 'publisher-disconnected':
        logEvent('Publisher disconnected', {});
        break;
      case 'awaiting-offer':
        logEvent('Waiting for publisher to provide an offer');
        break;
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
      case 'client-stats':
        // Ignore stats relayed from other clients; handled locally.
        break;
      case 'server-event':
        logEvent(`Server event: ${message.event}`, message);
        break;
      default:
        sendDebugLog('debug', 'Unhandled viewer signaling message', message);
    }
  };

  ws.onerror = (event) => {
    sendDebugLog('error', 'WebSocket error on viewer', { type: event.type });
  };

  ws.onclose = (event) => {
    sendDebugLog('warn', 'Viewer WebSocket closed', { code: event.code, reason: event.reason });
    stopViewer();
  };
}

connectBtn.addEventListener('click', () => {
  connectBtn.disabled = true;
  disconnectBtn.disabled = false;
  setupWebSocket();
});

disconnectBtn.addEventListener('click', () => {
  stopViewer();
});

window.addEventListener('beforeunload', () => {
  stopViewer();
});
