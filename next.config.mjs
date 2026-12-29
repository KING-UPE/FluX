import os from "node:os";

// `next dev` only serves its scripts to origins it knows. List this computer's own
// network addresses, so a phone on the same Wi-Fi can open the dev site by IP.
const localAddresses = Object.values(os.networkInterfaces())
  .flat()
  .filter((address) => address?.family === "IPv4" && !address.internal)
  .map((address) => address.address);

const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || "https://flux.upendradasanayaka.com").replace(/\/+$/, "");

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Flux moved to its own subdomain; old links and join links keep working.
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "fluxbykingupe.vercel.app" }],
        destination: "https://flux.upendradasanayaka.com/:path*",
        permanent: true,
      },
      {
        // The lane subdomains only exist for src/lib/lanes.ts, not as copies of the site.
        source: "/:path((?!lane\\.).*)",
        has: [{ type: "host", value: "lane\\d\\." + new URL(siteUrl).hostname.replaceAll(".", "\\.") }],
        destination: `${siteUrl}/:path`,
        permanent: false,
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/lane.html",
        headers: [
          // Gives each lane subdomain a browser process of its own, which is the point of it.
          { key: "Origin-Agent-Cluster", value: "?1" },
          { key: "Content-Security-Policy", value: `default-src 'none'; script-src 'self'; frame-ancestors ${siteUrl} http://localhost:*` },
          { key: "X-Robots-Tag", value: "noindex" },
        ],
      },
    ];
  },
  allowedDevOrigins: ["localhost", ...localAddresses],
};

export default nextConfig;
