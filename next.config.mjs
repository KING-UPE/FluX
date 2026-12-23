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
    ];
  },
  allowedDevOrigins: [
    "10.153.113.116",
    "10.153.113.67",
    "localhost"
  ],
};

export default nextConfig;
