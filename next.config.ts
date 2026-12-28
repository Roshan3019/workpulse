import type { NextConfig } from "next";

const isDevelopment = process.env.NODE_ENV !== "production";
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'" + (isDevelopment ? " 'unsafe-eval'" : ""),
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self' https: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  devIndicators: false,
  /*
   * Ship the framework's own bits compressed, and drop the source maps from the
   * client bundle: the deployed app is served over a mobile connection in
   * testing, and a 1.5MB uncompressed JS payload is most of the "it takes ages
   * to refresh" feeling. The server keeps its maps.
   */
  compress: true,
  productionBrowserSourceMaps: false,
  experimental: {
    // Profile photos are validated at 2 MB; leave room for multipart overhead.
    serverActions: { bodySizeLimit: "3mb" },
    /*
     * The dashboard's heaviest client bundle is the availability grid + task
     * dialog. Optimising the package imports stops those pulling in more of
     * lodash-like third-party barrels than they use.
     */
    optimizePackageImports: ["zod"],
  },
  // Dev-server origin allow-list so the hosted preview proxy can load HMR assets.
  allowedDevOrigins: [
    "localhost",
    "127.0.0.1",
    "localhost:8080",
    "127.0.0.1:8080",
    "*.e2b.app",
    "*.arena.ai",
    "*.vercel.app",
  ],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Content-Security-Policy", value: csp },
          /* Browsing-context isolation: no other tab can reach this one. */
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          /* Our documents and assets are not for other sites to embed. */
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
          /* Legacy plugin vectors (Flash/PDF) may not treat us as a source. */
          { key: "X-Permitted-Cross-Domain-Policies", value: "none" },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
