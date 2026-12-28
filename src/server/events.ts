import { EventEmitter } from 'node:events'

export interface BusEvent {
  type:
    | 'board'
    | 'boards'
    | 'notification'
    | 'members'
    | 'miro-sync'
    | 'ai_pm_update'
    | 'proposals'
    | 'active_work'
    | 'audit'
    | 'comms'
    | 'agent_status'
  boardId?: string
  cardId?: string
  /** Target member for notification or agent_status events. */
  memberId?: string
  /** The browser tab that caused the change, so it can skip its own echo. */
  clientId?: string | null
  /** Miro sync status, sent with 'miro-sync' events. */
  miroSync?: unknown
  /** AI Project Builder job snapshot, sent with 'ai_pm_update' events. */
  aiPmJob?: unknown
  /** The notification that was just created, sent with 'notification' events. */
  notificationId?: string
  /** 'created' when a new notification arrived, 'read' when read state changed. */
  notificationReason?: 'created' | 'read'
  /** Active-work session snapshot, sent with 'active_work' upsert events. */
  activeWork?: unknown
  /** 'upsert' when active work started/heartbeated, 'stop' when cleared. */
  activeWorkAction?: 'upsert' | 'stop'
  /** Audit log entry appended, sent with 'audit' events. */
  auditEntry?: unknown
  /** Live Comms event payload, sent with 'comms' events. */
  commsEvent?: unknown
  /** Agent operational status payload, sent with 'agent_status' events. */
  agentStatus?: unknown
}

export class EventBus {
  private emitter = new EventEmitter()

  constructor() {
    this.emitter.setMaxListeners(0)
  }

  publish(event: BusEvent): void {
    this.emitter.emit('event', event)
  }

  subscribe(fn: (event: BusEvent) => void): () => void {
    this.emitter.on('event', fn)
    return () => this.emitter.off('event', fn)
  }

  listenerCount(): number {
    return this.emitter.listenerCount('event')
  }
}
