/** @type {import('next').NextConfig} */
const config = {
  distDir: process.env.TRACERA_NEXT_DIST_DIR || ".next",
  reactStrictMode: false,
  transpilePackages: [
    "@tracera/browser",
    "@tracera/protocol",
    "@tracera/plugin-page-spy",
    "@tracera/plugin-record-screen",
  ],
  experimental: { externalDir: true },
};

export default config;
