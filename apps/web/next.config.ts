import type { NextConfig } from "next";
const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ["@stepmark/core", "@stepmark/contracts"],
  // A Setup payload verifies production assets against a signed-package manifest.
  ...(process.env.STEPMARK_SETUP_BUILD === "1" ? { experimental: { isrFlushToDisk: false } } : {}),
  // Do NOT add permissive CORS here. Credentialed cross-origin APIs are forbidden by default.
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        { key: "Content-Security-Policy", value: "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; upgrade-insecure-requests" }
      ]
    }];
  }
};
export default nextConfig;
