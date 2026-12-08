/** Browser collection failures and lifecycle use isolated fake time and HTTP. */

import { expect, it, vi } from 'vitest'
import type { HostId } from '../src/host-models.ts'
import { HostStore } from '../src/client/host-store.ts'

it('pauses failed automatic connections, allows an explicit retry, and stops after browser disposal', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('document', { baseURI: 'http://dsh/' })
  let attempts = 0
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.searchParams.get('op') === 'hosts') {
      return Response.json({ hosts: [{ id: 'local', label: 'local', kind: 'local' }], refreshIntervalMs: 5000 })
    }
    attempts++
    throw new Error('SSH connection unavailable')
  }))
  const scheduled = vi.spyOn(globalThis, 'setInterval')
  const store = new HostStore()
  try {
    store.start()
    await vi.waitFor(() => { expect(scheduled).toHaveBeenCalledTimes(1) })
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(attempts).toBe(1)
    await store.refresh('local' as HostId)
    expect(attempts).toBe(2)
    store.dispose()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(attempts).toBe(2)
  } finally {
    store.dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
