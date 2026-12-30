/**
 * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially useful
 * for Docker builds.
 */
await import("./src/env.js");

/** @type {import("next").NextConfig} */
const config = {
    experimental: {
        instrumentationHook: true,
    },
    // The second address only forwards to the main one.
    async redirects() {
        return [{
            source: "/:path*",
            has: [{ type: "host", value: "nightfall-sunsets.vercel.app" }],
            destination: "https://nightfall-forecast.vercel.app/:path*",
            permanent: true,
        }];
    },
};

export default config;
