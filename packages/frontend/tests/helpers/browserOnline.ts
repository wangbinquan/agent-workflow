import { onlineManager } from '@tanstack/react-query'
import { act } from '@testing-library/react'

/**
 * The browser says it was offline and is back: Wi-Fi changed, a VPN was toggled, the machine woke up. TanStack Query
 * then asks again whatever is stale and does not refuse it (`refetchOnReconnect`).
 */
export async function browserComesBackOnline(): Promise<void> {
  await act(async () => {
    onlineManager.setOnline(false)
    onlineManager.setOnline(true)
    // It resumes paused requests first and looks at the queries after that.
    await new Promise((later) => setTimeout(later, 20))
  })
}
