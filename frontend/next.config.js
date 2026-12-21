/** Static export: the backend serves the `out` folder, so the app runs fully offline. */
const config = {
  reactStrictMode: true,
  images: { unoptimized: true },
  eslint: { ignoreDuringBuilds: true },
};

// In `npm run dev` (port 3001) API calls are proxied to the backend on 3000.
// Export ignores rewrites, so they are only defined for the dev server.
if (process.env.NODE_ENV !== 'production') {
  config.rewrites = async () => [{ source: '/api/:path*', destination: 'http://localhost:3000/api/:path*' }];
}

module.exports = config;
