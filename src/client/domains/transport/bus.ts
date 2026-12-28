/**
 * BroadcastChannel wrapper used by the Leader to fan out state to Follower windows.
 *
 * Every inbound message is validated for shape before it reaches a listener: a foreign
 * page on the same origin could post arbitrary data on the channel, and Follower code
 * only accepts well-formed messages. When BroadcastChannel is missing the bus degrades
 * to a silent no-op (no throw).
 */

/** Base fields every bus message carries. */
interface BusMessageBase {
  /** Schema version of the bus message. */
  v: 1;
  /** Sender window id (diagnostics). */
  windowId: string;
}

/** A notification was shown in the Leader window. */
export interface ShownMessage extends BusMessageBase {
  type: 'notification-shown';
  key: string;
  sessionId: string;
  tag: string;
}

/** A notification was closed in the Leader window. */
export interface WithdrawnMessage extends BusMessageBase {
  type: 'notification-withdrawn';
  key: string;
  reason: string;
}

/** Snapshot of runtime state (role, cursor, pending count, active keys, badge). */
export interface StateMessage extends BusMessageBase {
  type: 'state';
  role: 'leader' | 'follower';
  bootId: string;
  seq: number;
  pendingCount: number;
  activeKeys: string[];
  badgeCount: number;
}

/** Settings changed (mirrors the Host settings broadcast for Followers). */
export interface SettingsMessage extends BusMessageBase {
  type: 'settings';
  settings: unknown;
}

/** Any message the bus carries (with the envelope fields). */
export type BusMessage = ShownMessage | WithdrawnMessage | StateMessage | SettingsMessage;

/** A message as handed to `post`: the bus adds `v` and `windowId`. */
export type BusPostMessage =
  | Omit<ShownMessage, 'v' | 'windowId'>
  | Omit<WithdrawnMessage, 'v' | 'windowId'>
  | Omit<StateMessage, 'v' | 'windowId'>
  | Omit<SettingsMessage, 'v' | 'windowId'>;

/** Minimal BroadcastChannel instance contract. */
export interface ChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** Constructor shape of BroadcastChannel. */
export interface ChannelCtor {
  new (name: string): ChannelLike;
}

/** Default channel name shared by every window of the plugin. */
export const BUS_CHANNEL = 'dsh-notify-bus';

/** Options of `createBus`. */
export interface BusOptions {
  /** BroadcastChannel constructor; defaults to the ambient global on each call. */
  Channel?: ChannelCtor | undefined;
  /** Channel name. */
  name?: string | undefined;
  /** Sender window id attached to every posted message. */
  windowId?: string | undefined;
}

/** One endpoint of the fan-out channel. */
export interface Bus {
  readonly available: boolean;
  /** Post one message; drops it silently when the channel is unavailable. */
  post(message: BusPostMessage): void;
  /** Listen for validated inbound messages. */
  subscribe(listener: (message: BusMessage) => void): () => void;
  /** Close the channel and drop all listeners. Idempotent. */
  close(): void;
}

/**
 * Validate an inbound message; returns it typed or null.
 *
 * @param value - raw message data.
 * @returns typed BusMessage, or null when malformed.
 */
export function asBusMessage(value: unknown): BusMessage | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.v !== 1 || typeof record.windowId !== 'string' || typeof record.type !== 'string') return null;
  const base = { v: 1 as const, windowId: record.windowId };
  if (record.type === 'notification-shown') {
    if (typeof record.key !== 'string' || typeof record.sessionId !== 'string' || typeof record.tag !== 'string') return null;
    return { ...base, type: 'notification-shown', key: record.key, sessionId: record.sessionId, tag: record.tag };
  }
  if (record.type === 'notification-withdrawn') {
    if (typeof record.key !== 'string' || typeof record.reason !== 'string') return null;
    return { ...base, type: 'notification-withdrawn', key: record.key, reason: record.reason };
  }
  if (record.type === 'state') {
    const role = record.role;
    if (role !== 'leader' && role !== 'follower') return null;
    if (typeof record.bootId !== 'string' || typeof record.seq !== 'number' || typeof record.pendingCount !== 'number') return null;
    if (typeof record.badgeCount !== 'number' || !Array.isArray(record.activeKeys)) return null;
    const activeKeys = record.activeKeys.filter((item): item is string => typeof item === 'string');
    return {
      ...base,
      type: 'state',
      role,
      bootId: record.bootId,
      seq: record.seq,
      pendingCount: record.pendingCount,
      activeKeys,
      badgeCount: record.badgeCount,
    };
  }
  if (record.type === 'settings') {
    return { ...base, type: 'settings', settings: record.settings };
  }
  return null;
}

/**
 * Resolve the ambient BroadcastChannel constructor, or null.
 *
 * @param options - optional injected constructor.
 * @returns constructor, or null when unavailable.
 */
function resolveChannelCtor(options: BusOptions): ChannelCtor | null {
  if (options.Channel !== undefined) return options.Channel;
  try {
    const candidate = (globalThis as unknown as { BroadcastChannel?: ChannelCtor }).BroadcastChannel;
    return candidate === undefined ? null : candidate;
  } catch {
    return null;
  }
}

/**
 * Create one bus endpoint.
 *
 * @param options - injectable constructor / name / sender id.
 * @returns the bus.
 */
export function createBus(options: BusOptions = {}): Bus {
  const name = options.name ?? BUS_CHANNEL;
  const windowId = options.windowId ?? 'window';
  const listeners = new Set<(message: BusMessage) => void>();
  let channel: ChannelLike | null = null;
  let available = false;
  const Ctor = resolveChannelCtor(options);
  if (Ctor !== null) {
    try {
      channel = new Ctor(name);
      available = true;
      channel.onmessage = (event: { data: unknown }): void => {
        const message = asBusMessage(event.data);
        if (message === null) return;
        for (const listener of [...listeners]) {
          try {
            listener(message);
          } catch {
            // A failing listener must not break delivery to the remaining windows.
          }
        }
      };
    } catch {
      channel = null;
      available = false;
    }
  }
  const closed = { value: false };
  return {
    get available(): boolean {
      return available;
    },
    post(message: BusPostMessage): void {
      if (closed.value || channel === null) return;
      try {
        channel.postMessage({ ...message, v: 1, windowId });
      } catch {
        // Structured-clone failure or a closing channel: fan-out is best effort.
      }
    },
    subscribe(listener: (message: BusMessage) => void): () => void {
      if (closed.value) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close(): void {
      if (closed.value) return;
      closed.value = true;
      listeners.clear();
      if (channel !== null) {
        try {
          channel.onmessage = null;
          channel.close();
        } catch {
          // Closing a channel twice or after a host teardown is harmless.
        }
        channel = null;
      }
    },
  };
}
