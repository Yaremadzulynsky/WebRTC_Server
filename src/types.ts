export type ClientRole = 'publisher' | 'viewer';
export type KnownClientRole = ClientRole | 'unregistered';

export interface RegisterMessage {
  type: 'register';
  role: ClientRole;
  room?: string;
  deviceLabel?: string;
}

export interface OfferMessage {
  type: 'offer';
  sdp: string;
}

export interface AnswerMessage {
  type: 'answer';
  sdp: string;
}

export interface IceCandidateMessage {
  type: 'ice-candidate';
  candidate: unknown;
}

export interface ClientLogMessage {
  type: 'client-log';
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  context?: Record<string, unknown>;
}

export interface ClientStatsMessage {
  type: 'client-stats';
  stats: Record<string, unknown>;
}

export type SignalMessage =
  | RegisterMessage
  | OfferMessage
  | AnswerMessage
  | IceCandidateMessage
  | ClientLogMessage
  | ClientStatsMessage
  | { type: 'pong' };

export interface ClientDebugEntry {
  clientId: string;
  role: KnownClientRole;
  timestamp: string;
  level: string;
  message: string;
  context?: Record<string, unknown>;
}

export interface ClientStatsEntry {
  clientId: string;
  role: KnownClientRole;
  timestamp: string;
  stats: Record<string, unknown>;
}
