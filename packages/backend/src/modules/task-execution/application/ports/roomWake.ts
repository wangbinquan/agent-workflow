export type RoomWakeRef = Readonly<{ taskId: string; intentId: string }>

export interface RoomWakePersistence {
  isPending(ref: RoomWakeRef): Promise<boolean>
  /** Interrupt the pending task and retire only this unclaimed room intent atomically. */
  interruptPending(ref: RoomWakeRef): Promise<boolean>
}
