// Serves the EffScript website static assets with security headers.
type Env = { ASSETS: { fetch(request: Request): Promise<Response> } }

function secure(headers: Headers) {
  headers.set("Strict-Transport-Security", "max-age=31536000")
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin")
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.hostname.startsWith("www.")) {
      url.hostname = url.hostname.slice(4)
      return Response.redirect(url.toString(), 301)
    }

    const response = await env.ASSETS.fetch(request)
    const headers = new Headers(response.headers)
    const path = url.pathname
    if (path === "/" || /\.(html|txt|xml|webmanifest)$/.test(path)) {
      headers.set("Cache-Control", "public, max-age=0, must-revalidate")
    } else {
      headers.set("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400")
    }
    secure(headers)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  },
}
