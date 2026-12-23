import os from "node:os";

// `next dev` only serves its scripts to origins it knows. List this computer's own
// network addresses, so a phone on the same Wi-Fi can open the dev site by IP.
const localAddresses = Object.values(os.networkInterfaces())
  .flat()
  .filter((address) => address?.family === "IPv4" && !address.internal)
  .map((address) => address.address);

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
  allowedDevOrigins: ["localhost", ...localAddresses],
};

export default nextConfig;
