export interface NotificationFields {
  title: string
  body: string
  tag: string
  lang: string
  dir: NotificationDirection
  icon: string
  badge: string
  image: string
  timestamp: number
  silent: boolean | null
  renotify: boolean
  requireInteraction: boolean
  vibrate: number[]
  actions: { action: string; title: string; icon: string; type: 'button' | 'text'; placeholder: string | null }[]
  blobs?: { ref: object; bytes: ArrayBuffer; type: string; name?: string; lastModified?: number }[]
  data: unknown
}

export interface PostedNotification extends NotificationFields {
  id: string
}

export interface PublicSubscription {
  endpoint: string
  key: string
  p256dh: string
  auth: string
}

export type WorkerDelivery =
  | { type: 'push'; payload?: string }
  | { type: 'pushsubscriptionchange'; oldSubscription: PublicSubscription }
  | { type: 'notificationclick' | 'notificationclose'; notification: PostedNotification; action: string; reply?: string }

export type NotificationOperation =
  | { op: 'show'; notification: NotificationFields }
  | { op: 'list'; tag: string }
  | { op: 'close'; id: string }
  | { op: 'open'; token: string; url: string; focus: boolean }
  | { op: 'subscribe' | 'canSubscribe'; key: string }
  | { op: 'unsubscribe'; endpoint: string }
  | { op: 'get' | 'prepareUnregister' }
  | { op: 'unregistered'; token?: string; success: boolean }

export type WorkerRequest = NotificationOperation & { scope: string }

export type NotificationReply = {
  error?: 'AbortError' | 'NotAllowedError' | 'InvalidStateError' | 'NotSupportedError' | 'TypeError' | 'QuotaExceededError' | 'InvalidAccessError'
  notifications?: PostedNotification[]
  subscription?: PublicSubscription
  token?: string
  success?: boolean
}
