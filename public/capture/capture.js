const startBtn = document.getElementById('start');
const stopBtn = document.getElementById('stop');
const roomInput = document.getElementById('room');
const signalingHostInput = document.getElementById('signaling-host');
const signalingPortInput = document.getElementById('signaling-port');
const connectionStateEl = document.getElementById('connection-state');
const eventLog = document.getElementById('eventLog');
const localVideoEl = document.getElementById('localVideo');

let ws;
let peerConnection;
let localStream;
let statsInterval;
let handshakeStartedAt = null;
let offerInProgress = false;
let bitrateTimer;
let bitrateIndex = 0;
let bitrateFrozen = false;
let viewerReportedChoking = false;
let lastPublisherStatsLogAt = 0;
let clonedTracks = [];
let videoSenders = [];
const pendingLogQueue = [];

const defaultRoom = 'test-room';
roomInput.value = defaultRoom;

const BITRATE_STEP_MULTIPLIERS = [1, 1.5, 2, 3, 4];
const BITRATE_STEP_INTERVAL_MS = 10_000;
const STATS_LOG_INTERVAL_MS = 10_000;
const STREAM_VARIANTS = [
  {
    id: 'variant-1',
    label: 'Variant 1',
    baseBitrate: 400_000,
    maxBitrate: 1_200_000,
    scaleResolutionDownBy: 4,
  },
  {
    id: 'variant-2',
    label: 'Variant 2',
    baseBitrate: 700_000,
    maxBitrate: 1_800_000,
    scaleResolutionDownBy: 3,
  },
  {
    id: 'variant-3',
    label: 'Variant 3',
    baseBitrate: 1_000_000,
    maxBitrate: 2_800_000,
    scaleResolutionDownBy: 2,
  },
  {
    id: 'variant-4',
    label: 'Variant 4',
    baseBitrate: 1_400_000,
    maxBitrate: 4_200_000,
    scaleResolutionDownBy: 1.5,
  },
  {
    id: 'variant-5',
    label: 'Variant 5',
    baseBitrate: 2_000_000,
    maxBitrate: 6_000_000,
    scaleResolutionDownBy: 1.2,
  },
  {
    id: 'variant-6',
    label: 'Variant 6',
    baseBitrate: 3_000_000,
    maxBitrate: 8_000_000,
    scaleResolutionDownBy: 1,
  },
];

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
      role: 'publisher',
      stats: data,
    })
  );
}

function maybeLogPublisherStats(metrics) {
  const now = Date.now();
  if (now - lastPublisherStatsLogAt < STATS_LOG_INTERVAL_MS) {
    return;
  }
  lastPublisherStatsLogAt = now;

  if (metrics?.variants?.length) {
    const summary = metrics.variants
      .map((variant) => {
        const outbound = formatBitrate(variant.outboundBitrate ?? 0);
        const target = formatBitrate(variant.targetBitrate ?? 0);
        const loss = formatPercent(variant.remotePacketLossRate ?? 0);
        const fps = variant.remoteFrameRate ?? 'n/a';
        return `${variant.label}: ${outbound}/${target} loss=${loss} fps=${fps}`;
      })
      .join(' | ');

    logEvent(`Publisher stats [step ${metrics.stepIndex ?? bitrateIndex}]: ${summary}`, {
      bitrateFrozen: metrics.bitrateFrozen,
      variants: metrics.variants,
      overall: metrics.overall,
    });
    return;
  }

  // Backwards compatibility fallback
  const fallbackMessage =
    `Publisher stats: outbound=${formatBitrate(metrics.outboundBitrate)} ` +
    `target=${formatBitrate(metrics.targetBitrate ?? 0)} ` +
    `remoteLoss=${formatPercent(metrics.remotePacketLossRate ?? 0)} ` +
    `fps=${metrics.framesPerSecond ?? 'n/a'} ` +
    `frozen=${metrics.bitrateFrozen ? 'yes' : 'no'}`;

  logEvent(fallbackMessage, {
    outboundBitrate: metrics.outboundBitrate,
    targetBitrate: metrics.targetBitrate,
    remotePacketLossRate: metrics.remotePacketLossRate,
    framesPerSecond: metrics.framesPerSecond,
    bitrateFrozen: metrics.bitrateFrozen,
    roundTripTime: metrics.roundTripTime,
  });
}

function clearBitrateSchedule() {
  if (bitrateTimer) {
    clearInterval(bitrateTimer);
    bitrateTimer = undefined;
  }
}

async function setSenderEncoding(senderInfo, targetBitrate) {
  try {
    const sender = senderInfo.sender;
    const parameters = sender.getParameters() || {};
    if (!parameters.encodings || !parameters.encodings.length) {
      parameters.encodings = [{}];
    }
    const encoding = parameters.encodings[0];
    encoding.active = true;
    encoding.maxBitrate = targetBitrate;
    encoding.maxFramerate = 30;
    if (senderInfo.variant.scaleResolutionDownBy) {
      encoding.scaleResolutionDownBy = senderInfo.variant.scaleResolutionDownBy;
    } else {
      delete encoding.scaleResolutionDownBy;
    }
    await sender.setParameters(parameters);
    senderInfo.currentTargetBitrate = targetBitrate;
  } catch (error) {
    sendDebugLog('error', 'Failed to apply video bitrate', {
      error: String(error),
      variant: senderInfo.variant?.id,
      targetBitrate,
    });
  }
}

async function applyBitrateStepToAll() {
  if (!videoSenders.length) {
    return;
  }
  const multiplier = BITRATE_STEP_MULTIPLIERS[bitrateIndex] ?? BITRATE_STEP_MULTIPLIERS[0];
  const updates = videoSenders.map((senderInfo) => {
    const variant = senderInfo.variant;
    const cappedTarget = Math.min(
      Math.round(variant.baseBitrate * multiplier),
      variant.maxBitrate ?? Number.MAX_SAFE_INTEGER
    );
    return setSenderEncoding(senderInfo, cappedTarget);
  });
  await Promise.all(updates);
  logEvent('Updated video max bitrate targets', {
    stepIndex: bitrateIndex,
    multiplier,
    targets: videoSenders.map((info) => ({
      id: info.variant.id,
      label: info.variant.label,
      targetBitrate: info.currentTargetBitrate,
    })),
  });
}

function resetBitrateState() {
  clearBitrateSchedule();
  bitrateIndex = 0;
  bitrateFrozen = false;
  viewerReportedChoking = false;
  lastPublisherStatsLogAt = 0;
  clonedTracks.forEach((track) => {
    try {
      track.stop();
    } catch (error) {
      sendDebugLog('warn', 'Failed to stop cloned track', { error: String(error) });
    }
  });
  clonedTracks = [];
  videoSenders = [];
}

function scheduleBitrateRamp() {
  if (!peerConnection) {
    return;
  }

  clearBitrateSchedule();
  bitrateIndex = 0;
  bitrateFrozen = false;

  if (!videoSenders.length) {
    return;
  }

  applyBitrateStepToAll().catch((error) => {
    sendDebugLog('error', 'Unable to set initial bitrate', { error: String(error) });
  });

  if (BITRATE_STEP_MULTIPLIERS.length === 1) {
    return;
  }

  bitrateTimer = setInterval(() => {
    if (bitrateFrozen) {
      return;
    }
    if (bitrateIndex >= BITRATE_STEP_MULTIPLIERS.length - 1) {
      clearBitrateSchedule();
      return;
    }
    bitrateIndex += 1;
    applyBitrateStepToAll().catch((error) => {
      sendDebugLog('error', 'Failed to step bitrate', {
        error: String(error),
        stepIndex: bitrateIndex,
      });
    });
  }, BITRATE_STEP_INTERVAL_MS);
}

function freezeBitrateRamp(reason) {
  if (bitrateFrozen) {
    return;
  }
  bitrateFrozen = true;
  clearBitrateSchedule();
  const targets = videoSenders.map((info) => ({
    id: info.variant.id,
    label: info.variant.label,
    targetBitrate: info.currentTargetBitrate,
  }));
  logEvent('Bitrate ramp frozen', {
    reason,
    stepIndex: bitrateIndex,
    targets,
  });
  sendDebugLog('warn', 'Publisher bitrate ramp frozen', {
    reason,
    stepIndex: bitrateIndex,
    targets,
  });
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

async function startStatsLoop() {
  stopStatsLoop();
  if (!peerConnection) {
    return;
  }

  statsInterval = setInterval(async () => {
    if (!peerConnection || !videoSenders.length) {
      return;
    }

    try {
      const variants = [];
      let worstRemoteFrameRate = Number.POSITIVE_INFINITY;
      let worstRemotePacketLoss = 0;

      await Promise.all(
        videoSenders.map(async (senderInfo) => {
          const report = await senderInfo.sender.getStats();
          let outboundVideo;
          let remoteInboundVideo;
          let senderTrack;

          report.forEach((entry) => {
            if (entry.type === 'outbound-rtp' && entry.kind === 'video' && !entry.isRemote) {
              outboundVideo = entry;
            }
            if (entry.type === 'remote-inbound-rtp' && entry.kind === 'video') {
              remoteInboundVideo = entry;
            }
            if (entry.type === 'track' && entry.kind === 'video') {
              senderTrack = entry;
            }
          });

          if (!outboundVideo) {
            return;
          }

          let outboundBitrate = 0;
          if (senderInfo.lastOutbound) {
            const bytesDelta = outboundVideo.bytesSent - senderInfo.lastOutbound.bytesSent;
            const timeDelta = (outboundVideo.timestamp - senderInfo.lastOutbound.timestamp) / 1000;
            outboundBitrate = timeDelta > 0 ? Math.round((bytesDelta * 8) / timeDelta) : 0;
          }
          senderInfo.lastOutbound = outboundVideo;

          let remotePacketLossRate = null;
          let remoteFrameRate = null;
          if (remoteInboundVideo) {
            if (senderInfo.lastRemoteInbound) {
              const packetsDelta =
                (remoteInboundVideo.packetsReceived ?? 0) -
                (senderInfo.lastRemoteInbound.packetsReceived ?? 0);
              const lostDelta =
                (remoteInboundVideo.packetsLost ?? 0) -
                (senderInfo.lastRemoteInbound.packetsLost ?? 0);
              const totalPackets = packetsDelta + lostDelta;
              remotePacketLossRate = totalPackets > 0 ? lostDelta / totalPackets : 0;
            }
            senderInfo.lastRemoteInbound = remoteInboundVideo;
            if (typeof remoteInboundVideo.framesPerSecond === 'number') {
              remoteFrameRate = remoteInboundVideo.framesPerSecond;
            }
          }

          if (remoteFrameRate === null && senderTrack?.framesPerSecond) {
            remoteFrameRate = senderTrack.framesPerSecond;
          }

          if (remoteFrameRate !== null && remoteFrameRate < worstRemoteFrameRate) {
            worstRemoteFrameRate = remoteFrameRate;
          }
          if (remotePacketLossRate !== null && remotePacketLossRate > worstRemotePacketLoss) {
            worstRemotePacketLoss = remotePacketLossRate;
          }

          variants.push({
            id: senderInfo.variant.id,
            label: senderInfo.variant.label,
            outboundBitrate,
            targetBitrate: senderInfo.currentTargetBitrate ?? null,
            remotePacketLossRate,
            remoteFrameRate,
            framesEncoded: senderTrack?.framesEncoded ?? null,
            roundTripTime: remoteInboundVideo?.roundTripTime ?? null,
          });
        })
      );

      if (!variants.length) {
        return;
      }

      const statsPayload = {
        timestamp: Date.now(),
        bitrateFrozen,
        stepIndex: bitrateIndex,
        variants,
        overall: {
          worstRemotePacketLoss,
          worstRemoteFrameRate:
            Number.isFinite(worstRemoteFrameRate) ? worstRemoteFrameRate : null,
        },
      };

      sendClientStats(statsPayload);
      maybeLogPublisherStats(statsPayload);

      if (!bitrateFrozen) {
        const frameRateThreshold = statsPayload.overall.worstRemoteFrameRate;
        if (
          (typeof frameRateThreshold === 'number' && frameRateThreshold < 15) ||
          statsPayload.overall.worstRemotePacketLoss > 0.05
        ) {
          freezeBitrateRamp('Remote stats indicate degraded viewer quality');
        }
      }
    } catch (error) {
      sendDebugLog('warn', 'Failed to collect publisher stats', { error: String(error) });
    }
  }, 3000);
}

function stopStatsLoop() {
  if (statsInterval) {
    clearInterval(statsInterval);
    statsInterval = undefined;
  }
}

async function ensureLocalStream() {
  if (localStream) {
    return localStream;
  }
  try {
    logEvent('Requesting camera access');
    const constraints = {
      video: {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30, max: 30 },
      },
      audio: false,
    };
    localStream = await navigator.mediaDevices.getUserMedia(constraints);
    localVideoEl.srcObject = localStream;
    const [videoTrack] = localStream.getVideoTracks();
    const settings = videoTrack?.getSettings?.() ?? {};
    logEvent('Camera stream acquired', {
      width: settings.width,
      height: settings.height,
      frameRate: settings.frameRate,
    });
    return localStream;
  } catch (error) {
    logEvent('Failed to acquire camera', { error: String(error) });
    throw error;
  }
}

function attachVideoSenders(pc, stream) {
  const [sourceTrack] = stream.getVideoTracks();
  if (!sourceTrack) {
    sendDebugLog('error', 'No video track available to attach');
    return;
  }

  videoSenders = [];

  STREAM_VARIANTS.forEach((variant, index) => {
    const track = index === 0 ? sourceTrack : sourceTrack.clone();
    if (index > 0) {
      clonedTracks.push(track);
    }
    const mediaStream = index === 0 ? stream : new MediaStream([track]);
    const sender = pc.addTrack(track, mediaStream);
    videoSenders.push({
      variant,
      sender,
      track,
      currentTargetBitrate: null,
      lastOutbound: null,
      lastRemoteInbound: null,
    });
  });

  logEvent('Attached video senders', {
    count: videoSenders.length,
    variants: videoSenders.map((info) => info.variant.label),
  });
}

function resetPeerConnection() {
  stopStatsLoop();
  resetBitrateState();
  if (peerConnection) {
    try {
      peerConnection.close();
    } catch (error) {
      sendDebugLog('warn', 'Failed to close existing peer connection', { error: String(error) });
    }
    peerConnection = undefined;
  }
}

async function createAndSendOffer() {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    sendDebugLog('warn', 'Cannot create offer without open signaling connection');
    return;
  }
  if (offerInProgress) {
    sendDebugLog('debug', 'Offer creation already in progress');
    return;
  }

  offerInProgress = true;
  try {
    const stream = await ensureLocalStream();
    resetPeerConnection();
    handshakeStartedAt = performance.now();
    const pc = await createPeerConnection();
    attachVideoSenders(pc, stream);
    await applyBitrateStepToAll();
    await startStatsLoop();
    const offer = await pc.createOffer({ offerToReceiveVideo: false });
    await pc.setLocalDescription(offer);
    ws.send(
      JSON.stringify({
        type: 'offer',
        sdp: pc.localDescription?.sdp,
      })
    );
    logEvent('Sent offer to signaling server');
  } catch (error) {
    sendDebugLog('error', 'Failed to create publisher offer', { error: String(error) });
    throw error;
  } finally {
    offerInProgress = false;
  }
}

function stopCapture() {
  stopStatsLoop();
  resetBitrateState();
  offerInProgress = false;
  if (peerConnection) {
    peerConnection.getSenders().forEach((sender) => {
      try {
        peerConnection.removeTrack(sender);
      } catch (error) {
        console.error('Failed to remove track', error);
      }
    });
    peerConnection.close();
    peerConnection = undefined;
  }
  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
    localStream = undefined;
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.close();
  }
  ws = undefined;
  updateConnectionState('stopped');
  startBtn.disabled = false;
  stopBtn.disabled = true;
  logEvent('Capture stopped');
}

async function createPeerConnection() {
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  });

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      ws?.send(JSON.stringify({ type: 'ice-candidate', candidate: event.candidate }));
    }
  };

  pc.onconnectionstatechange = () => {
    updateConnectionState(pc.connectionState);
    sendDebugLog('info', 'Publisher connection state changed', { state: pc.connectionState });
  };

  peerConnection = pc;
  return pc;
}

async function startCapture() {
  await ensureLocalStream();
  await createAndSendOffer();
}

function handleViewerAnswer(sdp) {
  if (!peerConnection) {
    return;
  }
  peerConnection
    .setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp }))
    .then(() => {
      scheduleBitrateRamp();
      const elapsed = handshakeStartedAt ? Math.round(performance.now() - handshakeStartedAt) : null;
      logEvent('Viewer answer applied', { handshakeMs: elapsed });
    })
    .catch((error) => {
      sendDebugLog('error', 'Failed to set remote description', { error: String(error) });
    });
}

function handleViewerCandidate(candidate) {
  if (!peerConnection) {
    return;
  }
  peerConnection
    .addIceCandidate(new RTCIceCandidate(candidate))
    .catch((error) => sendDebugLog('warn', 'Failed to add viewer ICE candidate', { error: String(error) }));
}

function handleClientStatsMessage(message) {
  if (message.role && message.role !== 'viewer') {
    return;
  }
  const data = message.stats ?? message.data ?? {};
  const variants = Array.isArray(data.variants) ? data.variants : [];
  if (!variants.length && (data.frameRate !== undefined || data.packetLossRate !== undefined)) {
    const frameRate = typeof data.frameRate === 'number' ? data.frameRate : null;
    const packetLossRate = typeof data.packetLossRate === 'number' ? data.packetLossRate : null;
    const inboundBitrate = typeof data.inboundBitrate === 'number' ? data.inboundBitrate : null;
    const legacyChoking =
      Boolean(data.choking) ||
      (typeof frameRate === 'number' && frameRate > 0 && frameRate < 15) ||
      (typeof packetLossRate === 'number' && packetLossRate > 0.05);
    if (legacyChoking && !viewerReportedChoking) {
      viewerReportedChoking = true;
      logEvent('Viewer reported choking', {
        frameRate,
        packetLossRate,
        inboundBitrate,
      });
      freezeBitrateRamp('Viewer reported choking');
    }
    return;
  }
  const overall = data.overall ?? {};
  const frameRateValues = variants
    .map((variant) => (typeof variant.frameRate === 'number' ? variant.frameRate : null))
    .filter((value) => value !== null);
  const lossValues = variants
    .map((variant) => (typeof variant.packetLossRate === 'number' ? variant.packetLossRate : null))
    .filter((value) => value !== null);
  const worstFrameRateCandidate =
    typeof overall.worstFrameRate === 'number' ? overall.worstFrameRate : null;
  const worstFrameRate =
    worstFrameRateCandidate ?? (frameRateValues.length ? Math.min(...frameRateValues) : null);
  const worstPacketLossCandidate =
    typeof overall.worstPacketLoss === 'number' ? overall.worstPacketLoss : null;
  const worstPacketLoss =
    worstPacketLossCandidate ?? (lossValues.length ? Math.max(...lossValues) : 0);
  const totalInboundBitrate =
    typeof overall.totalInboundBitrate === 'number' ? overall.totalInboundBitrate : null;

  const isChoking =
    Boolean(overall.choking) ||
    (typeof worstFrameRate === 'number' && worstFrameRate > 0 && worstFrameRate < 15) ||
    (typeof worstPacketLoss === 'number' && worstPacketLoss > 0.05);

  if (isChoking && !viewerReportedChoking) {
    viewerReportedChoking = true;
    logEvent('Viewer reported choking', {
      worstFrameRate,
      worstPacketLoss,
      totalInboundBitrate,
      variants: variants.slice(0, 3).map((variant) => ({
        label: variant.label,
        frameRate: variant.frameRate,
        packetLossRate: variant.packetLossRate,
        inboundBitrate: variant.inboundBitrate,
      })),
    });
    freezeBitrateRamp('Viewer reported choking');
  }
}

function registerWithServer() {
  const room = roomInput.value.trim() || defaultRoom;
  const deviceLabel = navigator.userAgent;
  const registerMessage = {
    type: 'register',
    role: 'publisher',
    room,
    deviceLabel,
  };
  ws.send(JSON.stringify(registerMessage));
  flushPendingLogs();
  logEvent('Registered with signaling server', { room });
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
        logEvent('Server acknowledged registration', { clientId: message.clientId });
        startCapture().catch((error) => {
          sendDebugLog('error', 'Unable to start capture after registration', { error: String(error) });
        });
        break;
      case 'viewer-answer':
        handleViewerAnswer(message.sdp);
        break;
      case 'viewer-ice-candidate':
        handleViewerCandidate(message.candidate);
        break;
      case 'client-stats':
        handleClientStatsMessage(message);
        break;
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
      case 'server-event':
        if (message.event === 'request-offer') {
          logEvent('Server requested new offer', {
            reason: message.reason,
            viewerId: message.viewerId,
          });
          createAndSendOffer().catch((error) => {
            sendDebugLog('error', 'Unable to create offer after server request', { error: String(error) });
          });
        } else {
          logEvent(`Server event: ${message.event}`, message);
        }
        break;
      default:
        sendDebugLog('debug', 'Unhandled signaling message', message);
    }
  };

  ws.onerror = (event) => {
    sendDebugLog('error', 'WebSocket error on publisher', { type: event.type });
  };

  ws.onclose = (event) => {
    sendDebugLog('warn', 'WebSocket closed for publisher', { code: event.code, reason: event.reason });
    stopCapture();
  };
}

startBtn.addEventListener('click', () => {
  startBtn.disabled = true;
  stopBtn.disabled = false;
  setupWebSocket();
});

stopBtn.addEventListener('click', () => {
  stopCapture();
});

window.addEventListener('beforeunload', () => {
  stopCapture();
});
