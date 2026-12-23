// The desktop shell owns the frontend TCP listener. Next only receives
// connections requested through its inherited stdin, so it never binds a port.
const http = require('node:http');
const net = require('node:net');
const readline = require('node:readline');
const { getRequestHandlers } = require('next/dist/server/lib/start-server');

exports.startServer = async ({ dir, hostname, port, keepAliveTimeout }) => {
    process.env.__NEXT_PRIVATE_ORIGIN = `http://${hostname}:${port}`;
    const server = http.createServer();
    if (keepAliveTimeout !== undefined) server.keepAliveTimeout = keepAliveTimeout;
    const { requestHandler, upgradeHandler } = await getRequestHandlers({
        dir, hostname, port, keepAliveTimeout, server, isDev: false,
    });
    server.on('request', (request, response) => {
        Promise.resolve(requestHandler(request, response)).catch(() => {
            if (response.headersSent) response.destroy();
            else {
                response.writeHead(500);
                response.end('Internal Server Error');
            }
        });
    });
    server.on('upgrade', (request, socket, head) => {
        Promise.resolve(upgradeHandler(request, socket, head)).catch(() => socket.destroy());
    });

    const control = readline.createInterface({ input: process.stdin });
    control.on('close', () => process.exit(0));
    control.on('line', (line) => {
        const match = /^([0-9]{1,5}) ([0-9a-f]{64})$/.exec(line);
        if (!match) return;
        const callbackPort = Number(match[1]);
        if (callbackPort < 1 || callbackPort > 65535) return;

        const socket = net.createConnection({ host: '127.0.0.1', port: callbackPort, allowHalfOpen: true });
        socket.on('error', () => socket.destroy());
        socket.once('connect', () => {
            socket.write(Buffer.from(match[2], 'hex'), () => {
                if (!socket.destroyed) server.emit('connection', socket);
            });
        });
    });
};
