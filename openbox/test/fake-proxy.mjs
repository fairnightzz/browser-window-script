// Stand-in for the paid proxy, for testing browser-window-script --openbox for free: accepts any login and
// forwards CONNECT tunnels. Usage: node test/fake-proxy.mjs FIRST_PORT  (listens on FIRST_PORT .. FIRST_PORT+2)
import net from "node:net";
const first = Number(process.argv[2]);
for (let port = first; port < first + 3; port++)
  net.createServer((c) => {
    c.once("data", (d) => {
      const [, target] = d.toString("latin1").split(" ");
      const [host, p] = target.split(":");
      const up = net.connect(Number(p), host, () => { c.write("HTTP/1.1 200 Connection established\r\n\r\n"); c.pipe(up); up.pipe(c); });
      up.on("error", () => c.destroy()); c.on("error", () => up.destroy());
    });
  }).listen(port, "127.0.0.1");
console.log(`fake proxy on ${first}-${first + 2}`);
