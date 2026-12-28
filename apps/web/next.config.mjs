/** The existing server owns the API, shared clock and all static assets. */
export default {
  output: "export",
  typescript: { tsconfigPath: "tsconfig.next.json" },
  devIndicators: false,
  experimental: { cpus: 2 },
  webpack(config) {
    // Shared M13–M15 TypeScript sources also compile to native browser ESM.
    config.resolve.extensionAlias = { ".js": [".ts", ".tsx", ".js"] };
    return config;
  },
};
