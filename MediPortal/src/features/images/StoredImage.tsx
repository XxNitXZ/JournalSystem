import { useEffect, useRef, useState } from 'react'
import { fetchImageBytes } from './imageService.ts'

/** How far below the visible part of the page a lazy image already starts to load. */
const LAZY_MARGIN = '200px'

/**
 * An image from MediCore. The browser can't add the access token to an <img src>, so the bytes are fetched and shown
 * from memory. `lazy` waits until the image comes near the visible part of the page, like loading="lazy" does.
 */
export default function StoredImage({ id, alt, className, lazy = false, onError }: {
  id: string; alt: string; className?: string; lazy?: boolean; onError: () => void
}) {
  const element = useRef<HTMLImageElement>(null)
  const [src, setSrc] = useState('')
  const failed = useRef(onError)
  useEffect(() => { failed.current = onError })

  useEffect(() => {
    const controller = new AbortController()
    let url = ''
    async function load() {
      try {
        const bytes = await fetchImageBytes(id, { signal: controller.signal })
        if (controller.signal.aborted) return
        url = URL.createObjectURL(bytes)
        setSrc(url)
      } catch {
        if (!controller.signal.aborted) failed.current()
      }
    }
    let observer: IntersectionObserver | null = null
    if (lazy && element.current) {
      observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer?.disconnect()
        void load()
      }, { rootMargin: LAZY_MARGIN })
      observer.observe(element.current)
    } else {
      void load()
    }
    return () => {
      controller.abort()
      observer?.disconnect()
      if (url) URL.revokeObjectURL(url) // frees the bytes
    }
  }, [id, lazy])

  // Hidden until the bytes are there; otherwise the browser would show the alternative text for a moment.
  return <img ref={element} className={className} src={src || undefined} alt={alt} decoding="async"
    style={src ? undefined : { visibility: 'hidden' }} onError={src ? onError : undefined} />
}
