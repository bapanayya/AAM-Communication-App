import { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../middleware/auth';
import { db } from '../db/storage';

interface AuthenticatedSocket extends WebSocket {
  userId?: string;
  isAlive?: boolean;
}

let gatewayInstance: WebSocketGateway | null = null;
export function getWebSocketGateway(): WebSocketGateway | null {
  return gatewayInstance;
}

export type PresenceState = 'app_online' | 'device_connected' | 'offline';

export class WebSocketGateway {
  private wss: WebSocketServer;
  private clients: Map<string, Set<AuthenticatedSocket>> = new Map(); // userId -> Set of active sockets (multi-device)
  private userConnectivityLeases: Map<string, number> = new Map(); // userId -> connectivity lease expiry timestamp
  private userAppFocus: Map<string, boolean> = new Map(); // userId -> whether app is actively in foreground
  private disconnectTimers: Map<string, NodeJS.Timeout> = new Map(); // userId -> grace period timer
  private static readonly CONNECTIVITY_LEASE_MS = 10 * 60 * 1000; // 10 minutes device internet connectivity window

  constructor(server: HttpServer) {
    gatewayInstance = this;
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.init();
  }

  private init() {
    this.wss.on('connection', (ws: AuthenticatedSocket, req) => {
      ws.isAlive = true;

      // Extract token from query string ?token=...
      const url = new URL(req.url || '', `http://${req.headers.host}`);
      const token = url.searchParams.get('token');

      if (token) {
        try {
          const decoded = jwt.verify(token, JWT_SECRET) as { userId: string };
          this.registerUserSocket(decoded.userId, ws);
        } catch (err) {
          console.warn('WS auth token invalid');
        }
      }

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      ws.on('message', (raw) => {
        try {
          const data = JSON.parse(raw.toString());
          this.handleMessage(ws, data);
        } catch (err) {
          console.error('Invalid WS message payload', err);
        }
      });

      ws.on('close', () => {
        if (ws.userId) {
          this.removeUserSocket(ws.userId, ws);
        }
      });

      ws.on('error', (err) => {
        console.error('WS socket error:', err);
      });
    });

    // Heartbeat ping interval (every 30 seconds)
    setInterval(() => {
      this.wss.clients.forEach((client: AuthenticatedSocket) => {
        if (client.isAlive === false) {
          return client.terminate();
        }
        client.isAlive = false;
        client.ping();
      });
    }, 30000);
  }

  private registerUserSocket(userId: string, ws: AuthenticatedSocket) {
    ws.userId = userId;
    if (!this.clients.has(userId)) {
      this.clients.set(userId, new Set());
    }
    this.clients.get(userId)!.add(ws);

    // Mark user active in app
    this.userAppFocus.set(userId, true);

    // Cancel any pending disconnect grace timer
    if (this.disconnectTimers.has(userId)) {
      clearTimeout(this.disconnectTimers.get(userId)!);
      this.disconnectTimers.delete(userId);
    }
    this.userConnectivityLeases.set(userId, Date.now() + WebSocketGateway.CONNECTIVITY_LEASE_MS);

    // Broadcast 3-tier presence: Green Ball (app_online)
    this.broadcastPresence(userId);

    // Send initial connection ACK and online presence map
    ws.send(
      JSON.stringify({
        event: 'connected',
        data: {
          userId,
          onlineUserIds: this.getOnlineUserIds(),
          presenceMap: this.getPresenceMap(),
        },
      })
    );

    // If this user was the recipient of pending transfers, notify senders that recipient is now online!
    this.checkPendingTransfersForUser(userId);
  }

  private removeUserSocket(userId: string, ws: AuthenticatedSocket) {
    const userSockets = this.clients.get(userId);
    if (userSockets) {
      userSockets.delete(ws);
      if (userSockets.size === 0) {
        this.clients.delete(userId);
        this.userAppFocus.set(userId, false);

        // Immediate transition to Orange Ball (device_connected) if lease is active
        this.broadcastPresence(userId);

        if (this.disconnectTimers.has(userId)) {
          clearTimeout(this.disconnectTimers.get(userId)!);
        }
        const timer = setTimeout(() => {
          this.disconnectTimers.delete(userId);
          const lease = this.userConnectivityLeases.get(userId) || 0;
          if (lease <= Date.now() && (!this.clients.has(userId) || this.clients.get(userId)!.size === 0)) {
            this.userConnectivityLeases.delete(userId);
            // Transition to Red Ball (offline)
            this.broadcastPresence(userId);
          }
        }, WebSocketGateway.CONNECTIVITY_LEASE_MS);

        this.disconnectTimers.set(userId, timer);
      }
    }
  }

  private broadcastPresence(userId: string) {
    const presenceState = this.getUserPresence(userId);
    const isOnline = presenceState !== 'offline';
    const payload = JSON.stringify({
      event: 'presence.update',
      data: {
        userId,
        isOnline,
        presenceState, // 'app_online' (green), 'device_connected' (orange), 'offline' (red)
        lastActive: new Date().toISOString(),
      },
    });

    // Broadcast presence update to ALL active sockets across the entire system
    this.wss.clients.forEach((client: AuthenticatedSocket) => {
      if (client.readyState === WebSocket.OPEN && client.userId !== userId) {
        client.send(payload);
      }
    });
  }

  private checkPendingTransfersForUser(recipientId: string) {
    const now = new Date().toISOString();
    // 1. Deliver any pending transfers
    const transfers = db.getPendingTransfers().filter(
      (t) => t.recipientId === recipientId && (t.status === 'queued' || t.status === 'transferring')
    );
    transfers.forEach((t) => {
      t.status = 'completed';
      const msg = db.getMessages().find((m) => m.id === t.messageId);
      if (msg) {
        msg.deliveryState = 'delivered';
        msg.deliveredAt = now;
        this.sendToUser(
          recipientId,
          JSON.stringify({
            event: 'message.new',
            data: { message: msg },
          })
        );
      }
      this.sendToUser(
        t.senderId,
        JSON.stringify({
          event: 'message.delivered',
          data: {
            messageId: t.messageId,
            readBy: recipientId,
            timestamp: now,
          },
        })
      );
      this.sendToUser(
        t.senderId,
        JSON.stringify({
          event: 'transfer.recipient_online',
          data: {
            transferId: t.id,
            messageId: t.messageId,
            recipientId,
          },
        })
      );
    });

    // 2. Deliver any sent/pending messages queued for this recipient
    const undeliveredMsgs = db.getMessages().filter(
      (m) => m.recipientId === recipientId && (m.deliveryState === 'sent' || m.deliveryState === 'pending')
    );
    undeliveredMsgs.forEach((msg) => {
      msg.deliveryState = 'delivered';
      msg.deliveredAt = now;
      this.sendToUser(
        recipientId,
        JSON.stringify({
          event: 'message.new',
          data: { message: msg },
        })
      );
      if (msg.senderId) {
        this.sendToUser(
          msg.senderId,
          JSON.stringify({
            event: 'message.delivered',
            data: {
              messageId: msg.id,
              readBy: recipientId,
              timestamp: now,
            },
          })
        );
      }
    });

    if (transfers.length > 0 || undeliveredMsgs.length > 0) {
      db.save();
    }
  }

  private handleMessage(ws: AuthenticatedSocket, message: { event: string; data: any }) {
    const { event, data } = message;

    if (event === 'auth') {
      try {
        const decoded = jwt.verify(data.token, JWT_SECRET) as { userId: string };
        this.registerUserSocket(decoded.userId, ws);
      } catch (err) {
        ws.send(JSON.stringify({ event: 'error', data: { message: 'Authentication failed' } }));
      }
      return;
    }

    if (!ws.userId) {
      ws.send(JSON.stringify({ event: 'error', data: { message: 'Not authenticated' } }));
      return;
    }

    const senderId = ws.userId;

    switch (event) {
      // Typing indicator
      case 'typing.start':
      case 'typing.stop': {
        const { conversationId, recipientId } = data;
        if (recipientId) {
          this.sendToUser(recipientId, JSON.stringify({ event, data: { senderId, conversationId } }));
        } else if (conversationId) {
          const conv = db.getConversations().find((c) => c.id === conversationId);
          if (conv) {
            conv.memberIds.forEach((mId) => {
              if (mId !== senderId) {
                this.sendToUser(mId, JSON.stringify({ event, data: { senderId, conversationId } }));
              }
            });
          }
        }
        break;
      }

      // New Message broadcast over WS
      case 'message.send': {
        const { message: newMsg, recipientId, conversationId } = data;
        if (recipientId) {
          this.sendToUser(recipientId, JSON.stringify({ event: 'message.new', data: { message: newMsg } }));
        } else if (conversationId) {
          const conv = db.getConversations().find((c) => c.id === conversationId);
          if (conv) {
            conv.memberIds.forEach((mId) => {
              if (mId !== senderId) {
                this.sendToUser(mId, JSON.stringify({ event: 'message.new', data: { message: newMsg } }));
              }
            });
          }
        }
        break;
      }

      // Read & delivery acknowledgements
      case 'message.delivered':
      case 'message.read': {
        const { messageId, senderId: originalSenderId } = data;
        const msg = db.getMessages().find((m) => m.id === messageId);
        const targetSenderId = originalSenderId || (msg ? msg.senderId : null);
        const now = new Date().toISOString();

        if (msg) {
          if (event === 'message.read') {
            msg.deliveryState = 'read';
            msg.readAt = now;
          } else if (msg.deliveryState !== 'read') {
            msg.deliveryState = 'delivered';
            msg.deliveredAt = now;
          }
          const transfer = db.getPendingTransfers().find((t) => t.messageId === messageId);
          if (transfer) {
            transfer.status = 'completed';
          }
          db.save();
        }

        if (targetSenderId) {
          this.sendToUser(
            targetSenderId,
            JSON.stringify({
              event,
              data: {
                messageId,
                readBy: senderId,
                deliveredTo: senderId,
                timestamp: now,
              },
            })
          );
        }
        break;
      }

      // WebRTC Calling Signalling
      case 'call.invite': {
        const { callId, recipientId, type, isGroup, conversationId } = data;
        const sender = db.getUsers().find((u) => u.id === senderId);
        const payload = JSON.stringify({
          event: 'call.incoming',
          data: {
            callId,
            initiatorId: senderId,
            initiatorName: sender?.displayName || 'Unknown',
            initiatorAvatar: sender?.avatar,
            type,
            isGroup: !!isGroup,
            conversationId,
          },
        });

        if (recipientId) {
          this.sendToUser(recipientId, payload);
        } else if (conversationId) {
          const conv = db.getConversations().find((c) => c.id === conversationId);
          if (conv) {
            conv.memberIds.forEach((mId) => {
              if (mId !== senderId) this.sendToUser(mId, payload);
            });
          }
        }
        break;
      }

      case 'call.ringing': {
        const { callId, initiatorId } = data;
        this.sendToUser(initiatorId, JSON.stringify({ event: 'call.ringing', data: { callId, recipientId: senderId } }));
        break;
      }

      case 'call.accept': {
        const { callId, initiatorId } = data;
        this.sendToUser(initiatorId, JSON.stringify({ event: 'call.accepted', data: { callId, recipientId: senderId } }));
        break;
      }

      case 'call.reject': {
        const { callId, initiatorId } = data;
        this.sendToUser(initiatorId, JSON.stringify({ event: 'call.rejected', data: { callId, recipientId: senderId } }));
        break;
      }

      case 'call.cancel': {
        const { callId, recipientId, conversationId } = data;
        const payload = JSON.stringify({ event: 'call.cancelled', data: { callId, initiatorId: senderId } });
        if (recipientId) {
          this.sendToUser(recipientId, payload);
        } else if (conversationId) {
          const conv = db.getConversations().find((c) => c.id === conversationId);
          if (conv) {
            conv.memberIds.forEach((mId) => {
              if (mId !== senderId) this.sendToUser(mId, payload);
            });
          }
        }
        break;
      }

      case 'call.end': {
        const { callId, targetUserId, conversationId } = data;
        const payload = JSON.stringify({ event: 'call.ended', data: { callId, endedBy: senderId } });
        if (targetUserId) {
          this.sendToUser(targetUserId, payload);
        } else if (conversationId) {
          const conv = db.getConversations().find((c) => c.id === conversationId);
          if (conv) {
            conv.memberIds.forEach((mId) => {
              if (mId !== senderId) this.sendToUser(mId, payload);
            });
          }
        }
        break;
      }

      // WebRTC SDP Offer / Answer Relay
      case 'call.sdp': {
        const { targetUserId, sdp, callId } = data;
        this.sendToUser(targetUserId, JSON.stringify({ event: 'call.sdp', data: { senderId, callId, sdp } }));
        break;
      }

      // WebRTC ICE Candidate Relay
      case 'call.ice': {
        const { targetUserId, candidate, callId } = data;
        this.sendToUser(targetUserId, JSON.stringify({ event: 'call.ice', data: { senderId, callId, candidate } }));
        break;
      }

      // P2P DataChannel Transfer Events
      case 'transfer.direct_ready': {
        const { recipientId, transferId } = data;
        this.sendToUser(recipientId, JSON.stringify({ event: 'transfer.direct_ready', data: { senderId, transferId } }));
        break;
      }

      case 'ping': {
        ws.send(JSON.stringify({ event: 'pong', data: { timestamp: Date.now() } }));
        break;
      }

      case 'presence.focus': {
        const inApp = Boolean(data?.inApp);
        this.userAppFocus.set(senderId, inApp);
        this.touchConnectivity(senderId, inApp);
        break;
      }

      default:
        console.log('Unhandled WS event:', event);
    }
  }

  public sendToUser(userId: string, message: string) {
    const userSockets = this.clients.get(userId);
    if (userSockets) {
      userSockets.forEach((sock) => {
        if (sock.readyState === WebSocket.OPEN) {
          sock.send(message);
        }
      });
    }
  }

  public touchConnectivity(userId: string, inApp?: boolean) {
    this.userConnectivityLeases.set(userId, Date.now() + WebSocketGateway.CONNECTIVITY_LEASE_MS);
    if (inApp !== undefined) {
      this.userAppFocus.set(userId, inApp);
    }
    if (this.disconnectTimers.has(userId)) {
      clearTimeout(this.disconnectTimers.get(userId)!);
      this.disconnectTimers.delete(userId);
    }
    this.broadcastPresence(userId);
  }

  public getUserPresence(userId: string): PresenceState {
    const sockets = this.clients.get(userId);
    const hasActiveSocket = Boolean(sockets && sockets.size > 0);
    const inApp = this.userAppFocus.get(userId) !== false;
    const lease = this.userConnectivityLeases.get(userId) || 0;
    const hasActiveLease = lease > Date.now();

    // 🟢 Green Ball: User is online and actively in the AAM app
    if (hasActiveSocket && inApp) {
      return 'app_online';
    }
    // 🟠 Orange Ball: Device has active internet connection but user is not currently in the app
    if (hasActiveSocket || hasActiveLease) {
      return 'device_connected';
    }
    // 🔴 Red Ball: User/device is completely offline
    return 'offline';
  }

  public getPresenceMap(): Record<string, PresenceState> {
    const map: Record<string, PresenceState> = {};
    const allUsers = db.getUsers();
    for (const u of allUsers) {
      map[u.id] = this.getUserPresence(u.id);
    }
    return map;
  }

  public isUserOnline(userId: string): boolean {
    return this.getUserPresence(userId) !== 'offline';
  }

  public getOnlineUserIds(): string[] {
    const now = Date.now();
    const onlineSet = new Set<string>();
    this.clients.forEach((sockets, uid) => {
      if (sockets && sockets.size > 0) onlineSet.add(uid);
    });
    this.userConnectivityLeases.forEach((expiresAt, uid) => {
      if (expiresAt > now) onlineSet.add(uid);
    });
    return Array.from(onlineSet);
  }
}
