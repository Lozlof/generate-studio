// Production serves pages and the API on studioPort; the tunnel forwards here.
export const studioPort = 4300;
export const studioOrigin = 'http://127.0.0.1:' + studioPort;

// npm run dev serves pages from Vite and proxies the API to a separate dev server, so it can run beside production.
export const devServerPort = 4301;
export const devServerOrigin = 'http://127.0.0.1:' + devServerPort;
export const devWebPort = 5173;
export const devWebOrigin = 'http://127.0.0.1:' + devWebPort;
