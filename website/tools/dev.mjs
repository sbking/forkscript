// Local preview server with hot reload: `bun run dev.mjs [port]` from website/tools/.
import { watch } from "node:fs"
import { extname, join } from "node:path"

const root = new URL("../site/", import.meta.url).pathname
const port = Number(process.argv[2] || 4747)
const clients = new Set()
const encoder = new TextEncoder()
const hook = `<script>new EventSource('/__reload').onmessage = () => location.reload()</script>`

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
}

let timer
watch(root, { recursive: true }, () => {
  clearTimeout(timer)
  timer = setTimeout(() => {
    for (const client of clients) {
      try {
        client.enqueue(encoder.encode("data: reload\n\n"))
      } catch {
        clients.delete(client)
      }
    }
  }, 100)
})

setInterval(() => {
  for (const client of clients) {
    try {
      client.enqueue(encoder.encode(": ping\n\n"))
    } catch {
      clients.delete(client)
    }
  }
}, 20000)

Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname)
    if (path === "/__reload") {
      let self
      const stream = new ReadableStream({
        start(controller) {
          self = controller
          clients.add(controller)
          controller.enqueue(encoder.encode(": hello\n\n"))
        },
        cancel() {
          clients.delete(self)
        },
      })
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      })
    }
    const resolved = join(root, path.endsWith("/") ? `${path}index.html` : path)
    const file = Bun.file(resolved)
    if (!(await file.exists())) return new Response("not found", { status: 404 })
    const ext = extname(resolved)
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream"
    const headers = { "cache-control": "no-store", "content-type": contentType }
    if (ext === ".html") {
      return new Response((await file.text()).replace("</body>", `${hook}</body>`), { headers })
    }
    return new Response(file, { headers })
  },
})

console.log(`EffScript dev server listening at http://127.0.0.1:${port}/`)
